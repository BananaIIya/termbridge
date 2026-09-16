//! Bounded journal pump (apps/worker/output-pump.ts). PTY text is queued in
//! UTF-8-safe chunks, drained into the store, and the producer is paused while
//! storage cannot keep up. The worker owns the store, so draining lives there;
//! this type only holds the queue and the retry/backoff state.

use std::collections::VecDeque;

use crate::util::{is_continuation, mono_ms};

pub const CHUNK_BYTES: usize = 16 * 1024;
pub const HIGH_WATER_BYTES: usize = 64 * 1024;
pub const MAX_PENDING_BYTES: usize = 8 * 1024 * 1024;
/// Small output waits this long for the rest of its burst...
pub const QUICK_FLUSH_MS: u64 = 2;
/// ...unless output is sustained, where records coalesce over this window.
pub const COALESCE_MS: u64 = 50;

#[derive(Default)]
pub struct Pump {
    queue: VecDeque<Vec<u8>>,
    head_offset: usize,
    retry_batch: Option<Vec<u8>>,
    bytes: usize,
    retry_at: u64,
    delay: u64,
    pub paused: bool,
    pub closed: bool,
    dropped: u64,
    failure: Option<String>,
    recent_flushes: VecDeque<u64>,
}

pub enum PushAction {
    None,
    FlushNow,
    Schedule(u64),
}

impl Pump {
    pub fn new() -> Self {
        Self { delay: 250, ..Default::default() }
    }

    pub fn pending_bytes(&self) -> usize {
        self.bytes
    }

    pub fn degraded(&self) -> bool {
        self.retry_at > 0
    }

    pub fn dropped_bytes(&self) -> u64 {
        self.dropped
    }

    pub fn last_error(&self) -> Option<&str> {
        self.failure.as_deref()
    }

    /// Returns whether the producer must now pause, and what flush to arrange.
    pub fn push(&mut self, text: &str) -> (bool, PushAction) {
        if self.closed || text.is_empty() {
            return (false, PushAction::None);
        }
        let data = text.as_bytes();
        let mut accepted = data.len().min(MAX_PENDING_BYTES.saturating_sub(self.bytes));
        while accepted > 0 && accepted < data.len() && is_continuation(data[accepted]) {
            accepted -= 1;
        }
        self.dropped += (data.len() - accepted) as u64;
        let data = &data[..accepted];
        let mut start = 0;
        while start < data.len() {
            let mut end = (start + CHUNK_BYTES).min(data.len());
            while end < data.len() && is_continuation(data[end]) {
                end -= 1;
            }
            self.queue.push_back(data[start..end].to_vec());
            start = end;
        }
        self.bytes += data.len();
        let mut pause = false;
        if self.bytes >= HIGH_WATER_BYTES && !self.paused {
            self.paused = true;
            pause = true;
        }
        if self.bytes >= CHUNK_BYTES {
            (pause, PushAction::FlushNow)
        } else if self.sustained() {
            (pause, PushAction::Schedule(COALESCE_MS))
        } else {
            (pause, PushAction::Schedule(QUICK_FLUSH_MS))
        }
    }

    /// A command's echo and its output arrive a few milliseconds apart; holding
    /// both for a fixed 50 ms made every interactive step lag by that much.
    /// Coalesce only while records are already being written back to back:
    /// four or more within the last 100 ms.
    fn sustained(&mut self) -> bool {
        let since = mono_ms().saturating_sub(100);
        while self.recent_flushes.front().is_some_and(|&at| at < since) {
            self.recent_flushes.pop_front();
        }
        self.recent_flushes.len() >= 4
    }

    /// Whether a non-forced flush may run now (backoff after a failure).
    pub fn may_flush(&mut self, force: bool) -> bool {
        if self.closed && !force {
            return false;
        }
        let now = mono_ms();
        if self.retry_at > 0 && now + 60_000 < self.retry_at {
            self.retry_at = 0;
        }
        if force {
            self.retry_at = 0;
            return true;
        }
        now >= self.retry_at
    }

    /// Next batch to persist: a previously failed batch first, so a retry never
    /// reorders output. The bytes stay owned here until `committed` or `failed`.
    pub fn next_batch(&mut self) -> Option<&[u8]> {
        if self.retry_batch.is_some() {
            return self.retry_batch.as_deref();
        }
        if self.queue.is_empty() {
            return None;
        }
        let mut out = Vec::with_capacity(CHUNK_BYTES);
        while let Some(chunk) = self.queue.front() {
            if out.len() >= CHUNK_BYTES {
                break;
            }
            let room = CHUNK_BYTES - out.len();
            let mut end = chunk.len().min(self.head_offset + room);
            while end < chunk.len() && end > self.head_offset && is_continuation(chunk[end]) {
                end -= 1;
            }
            if end == self.head_offset {
                break;
            }
            out.extend_from_slice(&chunk[self.head_offset..end]);
            self.head_offset = end;
            if end == chunk.len() {
                self.queue.pop_front();
                self.head_offset = 0;
            }
        }
        self.retry_batch = Some(out);
        self.retry_batch.as_deref()
    }

    pub fn committed(&mut self, len: usize) -> bool {
        self.failure = None;
        self.retry_at = 0;
        self.delay = 250;
        self.retry_batch = None;
        self.bytes -= len.min(self.bytes);
        self.recent_flushes.push_back(mono_ms());
        if self.recent_flushes.len() > 8 {
            self.recent_flushes.pop_front();
        }
        if self.paused && self.bytes < HIGH_WATER_BYTES / 2 {
            self.paused = false;
            return true;
        }
        false
    }

    /// Returns the retry delay to schedule.
    pub fn failed(&mut self, error: String) -> u64 {
        self.failure = Some(error);
        self.retry_at = mono_ms() + self.delay;
        let delay = self.delay;
        self.delay = (self.delay * 2).min(5000);
        delay
    }

    pub fn clear_retry(&mut self) {
        self.retry_at = 0;
    }

    pub fn reset_for_exit(&mut self) {
        self.retry_at = 0;
        self.delay = 20;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn batches_never_split_a_code_point() {
        let mut pump = Pump::new();
        let text = "中".repeat(30_000);
        let (pause, _) = pump.push(&text);
        assert!(pause);
        let mut total = 0;
        #[allow(clippy::while_let_loop)]
        loop {
            let Some(batch) = pump.next_batch() else { break };
            assert!(std::str::from_utf8(batch).is_ok());
            let n = batch.len();
            assert!(n <= CHUNK_BYTES);
            total += n;
            pump.committed(n);
        }
        assert_eq!(total, text.len());
        assert_eq!(pump.pending_bytes(), 0);
    }

    #[test]
    fn a_failed_batch_is_retried_from_the_same_bytes() {
        let mut pump = Pump::new();
        pump.push("hello-world");
        let first = pump.next_batch().unwrap().to_vec();
        assert_eq!(first, b"hello-world");
        let again = pump.next_batch().unwrap();
        assert_eq!(again, first.as_slice());
        pump.failed("disk full".into());
        let retry_len = {
            let retry = pump.next_batch().unwrap();
            assert_eq!(retry, first.as_slice());
            retry.len()
        };
        pump.committed(retry_len);
        assert_eq!(pump.pending_bytes(), 0);
        assert!(pump.next_batch().is_none());
    }
}
