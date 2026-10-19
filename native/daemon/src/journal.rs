//! Bounded background journal I/O shared by history, offline reads and readiness.
//! Neither index reconstruction nor scanning may occupy the daemon's local runtime.

use std::path::PathBuf;
use std::sync::Arc;
use std::time::{Duration, Instant};

use regex::Regex;
use serde_json::Value;
use termbridge_common::store::Store;
use tokio::sync::Semaphore;

const BUDGET: Duration = Duration::from_secs(5);
const EXPIRED: &str = "Journal operation exceeded its execution budget";

pub async fn read<T, F>(dir: PathBuf, work: F) -> Result<Option<T>, String>
where
    T: Send + 'static,
    F: FnOnce(Store, Instant) -> Result<T, String> + Send + 'static,
{
    blocking(move |deadline| {
        let Some(store) = Store::open_read_only(&dir) else { return Ok(None) };
        if Instant::now() >= deadline {
            return Err(EXPIRED.into());
        }
        work(store, deadline).map(Some)
    }).await
}

pub async fn blocking<T, F>(work: F) -> Result<T, String>
where
    T: Send + 'static,
    F: FnOnce(Instant) -> Result<T, String> + Send + 'static,
{
    static QUEUE: std::sync::OnceLock<Arc<Semaphore>> = std::sync::OnceLock::new();
    static ACTIVE: std::sync::OnceLock<Arc<Semaphore>> = std::sync::OnceLock::new();
    let deadline = Instant::now() + BUDGET;
    let queue = QUEUE.get_or_init(|| Arc::new(Semaphore::new(64))).clone().try_acquire_owned().map_err(|_| "Too many pending journal operations")?;
    let active = ACTIVE.get_or_init(|| Arc::new(Semaphore::new(4))).clone();
    let operation = async move {
        let permit = active.acquire_owned().await.map_err(|error| error.to_string())?;
        tokio::task::spawn_blocking(move || {
            // Keep both permits until the actual I/O finishes, including when
            // the caller times out or disconnects: blocking jobs cannot cancel.
            let (_queue, _permit) = (queue, permit);
            if Instant::now() >= deadline {
                return Err(EXPIRED.into());
            }
            work(deadline)
        }).await.map_err(|error| error.to_string())?
    };
    tokio::time::timeout_at(tokio::time::Instant::from_std(deadline), operation).await.map_err(|_| EXPIRED.to_string())?
}

pub async fn search(dir: PathBuf, query: String, regex: Option<Regex>, max_hits: usize) -> Result<Option<Vec<Value>>, String> {
    read(dir, move |store, deadline| {
        let hits = store.view().search(&query, regex.as_ref(), None, max_hits.clamp(1, termbridge_common::contract::MAX_SEARCH_HITS as usize), deadline)?;
        Ok(hits.into_iter().map(|hit| serde_json::json!({ "seq": hit.seq, "ts": hit.ts, "text": hit.text })).collect())
    }).await
}
