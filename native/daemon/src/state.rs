//! Terminal lifecycle state machine (apps/daemon/terminal-state.ts): the only
//! writer of a terminal's status, compare-and-swap on the current status,
//! serialized per terminal, with a ring buffer of recent transitions.

use std::cell::RefCell;
use std::collections::{HashMap, HashSet, VecDeque};
use std::future::Future;
use std::rc::Rc;

use serde_json::Value;
use tokio::sync::Mutex;

use crate::obj;
use crate::registry::{Col, Registry, TerminalRow};

pub const RUNNING: &str = "RUNNING";
pub const DETACHED: &str = "DETACHED";
pub const EXITED: &str = "EXITED";
pub const LOST: &str = "LOST";
pub const DELETED: &str = "DELETED";
const ALIVE: [&str; 2] = [RUNNING, DETACHED];
const MAX_TRANSITIONS: usize = 200;

/// How a generation ended, as the registry keeps it.
#[derive(Clone, Debug, Default)]
pub struct ExitDetails {
    pub exit_signal: Option<i64>,
    pub termination_reason: Option<String>,
    pub output_complete: Option<bool>,
    pub unpersisted_bytes: Option<i64>,
}

tokio::task_local! {
    /// Terminal ids whose lock the current task holds: nested sections for the
    /// same terminal run inline instead of deadlocking.
    static HELD: HashSet<String>;
}

pub struct TerminalStateMachine {
    registry: Rc<Registry>,
    transitions: RefCell<VecDeque<Value>>,
    revisions: RefCell<HashMap<String, u64>>,
    locks: RefCell<HashMap<String, Rc<Mutex<()>>>>,
}

impl TerminalStateMachine {
    pub fn new(registry: Rc<Registry>) -> Self {
        TerminalStateMachine { registry, transitions: RefCell::new(VecDeque::new()), revisions: RefCell::new(HashMap::new()), locks: RefCell::new(HashMap::new()) }
    }

    /// Run `section` exclusively for one terminal. Re-entrant within a task.
    pub async fn synchronized<T, F>(&self, id: &str, section: F) -> T
    where
        F: Future<Output = T>,
    {
        let held = HELD.try_with(|set| set.contains(id)).unwrap_or(false);
        if held {
            return section.await;
        }
        let lock = self.locks.borrow_mut().entry(id.to_string()).or_insert_with(|| Rc::new(Mutex::new(()))).clone();
        let _guard = lock.lock().await;
        let mut set = HELD.try_with(|set| set.clone()).unwrap_or_default();
        set.insert(id.to_string());
        let result = HELD.scope(set, section).await;
        drop(_guard);
        // The local `lock` clone kept strong_count at 2, so this remove never
        // ran and every id left a Mutex in the map.
        drop(lock);
        forget_idle_lock(&mut self.locks.borrow_mut(), id);
        result
    }

    pub fn mark_created(&self, row: &TerminalRow, command: Option<&str>) -> rusqlite::Result<()> {
        self.registry.insert(row, command)?;
        self.record(&row.id, None, RUNNING, "created");
        Ok(())
    }

    pub fn mark_readopted(&self, id: &str, patch: &[Col]) -> bool {
        let from = self.status(id);
        let applied = self.registry.transition_status(id, &ALIVE, RUNNING, patch);
        if applied {
            self.record(id, from, RUNNING, "readopted");
        }
        applied
    }

    pub fn mark_attached(&self, id: &str) -> bool {
        let from = self.status(id);
        let applied = self.registry.transition_status(id, &ALIVE, RUNNING, &[]);
        if applied {
            self.record(id, from, RUNNING, "attached");
        }
        applied
    }

    pub fn mark_detached(&self, id: &str) -> bool {
        let from = self.status(id);
        let applied = self.registry.transition_status(id, &[RUNNING], DETACHED, &[]);
        if applied {
            self.record(id, from, DETACHED, "detached");
        }
        applied
    }

    pub fn mark_connection_lost(&self, id: &str) -> bool {
        let from = self.status(id);
        let applied = self.registry.transition_status(id, &[RUNNING], DETACHED, &[]);
        if applied {
            self.record(id, from, DETACHED, "connection_lost");
        }
        applied
    }

    pub fn mark_exited(&self, id: &str, generation: u64, exit_code: Option<i64>, reason: &str, details: Option<&ExitDetails>) -> bool {
        let result = self.registry.transaction(|| {
            let Some(row) = self.registry.get(id) else { return Ok(false) };
            if row.generation != generation {
                return Ok(false);
            }
            let exit_signal = details.and_then(|d| d.exit_signal);
            let termination = details
                .and_then(|d| d.termination_reason.clone())
                .unwrap_or_else(|| if exit_code.is_none() { "unknown".into() } else { "exit".into() });
            let output_complete = details.and_then(|d| d.output_complete).map(i64::from);
            let unpersisted = details.and_then(|d| d.unpersisted_bytes);
            let applied = self.registry.transition_status(
                id,
                &ALIVE,
                EXITED,
                &[
                    Col::Int("exit_code", exit_code),
                    Col::Int("pid", None),
                    Col::Int("worker_pid", None),
                    Col::Int("worker_started_at", None),
                    Col::Int("exit_signal", exit_signal),
                    Col::Text("termination_reason", Some(termination.clone())),
                    Col::Int("output_complete", output_complete),
                    Col::Int("unpersisted_bytes", unpersisted),
                ],
            );
            if !applied {
                return Ok(false);
            }
            self.registry.record_generation_end(id, generation, exit_code, exit_signal, &termination, output_complete, unpersisted)?;
            self.record(id, Some(row.status), EXITED, reason);
            Ok(true)
        });
        result.unwrap_or(false)
    }

    pub fn mark_lost(&self, id: &str) -> bool {
        let result = self.registry.transaction(|| {
            let row = self.registry.get(id);
            let applied = self.registry.transition_status(
                id,
                &ALIVE,
                LOST,
                &[
                    Col::Int("pid", None),
                    Col::Int("worker_pid", None),
                    Col::Int("worker_started_at", None),
                    Col::Int("exit_code", None),
                    Col::Int("exit_signal", None),
                    Col::Text("termination_reason", Some("worker_lost".into())),
                    Col::Int("output_complete", Some(0)),
                    Col::Int("unpersisted_bytes", None),
                ],
            );
            if let (true, Some(row)) = (applied, row) {
                self.registry.record_generation_end(id, row.generation, None, None, "worker_lost", Some(0), None)?;
                self.record(id, Some(row.status), LOST, "worker_gone");
            }
            Ok(applied)
        });
        result.unwrap_or(false)
    }

    pub fn mark_respawned(&self, id: &str, generation: u64, patch: &[Col], command: Option<&str>) -> rusqlite::Result<bool> {
        self.registry.transaction(|| {
            let from = self.status(id);
            let mut full = patch.to_vec();
            full.push(Col::Int("generation", Some(generation as i64)));
            let applied = self.registry.transition_status(id, &[RUNNING, DETACHED, EXITED, LOST], RUNNING, &full);
            if !applied {
                return Ok(false);
            }
            self.registry.insert_generation(id, generation, command)?;
            self.record(id, from, RUNNING, "respawned");
            Ok(true)
        })
    }

    pub fn mark_deleted(&self, id: &str) -> bool {
        let from = self.status(id);
        let applied = self.registry.transition_status(id, &[RUNNING, DETACHED, EXITED, LOST], DELETED, &[Col::Int("pid", None)]);
        if applied {
            self.record(id, from, DELETED, "deleted");
        }
        applied
    }

    pub fn recent_transitions(&self, limit: usize) -> Vec<Value> {
        let transitions = self.transitions.borrow();
        let skip = transitions.len().saturating_sub(limit);
        transitions.iter().skip(skip).cloned().collect()
    }

    fn status(&self, id: &str) -> Option<String> {
        self.registry.get(id).map(|row| row.status)
    }

    fn record(&self, id: &str, from: Option<String>, to: &str, reason: &str) {
        let revision = {
            let mut revisions = self.revisions.borrow_mut();
            let entry = revisions.entry(id.to_string()).or_insert(0);
            *entry += 1;
            *entry
        };
        let mut transitions = self.transitions.borrow_mut();
        transitions.push_back(Value::Object(obj! {
            "ts" => termbridge_common::util::now_ms(),
            "id" => id,
            "from" => from.unwrap_or_else(|| "?".into()),
            "to" => to,
            "reason" => reason,
            "revision" => revision
        }));
        while transitions.len() > MAX_TRANSITIONS {
            transitions.pop_front();
        }
    }
}

fn forget_idle_lock(locks: &mut HashMap<String, Rc<Mutex<()>>>, id: &str) {
    if let Some(entry) = locks.get(id) {
        if Rc::strong_count(entry) == 1 && entry.try_lock().is_ok() {
            locks.remove(id);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn idle_lock_is_removed_after_the_last_clone_drops() {
        let mut locks = HashMap::new();
        let lock = Rc::new(Mutex::new(()));
        locks.insert("t1".into(), lock.clone());
        forget_idle_lock(&mut locks, "t1");
        assert!(locks.contains_key("t1"), "a live clone must keep the lock");
        drop(lock);
        forget_idle_lock(&mut locks, "t1");
        assert!(locks.is_empty(), "the map must not grow with every terminal id");
    }

    fn fresh_row(id: &str) -> TerminalRow {
        TerminalRow {
            id: id.to_string(),
            project_root: "/p".into(),
            project_root_key: "/p".into(),
            worktree_root: None,
            git_common_dir: None,
            name: format!("n-{id}"),
            shell: "zsh".into(),
            cwd: "/p".into(),
            status: RUNNING.into(),
            generation: 1,
            pid: Some(4242),
            pid_started_at: None,
            worker_pid: Some(4243),
            worker_started_at: None,
            created_at: 1,
            last_output_at: None,
            exit_code: None,
            exit_signal: None,
            termination_reason: None,
            output_complete: None,
            unpersisted_bytes: None,
            latest_seq: 0,
            oldest_seq: 1,
        }
    }

    fn machine() -> (TerminalStateMachine, Rc<Registry>, std::path::PathBuf) {
        let home = crate::layout::init_test_home();
        let registry = Rc::new(Registry::open(&home.join("t.db")).expect("open registry"));
        (TerminalStateMachine::new(registry.clone()), registry, home)
    }

    #[test]
    fn illegal_transitions_are_rejected() {
        let (machine, registry, _home) = machine();
        machine.mark_created(&fresh_row("t1"), None).unwrap();
        assert!(machine.mark_connection_lost("t1"));
        assert_eq!(registry.get("t1").unwrap().status, DETACHED);
        assert!(machine.mark_readopted("t1", &[]));
        assert_eq!(registry.get("t1").unwrap().status, RUNNING);
        assert!(machine.mark_exited("t1", 1, Some(0), "worker_exit", None));
        assert_eq!(registry.get("t1").unwrap().status, EXITED);
        assert!(!machine.mark_connection_lost("t1"));
        assert!(!machine.mark_detached("t1"));
        assert_eq!(registry.get("t1").unwrap().status, EXITED);

        machine.mark_created(&fresh_row("t2"), None).unwrap();
        assert!(machine.mark_lost("t2"));
        assert!(!machine.mark_connection_lost("t2"));
        assert_eq!(registry.get("t2").unwrap().status, LOST);
    }

    #[test]
    fn transitions_are_recorded_with_monotonic_revisions() {
        let (machine, _registry, _home) = machine();
        machine.mark_created(&fresh_row("t3"), None).unwrap();
        machine.mark_connection_lost("t3");
        machine.mark_readopted("t3", &[]);
        machine.mark_connection_lost("t3");
        let history: Vec<_> = machine.recent_transitions(10).into_iter().filter(|entry| entry["id"] == "t3").collect();
        assert_eq!(history.len(), 4);
        let steps: Vec<String> = history.iter().map(|entry| format!("{}->{}", entry["from"].as_str().unwrap(), entry["to"].as_str().unwrap())).collect();
        assert_eq!(steps, ["?->RUNNING", "RUNNING->DETACHED", "DETACHED->RUNNING", "RUNNING->DETACHED"]);
        let revisions: Vec<u64> = history.iter().map(|entry| entry["revision"].as_u64().unwrap()).collect();
        assert_eq!(revisions, [1, 2, 3, 4]);
    }

    fn block_on<T>(future: impl std::future::Future<Output = T>) -> T {
        let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
        tokio::task::LocalSet::new().block_on(&runtime, future)
    }

    #[test]
    fn synchronized_serializes_concurrent_sections() {
        let (machine, _registry, _home) = machine();
        let machine = Rc::new(machine);
        let order = Rc::new(std::cell::RefCell::new(Vec::<String>::new()));
        block_on(async {
            let work = |label: &'static str, ms: u64| {
                let machine = machine.clone();
                let order = order.clone();
                tokio::task::spawn_local(async move {
                    machine
                        .synchronized("t4", async {
                            order.borrow_mut().push(format!("{label}:start"));
                            tokio::time::sleep(std::time::Duration::from_millis(ms)).await;
                            order.borrow_mut().push(format!("{label}:end"));
                        })
                        .await;
                })
            };
            let a = work("a", 60);
            let b = work("b", 10);
            let c = work("c", 5);
            let _ = a.await;
            let _ = b.await;
            let _ = c.await;
        });
        assert_eq!(*order.borrow(), ["a:start", "a:end", "b:start", "b:end", "c:start", "c:end"]);
    }

    #[test]
    fn nested_synchronized_does_not_deadlock() {
        let (machine, _registry, _home) = machine();
        let order = block_on(async {
            let mut order = Vec::new();
            machine
                .synchronized("t5", async {
                    order.push("outer:start");
                    machine
                        .synchronized("t5", async {
                            order.push("inner");
                        })
                        .await;
                    order.push("outer:end");
                })
                .await;
            order
        });
        assert_eq!(order, ["outer:start", "inner", "outer:end"]);
    }
}
