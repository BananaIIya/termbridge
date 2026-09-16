//! Project task plans from `.termbridge.json` (packages/project-tasks) and
//! service readiness probes (FeatureService.taskReady).

use std::collections::{BTreeMap, HashMap, HashSet};
use std::io::{Read, Write};
use std::net::{SocketAddr, TcpStream, ToSocketAddrs};
use std::path::{Component, Path, PathBuf};
use std::time::Duration;

use serde_json::{Map, Value};
use termbridge_common::store::Store;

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

/// loadTaskPlan.
pub fn load_task_plan(project: &str, group: Option<&str>, tasks: Option<&[String]>) -> Result<TaskPlan, String> {
    let root = std::fs::canonicalize(project).map_err(|e| node_fs_error(&e, "realpath", Path::new(project)))?;
    let file = root.join(".termbridge.json");
    let meta = std::fs::metadata(&file).map_err(|e| node_fs_error(&e, "stat", &file))?;
    if meta.len() > 1024 * 1024 {
        return Err(".termbridge.json exceeds 1 MiB".into());
    }
    let raw = std::fs::read_to_string(&file).map_err(|e| node_fs_error(&e, "open", &file))?;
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
            let Some(store) = Store::open_read_only(&crate::layout::log_dir_for(id, generation)) else { return false };
            crate::sessions::store_search(&store, pattern, None, None, 1).is_ok_and(|hits| !hits.is_empty())
        }
        ReadyKind::Port(port) => {
            let address = SocketAddr::from(([127, 0, 0, 1], *port as u16));
            tokio::time::timeout(Duration::from_millis(500), tokio::net::TcpStream::connect(address)).await.is_ok_and(|r| r.is_ok())
        }
        ReadyKind::Http(url) => {
            let Some(url) = parse_url(url) else { return false };
            if url.scheme != "http" {
                // TLS is not available without a TLS stack; https readiness never passes.
                return false;
            }
            let probe = tokio::task::spawn_blocking(move || http_ok(&url));
            tokio::time::timeout(Duration::from_millis(1100), probe).await.is_ok_and(|r| r.unwrap_or(false))
        }
    }
}

/// GET without redirects: a 2xx status within one second.
fn http_ok(url: &Url) -> bool {
    let host = url.host.trim_start_matches('[').trim_end_matches(']');
    let Ok(addresses) = (host, url.port).to_socket_addrs() else { return false };
    for address in addresses {
        let Ok(mut stream) = TcpStream::connect_timeout(&address, Duration::from_millis(1000)) else { continue };
        let _ = stream.set_read_timeout(Some(Duration::from_millis(1000)));
        let _ = stream.set_write_timeout(Some(Duration::from_millis(1000)));
        let authority = if url.port == 80 { url.host.clone() } else { format!("{}:{}", url.host, url.port) };
        let request = format!("GET {} HTTP/1.1\r\nHost: {authority}\r\nAccept: */*\r\nConnection: close\r\n\r\n", url.path);
        if stream.write_all(request.as_bytes()).is_err() {
            return false;
        }
        let mut head = Vec::new();
        let mut buf = [0u8; 256];
        while !head.windows(2).any(|w| w == b"\r\n") && head.len() < 4096 {
            match stream.read(&mut buf) {
                Ok(0) | Err(_) => break,
                Ok(n) => head.extend_from_slice(&buf[..n]),
            }
        }
        let line = String::from_utf8_lossy(&head);
        let status = line.split_whitespace().nth(1).and_then(|s| s.parse::<u16>().ok()).unwrap_or(0);
        return (200..300).contains(&status);
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;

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
}
