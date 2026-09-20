//! Bounded journal pump (formerly apps/worker/output-pump.ts, removed in S2). PTY text is queued in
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

    /// Persist everything the pump holds, as the worker's drain loop does once
    /// storage accepts every batch. Returns the records and how often the
    /// producer was told to resume.
    fn drain_all(pump: &mut Pump) -> (Vec<Vec<u8>>, usize) {
        let mut records = Vec::new();
        let mut resumes = 0;
        while let Some(batch) = pump.next_batch().map(<[u8]>::to_vec) {
            let len = batch.len();
            records.push(batch);
            if pump.committed(len) {
                resumes += 1;
            }
        }
        (records, resumes)
    }

    fn concat(records: &[Vec<u8>]) -> String {
        String::from_utf8(records.concat()).expect("every record decodes on its own, so their concatenation does too")
    }

    #[test]
    fn small_chunks_coalesce_while_preserving_unicode_and_order() {
        let mut pump = Pump::new();
        let text = format!("中文🙂{}", "x".repeat(90));
        for _ in 0..10_000 {
            pump.push(&text);
        }
        let (records, _) = drain_all(&mut pump);
        assert_eq!(concat(&records), text.repeat(10_000));
        assert!(records.len() < 70, "expected coalescing, got {} records", records.len());
        assert!(records.iter().all(|record| record.len() <= CHUNK_BYTES && std::str::from_utf8(record).is_ok()));
        assert_eq!(pump.pending_bytes(), 0);
    }

    #[test]
    fn small_output_flushes_quickly_and_coalesces_only_when_sustained() {
        let mut pump = Pump::new();
        assert!(matches!(pump.push("a"), (false, PushAction::Schedule(QUICK_FLUSH_MS))));
        for _ in 0..4 {
            let len = pump.next_batch().unwrap().len();
            pump.committed(len);
            pump.push("b");
        }
        assert!(matches!(pump.push("c"), (false, PushAction::Schedule(COALESCE_MS))), "four back-to-back records switch to the coalescing window");
        let big = "x".repeat(CHUNK_BYTES);
        assert!(matches!(pump.push(&big), (false, PushAction::FlushNow)));
        pump.closed = true;
        assert!(matches!(pump.push("ignored"), (false, PushAction::None)));
        assert!(matches!(Pump::new().push(""), (false, PushAction::None)));
    }

    #[test]
    fn failed_coalesced_batch_stays_ahead_of_newly_arriving_output() {
        let mut pump = Pump::new();
        let mut attempts: Vec<String> = Vec::new();
        let mut output = String::new();
        pump.push("first");
        pump.push("第二");
        let first = pump.next_batch().unwrap().to_vec();
        attempts.push(String::from_utf8(first).unwrap());
        pump.failed("ENOSPC".into());
        pump.push("third");
        while let Some(batch) = pump.next_batch().map(<[u8]>::to_vec) {
            let text = String::from_utf8(batch).unwrap();
            attempts.push(text.clone());
            output.push_str(&text);
            pump.committed(text.len());
        }
        assert_eq!(attempts, ["first第二", "first第二", "third"]);
        assert_eq!(output, "first第二third");
    }

    #[test]
    fn failed_persistence_waits_for_backoff_and_retries_the_same_bytes_once() {
        let mut pump = Pump::new();
        pump.push("中文 retained");
        let batch = pump.next_batch().unwrap().to_vec();
        let failed_at = mono_ms();
        assert_eq!(pump.failed("ENOSPC".into()), 250);
        assert!(pump.degraded());
        assert_eq!(pump.last_error(), Some("ENOSPC"));
        for _ in 0..20 {
            assert!(!pump.may_flush(false), "a regular flush sits out the backoff");
        }
        assert_eq!(pump.pending_bytes(), "中文 retained".len());
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
        while !pump.may_flush(false) {
            assert!(std::time::Instant::now() < deadline, "backoff never expired");
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
        assert!(mono_ms() - failed_at >= 240, "retried before the backoff elapsed");
        let retry = pump.next_batch().unwrap().to_vec();
        assert_eq!(retry, batch);
        pump.committed(retry.len());
        assert!(pump.next_batch().is_none(), "the bytes are persisted exactly once");
        assert_eq!(pump.pending_bytes(), 0);
        assert!(!pump.degraded());
        assert_eq!(pump.last_error(), None);
    }

    #[test]
    fn slow_disk_pauses_producer_bounds_records_and_resumes_without_losing_utf8() {
        let mut pump = Pump::new();
        let text = "你好🙂".repeat(3000);
        let mut expected = String::new();
        let mut paused = false;
        while !paused {
            expected.push_str(&text);
            let (pause, _) = pump.push(&text);
            paused = pause;
        }
        assert!(pump.paused);
        assert!(pump.pending_bytes() < HIGH_WATER_BYTES + 30_000);
        let (records, resumes) = drain_all(&mut pump);
        assert!(records.iter().all(|record| record.len() <= CHUNK_BYTES));
        assert_eq!(concat(&records), expected);
        assert_eq!(pump.pending_bytes(), 0);
        assert_eq!(resumes, 1);
        assert!(!pump.paused);
    }

    #[test]
    fn persistent_storage_failure_keeps_backpressure_until_recovery() {
        let mut pump = Pump::new();
        pump.push("small-first");
        assert_eq!(pump.next_batch().unwrap(), b"small-first");
        pump.failed("ENOSPC".into());
        let mut expected = String::from("small-first");
        let chunk = "中文🙂".repeat(1000);
        let mut paused = false;
        while !paused {
            expected.push_str(&chunk);
            let (pause, _) = pump.push(&chunk);
            paused = pause;
        }
        let pending = pump.pending_bytes();
        assert!(pending < HIGH_WATER_BYTES + 10_000);
        assert!(!pump.may_flush(false), "storage is still unavailable");
        assert!(pump.paused);
        assert_eq!(pump.pending_bytes(), pending, "nothing moves while the store is down");
        // Recovery: the scheduled retry fires and the store accepts writes again.
        pump.clear_retry();
        assert!(pump.may_flush(false));
        let (records, resumes) = drain_all(&mut pump);
        assert!(!pump.paused);
        assert_eq!(resumes, 1);
        assert_eq!(pump.pending_bytes(), 0);
        assert_eq!(concat(&records), expected);
    }

    #[test]
    fn forced_flush_skips_backoff_instead_of_sitting_on_it() {
        let mut pump = Pump::new();
        pump.push("keep-me");
        let len = pump.next_batch().unwrap().len();
        pump.failed("ENOSPC".into());
        assert!(pump.pending_bytes() > 0);
        assert!(!pump.may_flush(false));
        assert!(pump.may_flush(true), "a forced flush ignores the backoff");
        assert!(!pump.degraded());
        assert_eq!(pump.failed("ENOSPC".into()), 500, "the delay keeps growing while the store fails");
        assert!(!pump.may_flush(false));
        // The exit path clears the backoff and shortens further retries.
        pump.reset_for_exit();
        assert!(pump.may_flush(false));
        assert!(!pump.degraded());
        assert_eq!(pump.failed("ENOSPC".into()), 20);
        pump.closed = true;
        assert!(!pump.may_flush(false));
        assert!(pump.may_flush(true), "a closed pump still drains when forced");
        assert_eq!(pump.next_batch().unwrap().len(), len);
        pump.committed(len);
        assert_eq!(pump.pending_bytes(), 0);
    }

    #[test]
    fn backoff_doubles_up_to_a_cap_and_resets_after_a_commit() {
        let mut pump = Pump::new();
        pump.push("x");
        let len = pump.next_batch().unwrap().len();
        let delays: Vec<u64> = (0..7).map(|_| pump.failed("ENOSPC".into())).collect();
        assert_eq!(delays, [250, 500, 1000, 2000, 4000, 5000, 5000]);
        pump.committed(len);
        pump.push("y");
        pump.next_batch();
        assert_eq!(pump.failed("ENOSPC".into()), 250);
    }

    #[test]
    fn unpausable_output_has_a_hard_byte_cap_and_reports_every_discarded_byte() {
        let mut pump = Pump::new();
        let text = "中文🙂".repeat(1_000_000);
        pump.push(&text);
        assert!(pump.pending_bytes() <= MAX_PENDING_BYTES);
        assert_eq!(pump.pending_bytes() as u64 + pump.dropped_bytes(), text.len() as u64);
        assert!(pump.dropped_bytes() > 0);
        let (records, _) = drain_all(&mut pump);
        let result = concat(&records);
        assert!(text.starts_with(&result));
        assert_eq!(result.len(), text.len() - pump.dropped_bytes() as usize);
    }
}
