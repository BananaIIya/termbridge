//! Project task plans from `.termbridge.json` (formerly packages/project-tasks, removed in S2) and
//! service readiness probes (FeatureService.taskReady).

use std::collections::{BTreeMap, HashMap, HashSet};
use std::net::SocketAddr;
use std::path::{Component, Path, PathBuf};
use std::time::Duration;

use serde_json::{Map, Value};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

use crate::obj;

#[derive(Clone, Debug)]
pub enum EnvValue {
    Literal(String),
    FromEnv(String),
}

#[derive(Clone, Debug)]
pub enum ReadyKind {
    Log(String),
    Port(u64),
    Http(String),
}

#[derive(Clone, Debug)]
pub struct Ready {
    pub kind: ReadyKind,
    pub timeout_ms: u64,
}

#[derive(Clone, Debug)]
pub struct ProjectTask {
    pub command: String,
    pub cwd: String,
    pub kind: String,
    pub depends_on: Vec<String>,
    pub env: Vec<(String, EnvValue)>,
    pub ready: Option<Ready>,
    pub timeout_ms: u64,
    pub keep_awake: Option<bool>,
}

pub struct TaskPlan {
    pub project_root: String,
    pub file: String,
    pub digest: String,
    pub group: Option<String>,
    pub order: Vec<String>,
    pub tasks: HashMap<String, ProjectTask>,
}

impl ProjectTask {
    fn json(&self, mask_literals: bool) -> Value {
        let mut env = Map::new();
        for (key, value) in &self.env {
            let value = match value {
                EnvValue::Literal(_) if mask_literals => Value::from("<literal>"),
                EnvValue::Literal(text) => Value::from(text.clone()),
                EnvValue::FromEnv(name) => Value::Object(obj! { "from_env" => name }),
            };
            env.insert(key.clone(), value);
        }
        let mut map = obj! { "command" => self.command, "cwd" => self.cwd, "type" => self.kind, "depends_on" => self.depends_on, "env" => env };
        if let Some(ready) = &self.ready {
            let ready_json = match &ready.kind {
                ReadyKind::Log(pattern) => obj! { "type" => "log", "pattern" => pattern, "timeout_ms" => ready.timeout_ms },
                ReadyKind::Port(port) => obj! { "type" => "port", "port" => port, "timeout_ms" => ready.timeout_ms },
                ReadyKind::Http(url) => obj! { "type" => "http", "url" => url, "timeout_ms" => ready.timeout_ms },
            };
            map.insert("ready".into(), Value::Object(ready_json));
        }
        map.insert("timeout_ms".into(), Value::from(self.timeout_ms));
        if let Some(keep_awake) = self.keep_awake {
            map.insert("keep_awake".into(), Value::Bool(keep_awake));
        }
        Value::Object(map)
    }
}

impl TaskPlan {
    /// The plan as tasks.plan returns it: literal environment values masked.
    pub fn masked_json(&self) -> Value {
        let mut tasks = Map::new();
        for name in js_key_order(self.order.iter().cloned()) {
            tasks.insert(name.clone(), self.tasks[&name].json(true));
        }
        Value::Object(obj! { "project_root" => self.project_root, "file" => self.file, "digest" => self.digest, "group" => self.group, "order" => self.order, "tasks" => tasks })
    }
}

/// Property order of a JavaScript object: array-index keys ascending, then insertion order.
fn js_key_order(keys: impl Iterator<Item = String>) -> Vec<String> {
    let keys: Vec<String> = keys.collect();
    let index = |key: &str| -> Option<u64> {
        if key == "0" {
            return Some(0);
        }
        if key.is_empty() || key.starts_with('0') || !key.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
        key.parse::<u64>().ok().filter(|n| *n < 4_294_967_295)
    };
    let mut numeric: Vec<(u64, String)> = keys.iter().filter_map(|k| index(k).map(|n| (n, k.clone()))).collect();
    numeric.sort();
    let mut ordered: Vec<String> = numeric.into_iter().map(|(_, k)| k).collect();
    ordered.extend(keys.into_iter().filter(|k| index(k).is_none()));
    ordered
}

fn valid_task_name(name: &str) -> bool {
    let bytes = name.as_bytes();
    !bytes.is_empty() && bytes.len() <= 24 && bytes[0].is_ascii_alphanumeric() && bytes.iter().all(|b| b.is_ascii_alphanumeric() || *b == b'_' || *b == b'-')
}

fn valid_env_name(name: &str) -> bool {
    let bytes = name.as_bytes();
    !bytes.is_empty() && (bytes[0].is_ascii_alphabetic() || bytes[0] == b'_') && bytes.iter().all(|b| b.is_ascii_alphanumeric() || *b == b'_')
}

fn node_fs_error(error: &std::io::Error, syscall: &str, path: &Path) -> String {
    let (code, text) = match error.raw_os_error() {
        Some(libc::ENOENT) => ("ENOENT", "no such file or directory"),
        Some(libc::ENOTDIR) => ("ENOTDIR", "not a directory"),
        Some(libc::EACCES) => ("EACCES", "permission denied"),
        Some(libc::ELOOP) => ("ELOOP", "too many symbolic links encountered"),
        _ => return format!("{error}, {syscall} '{}'", path.display()),
    };
    format!("{code}: {text}, {syscall} '{}'", path.display())
}

/// path.resolve(base, input) without touching the file system.
fn resolve(base: &Path, input: &str) -> PathBuf {
    let joined = if Path::new(input).is_absolute() { PathBuf::from(input) } else { base.join(input) };
    let mut out = PathBuf::from("/");
    for component in joined.components() {
        match component {
            Component::ParentDir => {
                out.pop();
            }
            Component::Normal(part) => out.push(part),
            _ => {}
        }
    }
    out
}

fn int_in(value: &Value, min: f64, max: f64) -> Option<u64> {
    let n = value.as_f64()?;
    (n.fract() == 0.0 && n >= min && n <= max).then_some(n as u64)
}

fn issue(path: &str, message: &str) -> String {
    format!("{path}: {message}")
}

fn check_keys(map: &Map<String, Value>, allowed: &[&str], path: &str) -> Result<(), String> {
    match map.keys().find(|key| !allowed.contains(&key.as_str())) {
        Some(key) => Err(issue(path, &format!("Unrecognized key: \"{key}\""))),
        None => Ok(()),
    }
}

fn parse_ready(value: &Value, path: &str) -> Result<Ready, String> {
    let map = value.as_object().ok_or_else(|| issue(path, "Invalid input: expected object"))?;
    let timeout_ms = match map.get("timeout_ms") {
        None => 30000,
        Some(t) => int_in(t, 100.0, 300_000.0).ok_or_else(|| issue(&format!("{path}.timeout_ms"), "Invalid input: expected an integer from 100 to 300000"))?,
    };
    let kind = match map.get("type").and_then(Value::as_str) {
        Some("log") => {
            check_keys(map, &["type", "pattern", "timeout_ms"], path)?;
            let pattern = map.get("pattern").and_then(Value::as_str).filter(|p| (1..=1000).contains(&crate::util::utf16_len(p))).ok_or_else(|| issue(&format!("{path}.pattern"), "Invalid input: expected a string of 1 to 1000 characters"))?;
            ReadyKind::Log(pattern.to_string())
        }
        Some("port") => {
            check_keys(map, &["type", "port", "timeout_ms"], path)?;
            ReadyKind::Port(map.get("port").and_then(|p| int_in(p, 1.0, 65535.0)).ok_or_else(|| issue(&format!("{path}.port"), "Invalid input: expected an integer from 1 to 65535"))?)
        }
        Some("http") => {
            check_keys(map, &["type", "url", "timeout_ms"], path)?;
            let url = map.get("url").and_then(Value::as_str).filter(|u| parse_url(u).is_some()).ok_or_else(|| issue(&format!("{path}.url"), "Invalid URL"))?;
            ReadyKind::Http(url.to_string())
        }
        _ => return Err(issue(&format!("{path}.type"), "Invalid input")),
    };
    Ok(Ready { kind, timeout_ms })
}

fn parse_task(value: &Value, path: &str) -> Result<ProjectTask, String> {
    let map = value.as_object().ok_or_else(|| issue(path, "Invalid input: expected object"))?;
    check_keys(map, &["command", "cwd", "type", "depends_on", "env", "ready", "timeout_ms", "keep_awake"], path)?;
    let command = map.get("command").and_then(Value::as_str).filter(|c| (1..=65536).contains(&crate::util::utf16_len(c))).ok_or_else(|| issue(&format!("{path}.command"), "Invalid input: expected a string of 1 to 65536 characters"))?;
    let cwd = match map.get("cwd") {
        None => ".".to_string(),
        Some(Value::String(s)) => s.clone(),
        Some(_) => return Err(issue(&format!("{path}.cwd"), "Invalid input: expected string")),
    };
    let kind = match map.get("type") {
        None => "command".to_string(),
        Some(Value::String(s)) if s == "command" || s == "service" => s.clone(),
        Some(_) => return Err(issue(&format!("{path}.type"), "Invalid option: expected one of \"command\"|\"service\"")),
    };
    let depends_on = match map.get("depends_on") {
        None => Vec::new(),
        Some(Value::Array(items)) if items.len() <= 30 => items.iter().map(|item| item.as_str().filter(|n| valid_task_name(n)).map(str::to_string).ok_or_else(|| issue(&format!("{path}.depends_on"), "Invalid task name"))).collect::<Result<_, _>>()?,
        Some(_) => return Err(issue(&format!("{path}.depends_on"), "Invalid input: expected an array of at most 30 task names")),
    };
    let mut env = Vec::new();
    match map.get("env") {
        None => {}
        Some(Value::Object(entries)) => {
            for (key, value) in entries {
                if !valid_env_name(key) {
                    return Err(issue(&format!("{path}.env"), &format!("Invalid key in record: {key}")));
                }
                let parsed = match value {
                    Value::String(s) => EnvValue::Literal(s.clone()),
                    Value::Object(reference) if reference.len() == 1 && reference.get("from_env").and_then(Value::as_str).is_some_and(valid_env_name) => EnvValue::FromEnv(reference["from_env"].as_str().unwrap_or("").to_string()),
                    _ => return Err(issue(&format!("{path}.env.{key}"), "Invalid input: expected a string or { from_env }")),
                };
                env.push((key.clone(), parsed));
            }
        }
        Some(_) => return Err(issue(&format!("{path}.env"), "Invalid input: expected record")),
    }
    let ready = match map.get("ready") {
        None => None,
        Some(value) => Some(parse_ready(value, &format!("{path}.ready"))?),
    };
    let timeout_ms = match map.get("timeout_ms") {
        None => 300_000,
        Some(t) => int_in(t, 100.0, 3_600_000.0).ok_or_else(|| issue(&format!("{path}.timeout_ms"), "Invalid input: expected an integer from 100 to 3600000"))?,
    };
    let keep_awake = match map.get("keep_awake") {
        None => None,
        Some(Value::Bool(b)) => Some(*b),
        Some(_) => return Err(issue(&format!("{path}.keep_awake"), "Invalid input: expected boolean")),
    };
    Ok(ProjectTask { command: command.to_string(), cwd, kind, depends_on, env, ready, timeout_ms, keep_awake })
}

struct Url {
    scheme: String,
    host: String,
    port: u16,
    path: String,
    credentials: bool,
}

fn parse_url(text: &str) -> Option<Url> {
    let (scheme, rest) = text.split_once("://")?;
    let scheme = scheme.to_ascii_lowercase();
    if scheme.is_empty() || !scheme.bytes().all(|b| b.is_ascii_alphanumeric() || b"+-.".contains(&b)) {
        return None;
    }
    let (authority, path) = match rest.find(['/', '?', '#']) {
        Some(i) => (&rest[..i], &rest[i..]),
        None => (rest, "/"),
    };
    let (credentials, host_port) = match authority.rsplit_once('@') {
        Some((_, host)) => (true, host),
        None => (false, authority),
    };
    let (host, port) = if let Some(stripped) = host_port.strip_prefix('[') {
        let (inside, after) = stripped.split_once(']')?;
        let port = after.strip_prefix(':').map(|p| p.parse::<u16>().ok()).unwrap_or(Some(0))?;
        (format!("[{}]", inside.to_ascii_lowercase()), port)
    } else {
        match host_port.rsplit_once(':') {
            Some((host, port)) => (host.to_ascii_lowercase(), if port.is_empty() { 0 } else { port.parse::<u16>().ok()? }),
            None => (host_port.to_ascii_lowercase(), 0),
        }
    };
    if host.is_empty() {
        return None;
    }
    let default_port = match scheme.as_str() {
        "http" => 80,
        "https" => 443,
        _ => 0,
    };
    let path = if path.starts_with('/') { path.to_string() } else { format!("/{path}") };
    Some(Url { scheme, host, port: if port == 0 { default_port } else { port }, path, credentials })
}

/// Where `termbridge tasks trust` records the .termbridge.json files a person
/// reviewed: `{"version":1,"entries":[{"project_root","digest",...}]}`.
pub fn task_trust_file() -> PathBuf {
    crate::layout::state_root().join("state").join("trusted-tasks.json")
}

/// A plan runs only when a person approved this exact file content for this
/// project. The digest covers the whole file, so any edit after the review
/// (or between plan and start) needs a new review. An MCP client cannot
/// record trust: only the CLI writes this file, after an interactive prompt.
pub fn plan_trusted(plan: &TaskPlan) -> bool {
    let Ok(text) = std::fs::read_to_string(task_trust_file()) else { return false };
    let Ok(store) = serde_json::from_str::<Value>(&text) else { return false };
    store["entries"].as_array().is_some_and(|entries| {
        entries.iter().any(|entry| entry["project_root"].as_str() == Some(plan.project_root.as_str()) && entry["digest"].as_str() == Some(plan.digest.as_str()))
    })
}

/// Tests stand in for the person running `termbridge tasks trust`.
#[cfg(test)]
pub fn trust_for_test(project: &str) {
    static LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());
    let _guard = LOCK.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let plan = load_task_plan(project, None, None).expect("plan");
    let file = task_trust_file();
    let mut store = std::fs::read_to_string(&file).ok().and_then(|text| serde_json::from_str::<Value>(&text).ok()).unwrap_or_else(|| serde_json::json!({ "version": 1, "entries": [] }));
    if let Some(entries) = store["entries"].as_array_mut() {
        entries.push(serde_json::json!({ "project_root": plan.project_root, "digest": plan.digest }));
    }
    std::fs::create_dir_all(file.parent().unwrap()).unwrap();
    std::fs::write(&file, store.to_string()).unwrap();
}

const PLAN_FILE_LIMIT: u64 = 1024 * 1024;
/// A plan read that has not finished by then (a stuck filesystem) is abandoned.
const PLAN_READ_DEADLINE: Duration = Duration::from_millis(3000);

/// Read `.termbridge.json` without ever blocking on it: opened non-blocking so
/// a FIFO or device cannot hang the open, only a regular file is read, and
/// never more than the limit even if it grows while being read.
fn read_plan_file(file: &Path) -> Result<String, String> {
    use std::io::Read;
    use std::os::unix::fs::OpenOptionsExt;
    // stat first: its errors are the ones loadTaskPlan always reported.
    let meta = std::fs::metadata(file).map_err(|e| node_fs_error(&e, "stat", file))?;
    if meta.is_file() && meta.len() > PLAN_FILE_LIMIT {
        return Err(".termbridge.json exceeds 1 MiB".into());
    }
    let handle = std::fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NONBLOCK | libc::O_NOCTTY)
        .open(file)
        .map_err(|e| node_fs_error(&e, "open", file))?;
    let meta = handle.metadata().map_err(|e| node_fs_error(&e, "stat", file))?;
    if !meta.is_file() {
        return Err(".termbridge.json is not a regular file".into());
    }
    if meta.len() > PLAN_FILE_LIMIT {
        return Err(".termbridge.json exceeds 1 MiB".into());
    }
    let mut bytes = Vec::new();
    handle.take(PLAN_FILE_LIMIT + 1).read_to_end(&mut bytes).map_err(|e| node_fs_error(&e, "read", file))?;
    if bytes.len() as u64 > PLAN_FILE_LIMIT {
        return Err(".termbridge.json exceeds 1 MiB".into());
    }
    String::from_utf8(bytes).map_err(|_| "SyntaxError: .termbridge.json is not valid UTF-8".to_string())
}

/// `load_task_plan` on a blocking thread, so a slow project filesystem cannot
/// stall the daemon's event loop.
pub async fn load_task_plan_async(project: &str, group: Option<String>, tasks: Option<Vec<String>>) -> Result<TaskPlan, String> {
    let project = project.to_string();
    let job = tokio::task::spawn_blocking(move || load_task_plan(&project, group.as_deref(), tasks.as_deref()));
    match tokio::time::timeout(PLAN_READ_DEADLINE, job).await {
        Ok(Ok(result)) => result,
        Ok(Err(error)) => Err(error.to_string()),
        Err(_) => Err(".termbridge.json could not be read in time".into()),
    }
}

/// loadTaskPlan.
pub fn load_task_plan(project: &str, group: Option<&str>, tasks: Option<&[String]>) -> Result<TaskPlan, String> {
    let root = std::fs::canonicalize(project).map_err(|e| node_fs_error(&e, "realpath", Path::new(project)))?;
    let file = root.join(".termbridge.json");
    let raw = read_plan_file(&file)?;
    let config: Value = serde_json::from_str(&raw).map_err(|e| format!("SyntaxError: {e}"))?;
    let config = config.as_object().ok_or_else(|| issue("(root)", "Invalid input: expected object"))?;
    check_keys(config, &["version", "tasks", "groups"], "(root)")?;
    if config.get("version").and_then(Value::as_f64) != Some(1.0) {
        return Err(issue("version", "Invalid input: expected 1"));
    }
    let task_values = config.get("tasks").and_then(Value::as_object).ok_or_else(|| issue("tasks", "Invalid input: expected record"))?;
    let mut all: HashMap<String, ProjectTask> = HashMap::new();
    for (name, value) in task_values {
        if !valid_task_name(name) {
            return Err(issue("tasks", &format!("Invalid key in record: {name}")));
        }
        all.insert(name.clone(), parse_task(value, &format!("tasks.{name}"))?);
    }
    let mut groups: HashMap<String, Vec<String>> = HashMap::new();
    match config.get("groups") {
        None => {}
        Some(Value::Object(entries)) => {
            for (name, members) in entries {
                if !valid_task_name(name) {
                    return Err(issue("groups", &format!("Invalid key in record: {name}")));
                }
                let list = members.as_array().filter(|m| (1..=30).contains(&m.len())).ok_or_else(|| issue(&format!("groups.{name}"), "Invalid input: expected 1 to 30 task names"))?;
                let names = list.iter().map(|m| m.as_str().filter(|n| valid_task_name(n)).map(str::to_string).ok_or_else(|| issue(&format!("groups.{name}"), "Invalid task name"))).collect::<Result<Vec<_>, _>>()?;
                groups.insert(name.clone(), names);
            }
        }
        Some(_) => return Err(issue("groups", "Invalid input: expected record")),
    }
    if all.is_empty() || all.len() > 30 {
        return Err("Expected 1–30 project tasks".into());
    }
    let group = group.filter(|g| !g.is_empty());
    let tasks = tasks.filter(|t| !t.is_empty());
    if group.is_some() && tasks.is_some() {
        return Err("Choose a group or task names, not both".into());
    }
    let selected: Vec<String> = match (group, tasks) {
        (Some(group), _) => groups.get(group).cloned().ok_or_else(|| format!("Unknown task group: {group}"))?,
        (None, Some(tasks)) => tasks.to_vec(),
        (None, None) => js_key_order(task_values.keys().cloned()),
    };
    let mut order: Vec<String> = Vec::new();
    let mut visiting: HashSet<String> = HashSet::new();
    let mut done: HashSet<String> = HashSet::new();
    fn visit(key: &str, all: &HashMap<String, ProjectTask>, visiting: &mut HashSet<String>, done: &mut HashSet<String>, order: &mut Vec<String>) -> Result<(), String> {
        if done.contains(key) {
            return Ok(());
        }
        let entry = all.get(key).ok_or_else(|| format!("Unknown task dependency: {key}"))?;
        if visiting.contains(key) {
            return Err(format!("Task dependency cycle at {key}"));
        }
        visiting.insert(key.to_string());
        for dependency in &entry.depends_on {
            visit(dependency, all, visiting, done, order)?;
        }
        visiting.remove(key);
        done.insert(key.to_string());
        order.push(key.to_string());
        Ok(())
    }
    for key in &selected {
        visit(key, &all, &mut visiting, &mut done, &mut order)?;
    }
    for key in &order {
        let entry = all.get_mut(key).expect("visited tasks exist");
        if entry.command.trim().is_empty() || entry.command.contains('\0') || entry.command.len() > 65536 {
            return Err(format!("Task {key}: command must be nonempty, without NUL, and at most 64 KiB"));
        }
        let requested = resolve(&root, &entry.cwd);
        let cwd = std::fs::canonicalize(&requested).map_err(|e| node_fs_error(&e, "realpath", &requested))?;
        let inside = cwd.strip_prefix(&root).is_ok();
        if !inside || !cwd.is_dir() {
            return Err(format!("Task {key}: cwd must stay inside the project"));
        }
        entry.cwd = cwd.display().to_string();
        for (variable, value) in &entry.env {
            if variable.to_ascii_uppercase().starts_with("TERMBRIDGE_") {
                return Err(format!("Task {key}: reserved environment variable {variable}"));
            }
            if matches!(value, EnvValue::Literal(text) if text.contains('\0')) {
                return Err(format!("Task {key}: environment values must not contain NUL"));
            }
        }
        if let Some(Ready { kind: ReadyKind::Http(url), .. }) = &entry.ready {
            let parsed = parse_url(url);
            let loopback = parsed.as_ref().is_some_and(|u| (u.scheme == "http" || u.scheme == "https") && ["localhost", "127.0.0.1", "[::1]"].contains(&u.host.as_str()) && !u.credentials);
            if !loopback {
                return Err(format!("Task {key}: HTTP readiness must use a loopback URL without credentials"));
            }
            if parsed.as_ref().is_some_and(|u| u.scheme == "https") {
                return Err(format!("Task {key}: HTTPS readiness is not supported; use an HTTP, port, or log readiness check"));
            }
        }
        if entry.kind == "command" && entry.ready.is_some() {
            return Err(format!("Task {key}: readiness conditions are only for services; commands wait for exit code 0"));
        }
    }
    let digest = crate::layout::sha256_hex(&raw);
    let tasks = order.iter().map(|key| (key.clone(), all[key].clone())).collect();
    Ok(TaskPlan { project_root: root.display().to_string(), file: file.display().to_string(), digest, group: group.map(str::to_string), order, tasks })
}

/// taskEnvironment: literals, and references resolved from the daemon's environment.
pub fn task_environment(task: &ProjectTask) -> Result<BTreeMap<String, String>, String> {
    let mut result = BTreeMap::new();
    for (key, value) in &task.env {
        let resolved = match value {
            EnvValue::Literal(text) => text.clone(),
            EnvValue::FromEnv(name) => std::env::var(name).map_err(|_| format!("Missing environment reference: {name}"))?,
        };
        result.insert(key.clone(), resolved);
    }
    Ok(result)
}

pub async fn task_ready(task: &ProjectTask, id: &str, generation: u64) -> bool {
    let Some(ready) = &task.ready else { return true };
    match &ready.kind {
        ReadyKind::Log(pattern) => {
            crate::journal::search(crate::layout::log_dir_for(id, generation), pattern.clone(), None, 1).await.is_ok_and(|hits| hits.is_some_and(|hits| !hits.is_empty()))
        }
        ReadyKind::Port(port) => {
            let address = SocketAddr::from(([127, 0, 0, 1], *port as u16));
            tokio::time::timeout(Duration::from_millis(500), tokio::net::TcpStream::connect(address)).await.is_ok_and(|r| r.is_ok())
        }
        ReadyKind::Http(url) => {
            let Some(url) = parse_url(url) else { return false };
            http_ok(&url).await
        }
    }
}

/// GET without redirects: a 2xx status within one second.
async fn http_ok(url: &Url) -> bool {
    tokio::time::timeout(Duration::from_millis(1000), http_probe(url)).await.unwrap_or(false)
}

async fn http_probe(url: &Url) -> bool {
    if url.scheme != "http" {
        return false;
    }
    // Plans only permit these hosts. Use literal addresses so DNS cannot add
    // an uncancellable blocking lookup outside the request's total deadline.
    let addresses: Vec<SocketAddr> = match url.host.as_str() {
        "localhost" => vec![([127, 0, 0, 1], url.port).into(), (std::net::Ipv6Addr::LOCALHOST, url.port).into()],
        "127.0.0.1" => vec![([127, 0, 0, 1], url.port).into()],
        "[::1]" => vec![(std::net::Ipv6Addr::LOCALHOST, url.port).into()],
        _ => return false,
    };
    for address in addresses {
        let Ok(mut stream) = tokio::net::TcpStream::connect(address).await else { continue };
        let authority = if url.port == 80 { url.host.clone() } else { format!("{}:{}", url.host, url.port) };
        let request = format!("GET {} HTTP/1.1\r\nHost: {authority}\r\nAccept: */*\r\nConnection: close\r\n\r\n", url.path);
        if stream.write_all(request.as_bytes()).await.is_err() {
            return false;
        }
        let mut head = Vec::new();
        let mut buf = [0u8; 256];
        while !head.windows(2).any(|w| w == b"\r\n") && head.len() < 4096 {
            match stream.read(&mut buf).await {
                Ok(0) | Err(_) => return false,
                Ok(n) => head.extend_from_slice(&buf[..n]),
            }
        }
        let Some(end) = head.windows(2).position(|w| w == b"\r\n") else { return false };
        let line = String::from_utf8_lossy(&head[..end]);
        if !line.starts_with("HTTP/1.0 ") && !line.starts_with("HTTP/1.1 ") {
            return false;
        }
        let status = line.split_whitespace().nth(1).and_then(|s| s.parse::<u16>().ok()).unwrap_or(0);
        return (200..300).contains(&status);
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn javascript_key_order_puts_indexes_first() {
        let keys = ["b", "10", "a", "2", "01"].map(String::from);
        assert_eq!(js_key_order(keys.into_iter()), ["2", "10", "b", "a", "01"]);
    }

    #[test]
    fn loopback_urls_parse() {
        let url = parse_url("http://127.0.0.1:8080/health").unwrap();
        assert_eq!((url.host.as_str(), url.port, url.path.as_str(), url.credentials), ("127.0.0.1", 8080, "/health", false));
        assert_eq!(parse_url("http://[::1]/").unwrap().host, "[::1]");
        assert!(parse_url("http://user:pw@localhost/").unwrap().credentials);
    }

    /// A fresh project directory; the caller removes it when done.
    fn project() -> PathBuf {
        let root = std::env::temp_dir().join(format!("tb-task-plan-{}-{}", std::process::id(), termbridge_common::paths::random_hex(4)));
        std::fs::create_dir_all(&root).unwrap();
        root
    }

    fn write(root: &Path, tasks: Value, groups: Value) {
        std::fs::write(root.join(".termbridge.json"), serde_json::to_string(&json!({ "version": 1, "tasks": tasks, "groups": groups })).unwrap()).unwrap();
    }

    fn load(root: &Path, group: Option<&str>, tasks: Option<&[String]>) -> Result<TaskPlan, String> {
        load_task_plan(&root.display().to_string(), group, tasks)
    }

    fn error_of(root: &Path, group: Option<&str>) -> String {
        match load(root, group, None) {
            Ok(plan) => panic!("plan unexpectedly loaded with order {:?}", plan.order),
            Err(error) => error,
        }
    }

    #[test]
    fn https_readiness_is_rejected_before_any_task_starts() {
        let root = project();
        write(&root, json!({ "api": { "command": "serve", "type": "service", "ready": { "type": "http", "url": "https://localhost:8443/health" } } }), json!({ "dev": ["api"] }));
        assert!(error_of(&root, Some("dev")).contains("HTTPS readiness is not supported"));
        std::fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test(flavor = "current_thread")]
    async fn http_deadline_closes_slow_connections_on_every_retry() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = parse_url(&format!("http://127.0.0.1:{}/health", listener.local_addr().unwrap().port())).unwrap();
        let server = tokio::spawn(async move {
            for _ in 0..3 {
                let (mut socket, _) = listener.accept().await.unwrap();
                let mut buf = [0; 1024];
                assert!(socket.read(&mut buf).await.unwrap() > 0);
                socket.write_all(b"HTTP/1.1 200 ").await.unwrap();
                let mut interval = tokio::time::interval(Duration::from_millis(25));
                loop {
                    tokio::select! {
                        result = socket.read(&mut buf) => {
                            assert!(matches!(result, Ok(0)) || result.is_err_and(|e| e.kind() == std::io::ErrorKind::ConnectionReset), "timeout must close the client socket");
                            break;
                        }
                        _ = interval.tick() => { if socket.write_all(b"x").await.is_err() { break; } }
                    }
                }
            }
        });
        for _ in 0..3 {
            let start = std::time::Instant::now();
            assert!(!http_ok(&url).await);
            assert!(start.elapsed() < Duration::from_secs(2));
        }
        tokio::time::timeout(Duration::from_secs(1), server).await.unwrap().unwrap();
    }

    #[tokio::test(flavor = "current_thread")]
    async fn http_requires_a_complete_success_status_line() {
        for (line, expected) in [("HTTP/1.1 204 No Content\r\n\r\n", true), ("HTTP/1.1 503 Unavailable\r\n\r\n", false), ("HTTP/1.1 200", false)] {
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let url = parse_url(&format!("http://127.0.0.1:{}/", listener.local_addr().unwrap().port())).unwrap();
            let server = tokio::spawn(async move {
                let (mut socket, _) = listener.accept().await.unwrap();
                assert!(socket.read(&mut [0; 1024]).await.unwrap() > 0);
                socket.write_all(line.as_bytes()).await.unwrap();
            });
            assert_eq!(http_ok(&url).await, expected, "{line:?}");
            server.await.unwrap();
        }
    }

    #[test]
    fn task_plans_include_dependencies_once_preserve_order_and_resolve_env_references_explicitly() {
        let root = project();
        write(
            &root,
            json!({
                "compile": { "command": "build" },
                "api": { "command": "serve", "type": "service", "depends_on": ["compile"], "ready": { "type": "port", "port": 1234 }, "env": { "PORT": "1234", "TOKEN": { "from_env": "TB_TEST_API_TOKEN" } } },
                "web": { "command": "web", "depends_on": ["compile", "api"] }
            }),
            json!({ "dev": ["web", "api"] }),
        );
        let plan = load(&root, Some("dev"), None).unwrap();
        assert_eq!(plan.order, ["compile", "api", "web"]);
        assert_eq!(plan.group.as_deref(), Some("dev"));
        assert_eq!(plan.tasks.len(), 3);
        assert_eq!(plan.project_root, std::fs::canonicalize(&root).unwrap().display().to_string());
        assert_eq!(plan.tasks["compile"].cwd, plan.project_root);
        assert_eq!(plan.digest, crate::layout::sha256_hex(&std::fs::read_to_string(root.join(".termbridge.json")).unwrap()));
        std::env::remove_var("TB_TEST_API_TOKEN");
        let missing = task_environment(&plan.tasks["api"]).unwrap_err();
        assert!(missing.contains("Missing environment reference"), "{missing}");
        std::env::set_var("TB_TEST_API_TOKEN", "secret fixture");
        let environment = task_environment(&plan.tasks["api"]).unwrap();
        std::env::remove_var("TB_TEST_API_TOKEN");
        assert_eq!(environment, BTreeMap::from([("PORT".to_string(), "1234".to_string()), ("TOKEN".to_string(), "secret fixture".to_string())]));
        let unknown = error_of(&root, Some("missing"));
        assert!(unknown.contains("Unknown task group"), "{unknown}");
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn invalid_plans_fail_before_execution() {
        let root = project();
        let cases = [
            (json!({ "a": { "command": "a", "depends_on": ["b"] }, "b": { "command": "b", "depends_on": ["a"] } }), "cycle"),
            (json!({ "a": { "command": "a", "depends_on": ["missing"] } }), "Unknown task dependency"),
            (json!({ "a": { "command": "a", "cwd": ".." } }), "inside the project"),
            (json!({ "a": { "command": "a", "env": { "TERMBRIDGE_HOME": "evil" } } }), "reserved"),
            (json!({ "a": { "command": " " } }), "nonempty"),
            (json!({ "a": { "command": "中".repeat(30000) } }), "64 KiB"),
            (json!({ "a": { "command": "echo a\u{0}b" } }), "NUL"),
            (json!({ "a": { "command": "echo a", "env": { "VALUE": "a\u{0}b" } } }), "NUL"),
            (json!({ "a": { "command": "a", "type": "service", "ready": { "type": "http", "url": "https://example.com/" } } }), "loopback"),
            (json!({ "a": { "command": "a", "ready": { "type": "port", "port": 80 } } }), "only for services"),
        ];
        for (tasks, expected) in cases {
            write(&root, tasks, json!({}));
            let error = error_of(&root, None);
            assert!(error.contains(expected), "expected /{expected}/, got: {error}");
        }
        // A symlink that points out of the project is caught after resolution.
        std::os::unix::fs::symlink(root.parent().unwrap(), root.join("outside")).unwrap();
        write(&root, json!({ "a": { "command": "a", "cwd": "outside" } }), json!({}));
        let error = error_of(&root, None);
        assert!(error.contains("inside the project"), "{error}");
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn the_plan_schema_is_strict_and_selection_is_a_group_or_task_names() {
        let root = project();
        let file = root.join(".termbridge.json");
        let missing = error_of(&root, None);
        assert!(missing.contains("ENOENT"), "{missing}");
        std::fs::write(&file, r#"{"version":2,"tasks":{"a":{"command":"a"}}}"#).unwrap();
        assert!(error_of(&root, None).contains("version"));
        std::fs::write(&file, "{").unwrap();
        assert!(error_of(&root, None).starts_with("SyntaxError"));
        write(&root, json!({ "a": { "command": "a", "bogus": 1 } }), json!({}));
        assert!(error_of(&root, None).contains("Unrecognized key"));
        write(&root, json!({}), json!({}));
        assert!(error_of(&root, None).contains("Expected 1–30 project tasks"));
        write(&root, json!({ "bad name": { "command": "a" } }), json!({}));
        assert!(error_of(&root, None).contains("Invalid key in record"));
        write(&root, json!({ "a": { "command": "a" } }), json!({ "g": [] }));
        assert!(error_of(&root, None).contains("1 to 30 task names"));
        write(&root, json!({ "a": { "command": "a", "type": "batch" } }), json!({}));
        assert!(error_of(&root, None).contains("tasks.a.type"));
        write(&root, json!({ "a": { "command": "a", "ready": { "type": "port", "port": 0 } } }), json!({}));
        assert!(error_of(&root, None).contains("tasks.a.ready.port"));
        write(&root, json!({ "a": { "command": "a" }, "b": { "command": "b" } }), json!({ "g": ["a"] }));
        let both = load(&root, Some("g"), Some(&["b".to_string()])).err().unwrap_or_default();
        assert!(both.contains("not both"), "{both}");
        assert_eq!(load(&root, None, Some(&["b".to_string()])).unwrap().order, ["b"]);
        assert_eq!(load(&root, Some("g"), None).unwrap().order, ["a"]);
        assert_eq!(load(&root, Some(""), Some(&[])).unwrap().order, ["a", "b"], "empty selections mean every task");
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn omitted_fields_take_their_defaults_and_literals_are_masked_in_the_plan_view() {
        let root = project();
        write(
            &root,
            json!({
                "a": { "command": "a" },
                "svc": { "command": "s", "type": "service", "ready": { "type": "log", "pattern": "ready" }, "env": { "K": "v", "R": { "from_env": "HOME" } }, "keep_awake": true }
            }),
            json!({}),
        );
        let plan = load(&root, None, None).unwrap();
        assert_eq!(plan.order, ["a", "svc"]);
        assert!(plan.group.is_none());
        let a = &plan.tasks["a"];
        assert_eq!((a.kind.as_str(), a.timeout_ms, a.keep_awake, a.depends_on.is_empty(), a.env.is_empty(), a.ready.is_none()), ("command", 300_000, None, true, true, true));
        assert_eq!(a.cwd, plan.project_root);
        let svc = &plan.tasks["svc"];
        assert_eq!((svc.kind.as_str(), svc.keep_awake, svc.ready.as_ref().map(|r| r.timeout_ms)), ("service", Some(true), Some(30_000)));
        let view = plan.masked_json();
        assert_eq!(view["order"], json!(["a", "svc"]));
        assert_eq!(view["tasks"]["svc"]["env"], json!({ "K": "<literal>", "R": { "from_env": "HOME" } }));
        assert_eq!(view["tasks"]["svc"]["ready"], json!({ "type": "log", "pattern": "ready", "timeout_ms": 30000 }));
        assert_eq!(view["tasks"]["a"]["timeout_ms"], json!(300000));
        assert_eq!(view["group"], Value::Null);
        let _ = std::fs::remove_dir_all(&root);
    }
}
