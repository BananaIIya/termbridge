//! Output journal. Byte-compatible with packages/output-store/index.ts: the
//! daemon opens these segments read-only while this worker appends to them.
//!
//! Record: u32 LE seq, u64 LE ts (ms), u32 LE len, payload. Segment files start
//! with the magic "TBL1". index.json lists segments with a sparse position
//! index every 16 KiB.

use std::collections::{HashSet, VecDeque};
use std::fs::{self, File, OpenOptions};
use std::io::{self, BufRead, BufReader, Read, Seek, SeekFrom};
use std::ops::ControlFlow;
use std::os::unix::fs::{FileExt, OpenOptionsExt};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Instant, UNIX_EPOCH};

use base64::Engine;
use regex::Regex;
use serde::{Deserialize, Deserializer, Serialize};

use crate::paths::{atomic_write, ensure_private_dir, restrict_to_current_user};
use crate::util::{is_continuation, mono_ms, now_ms, utf16_len, utf16_offset};

pub const MAX_RECORD_BYTES: usize = 32 * 1024 * 1024;
const BIN_MAGIC: &[u8; 4] = b"TBL1";
const POSITION_STRIDE: u64 = 16 * 1024;
const INDEX_FLUSH_MS: u64 = 1000;

#[derive(Clone, Debug)]
pub struct Event {
    pub seq: u64,
    pub ts: u64,
    pub bytes: Arc<[u8]>,
}

fn de_u64<'de, D: Deserializer<'de>>(d: D) -> Result<u64, D::Error> {
    let value = serde_json::Value::deserialize(d)?;
    Ok(value.as_f64().filter(|f| f.is_finite() && *f >= 0.0).map(|f| f as u64).unwrap_or(0))
}

/// Index timestamps are integer milliseconds (disk.index). Builds before that
/// rule wrote fractional stat mtimes into rebuilt indexes; they truncate here.
fn de_opt_u64<'de, D: Deserializer<'de>>(d: D) -> Result<Option<u64>, D::Error> {
    let value = serde_json::Value::deserialize(d)?;
    Ok(value.as_f64().filter(|f| f.is_finite() && *f >= 0.0).map(|f| f as u64))
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize)]
pub struct Position {
    #[serde(deserialize_with = "de_u64")]
    pub seq: u64,
    #[serde(deserialize_with = "de_u64")]
    pub offset: u64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SegmentMeta {
    pub file: String,
    #[serde(default, deserialize_with = "de_u64")]
    pub first_seq: u64,
    #[serde(default, deserialize_with = "de_u64")]
    pub last_seq: u64,
    #[serde(default, deserialize_with = "de_u64")]
    pub bytes: u64,
    #[serde(default, deserialize_with = "de_u64")]
    pub created_at: u64,
    #[serde(default, deserialize_with = "de_opt_u64", skip_serializing_if = "Option::is_none")]
    pub last_write_at: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub positions: Option<Vec<Position>>,
}

impl SegmentMeta {
    fn written_at(&self) -> f64 {
        self.last_write_at.unwrap_or(self.created_at) as f64
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoreIndex {
    #[serde(default, deserialize_with = "de_u64")]
    pub oldest_seq: u64,
    #[serde(default, deserialize_with = "de_u64")]
    pub latest_seq: u64,
    pub segments: Vec<SegmentMeta>,
}

#[derive(Clone, Copy)]
pub struct Retention {
    pub max_disk_bytes: f64,
    pub max_age_ms: f64,
}

pub struct ReadSlice {
    pub events: Vec<Event>,
    pub next_seq: u64,
    pub next_offset: u64,
    pub required_bytes: Option<u64>,
    pub truncated: bool,
    pub gap: bool,
    pub oldest_seq: u64,
    pub latest_seq: u64,
}

/// Test-only fault: opening a journal segment fails with ENOSPC while index,
/// checkpoint and exit writes still work. The TypeScript worker gets the same
/// fault from tests/fixtures/fail-worker-journal.mjs via NODE_OPTIONS.
fn journal_open_fault() -> io::Result<()> {
    if std::env::var_os("TERMBRIDGE_TEST_FAIL_JOURNAL_OPEN").is_some_and(|v| v == "1") {
        return Err(io::Error::new(io::ErrorKind::StorageFull, "test storage full"));
    }
    Ok(())
}

pub struct Store {
    pub latest_seq: u64,
    pub durable_seq: u64,
    pub oldest_seq: u64,
    pub log_dir: PathBuf,
    events: VecDeque<Event>,
    mem_bytes: usize,
    max_mem_bytes: usize,
    max_segment_bytes: u64,
    index: StoreIndex,
    current_file: Option<PathBuf>,
    handle: Option<File>,
    current_size: u64,
    closed: bool,
    write_degraded: bool,
    index_degraded: bool,
    index_dirty_at: Option<u64>,
    echo_nonce: Option<String>,
}

/// The file in a log directory that names the nonce its shell integration
/// puts in echo markers. Plain text built from this journal honours only
/// markers carrying it (`AnsiStripper::with_echo_nonce`).
pub const ECHO_NONCE_FILE: &str = "echo-nonce";

/// The echo nonce of the journal in `log_dir`, if its worker recorded one.
pub fn read_echo_nonce(log_dir: &Path) -> Option<String> {
    let text = fs::read_to_string(log_dir.join(ECHO_NONCE_FILE)).ok()?;
    let nonce = text.trim();
    (nonce.len() == crate::ansi::NONCE_LEN).then(|| nonce.to_string())
}

impl Store {
    /// `log_dir` is paths.log_dir from the boot file.
    pub fn open(log_dir: &Path, max_memory_bytes: usize, max_segment_bytes: u64) -> io::Result<Self> {
        let log_dir = log_dir.to_path_buf();
        ensure_private_dir(&log_dir)?;
        let index = load_or_rebuild_index(&log_dir);
        let oldest_seq = if index.oldest_seq == 0 { 1 } else { index.oldest_seq };
        let latest_seq = index.latest_seq;
        let mut store = Self {
            latest_seq,
            durable_seq: latest_seq,
            oldest_seq,
            log_dir,
            events: VecDeque::new(),
            mem_bytes: 0,
            max_mem_bytes: max_memory_bytes.max(64),
            max_segment_bytes: max_segment_bytes.max(256),
            index,
            current_file: None,
            handle: None,
            current_size: 0,
            closed: false,
            write_degraded: false,
            index_degraded: false,
            index_dirty_at: None,
            echo_nonce: None,
        };
        store.echo_nonce = read_echo_nonce(&store.log_dir);
        store.hydrate_memory();
        // A new writer always starts a fresh segment. The previous writer may
        // have left a torn tail; appending behind it would hide later records.
        // Preserve the old bytes for readers/recovery, without truncating them.
        Ok(store)
    }

    /// A reader for a journal some worker owns (or owned): no memory tail, no
    /// directory creation, no index write, and appends refused. None when the
    /// directory does not exist.
    pub fn open_read_only(log_dir: &Path) -> Option<Self> {
        if !log_dir.is_dir() {
            return None;
        }
        let index = load_or_rebuild_index_with(log_dir, false);
        let oldest_seq = if index.oldest_seq == 0 { 1 } else { index.oldest_seq };
        let latest_seq = index.latest_seq;
        Some(Self {
            latest_seq,
            durable_seq: latest_seq,
            oldest_seq,
            log_dir: log_dir.to_path_buf(),
            events: VecDeque::new(),
            mem_bytes: 0,
            max_mem_bytes: 64,
            max_segment_bytes: 256,
            index,
            current_file: None,
            handle: None,
            current_size: 0,
            closed: true,
            write_degraded: false,
            index_degraded: false,
            index_dirty_at: None,
            echo_nonce: read_echo_nonce(log_dir),
        })
    }

    /// Record the nonce this journal's echo markers carry, for every reader of
    /// the directory. The worker sets it once, before its shell starts.
    pub fn set_echo_nonce(&mut self, nonce: &str) -> io::Result<()> {
        self.echo_nonce = Some(nonce.to_string());
        // Only read back to build plain text: losing it to a crash shows
        // echoed command lines, it never hides output. No fsync.
        atomic_write(&self.log_dir.join(ECHO_NONCE_FILE), format!("{nonce}\n").as_bytes(), false)
    }

    pub fn echo_nonce(&self) -> Option<&str> {
        self.echo_nonce.as_deref()
    }

    pub fn index(&self) -> &StoreIndex {
        &self.index
    }

    pub fn persistence_state(&self) -> &'static str {
        if self.write_degraded || self.index_degraded {
            "degraded"
        } else {
            "healthy"
        }
    }

    /// Sequence, write and index one record. On error nothing became durable:
    /// the seq is rewound so the caller's retry reuses it, and the next write
    /// lands at the same offset, overwriting any partial record.
    pub fn append(&mut self, data: &[u8], retention: Option<Retention>) -> io::Result<Event> {
        if self.closed {
            return Err(io::Error::other("OutputStore is closed"));
        }
        if data.len() > MAX_RECORD_BYTES {
            return Err(io::Error::other(format!("Output record exceeds {MAX_RECORD_BYTES} bytes")));
        }
        let event = Event { seq: self.latest_seq + 1, ts: now_ms(), bytes: Arc::from(data) };
        self.latest_seq = event.seq;
        if let Err(error) = self.write_record(&event) {
            self.write_degraded = true;
            if self.latest_seq == event.seq {
                self.latest_seq = event.seq - 1;
            }
            return Err(error);
        }
        self.write_degraded = false;
        if let Some(retention) = retention {
            self.prune_retained(retention);
        }
        self.persist_index(false);
        Ok(event)
    }

    fn write_record(&mut self, event: &Event) -> io::Result<()> {
        if event.seq > 0xffff_fff0 {
            return Err(io::Error::other("Output sequence number is near the journal limit; rotate the terminal generation"));
        }
        self.ensure_writable_segment()?;
        let mut rec = Vec::with_capacity(16 + event.bytes.len());
        rec.extend_from_slice(&(event.seq as u32).to_le_bytes());
        rec.extend_from_slice(&event.ts.to_le_bytes());
        rec.extend_from_slice(&(event.bytes.len() as u32).to_le_bytes());
        rec.extend_from_slice(&event.bytes);
        let handle = self.handle.as_ref().ok_or_else(|| io::Error::other("journal segment is not open"))?;
        handle.write_all_at(&rec, self.current_size)?;
        self.current_size += rec.len() as u64;
        let size = self.current_size;
        let record_offset = size - rec.len() as u64;
        let current = self.index.segments.last_mut().ok_or_else(|| io::Error::other("journal index lost its segment"))?;
        if current.first_seq == 0 {
            current.first_seq = event.seq;
        }
        current.last_seq = event.seq;
        current.last_write_at = Some(event.ts);
        current.bytes = size;
        record_position(current.positions.get_or_insert_with(Vec::new), event.seq, record_offset);
        let first_of_only = self.index.segments.len() == 1 && self.index.segments[0].first_seq == event.seq;
        self.index.latest_seq = event.seq;
        if self.index.oldest_seq < 1 || first_of_only {
            let first = self.index.segments.first().map(|s| s.first_seq).unwrap_or(0);
            self.index.oldest_seq = if first == 0 { event.seq } else { first };
            self.oldest_seq = self.index.oldest_seq;
        }
        self.durable_seq = event.seq;
        self.push_memory(event.clone());
        Ok(())
    }

    fn ensure_writable_segment(&mut self) -> io::Result<()> {
        if self.current_file.is_none() {
            self.open_new_segment()?;
        }
        if self.index.segments.last().map(|s| s.bytes >= self.max_segment_bytes).unwrap_or(false) {
            self.open_new_segment()?;
        }
        if self.handle.is_none() {
            let reopened = self.current_file.as_ref().map(|file| {
                journal_open_fault()?;
                OpenOptions::new().read(true).write(true).custom_flags(libc::O_CLOEXEC).open(file).and_then(|handle| {
                    // The real file size, not the index: after a crash the index can lag.
                    let size = handle.metadata()?.len();
                    Ok((handle, size))
                })
            });
            match reopened {
                Some(Ok((handle, size))) => {
                    self.handle = Some(handle);
                    self.current_size = size;
                }
                _ => self.open_new_segment()?,
            }
        }
        Ok(())
    }

    fn open_new_segment(&mut self) -> io::Result<()> {
        self.handle = None;
        journal_open_fault()?;
        let file = self.next_segment_path();
        let handle = OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(true)
            .mode(0o600)
            .custom_flags(libc::O_CLOEXEC)
            .open(&file)?;
        restrict_to_current_user(&file);
        handle.write_all_at(BIN_MAGIC, 0)?;
        self.handle = Some(handle);
        self.current_size = BIN_MAGIC.len() as u64;
        let now = now_ms();
        self.index.segments.push(SegmentMeta {
            file: file.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default(),
            first_seq: 0,
            last_seq: 0,
            bytes: BIN_MAGIC.len() as u64,
            created_at: now,
            last_write_at: Some(now),
            positions: Some(Vec::new()),
        });
        self.current_file = Some(file);
        // Register eagerly; if the index cannot be written the journal stays
        // writable in degraded mode and recovery enumerates the segment.
        self.persist_index(true);
        Ok(())
    }

    fn next_segment_path(&self) -> PathBuf {
        let re = Regex::new(r"segment-(\d+)").expect("static regex");
        let next = self
            .index
            .segments
            .iter()
            .filter_map(|s| re.captures(&s.file).and_then(|c| c[1].parse::<u64>().ok()))
            .max()
            .unwrap_or(0)
            + 1;
        self.log_dir.join(format!("segment-{next:06}.tblog"))
    }

    /// `force` writes now; otherwise the index is flushed at most once a second
    /// by `flush_index_if_due`.
    fn persist_index(&mut self, force: bool) {
        if !force {
            if self.index_dirty_at.is_none() && !self.closed {
                self.index_dirty_at = Some(mono_ms());
            }
            return;
        }
        self.index_dirty_at = None;
        if self.closed && !self.log_dir.exists() {
            return;
        }
        let Ok(mut json) = serde_json::to_vec(&self.index) else { return };
        json.push(b'\n');
        match atomic_write(&self.log_dir.join("index.json"), &json, false) {
            Ok(()) => self.index_degraded = false,
            Err(_) => {
                self.index_degraded = true;
                if !self.closed {
                    self.index_dirty_at = Some(mono_ms());
                }
            }
        }
    }

    /// Milliseconds until a pending index flush is due, if one is pending.
    pub fn index_flush_due_in(&self) -> Option<u64> {
        self.index_dirty_at.map(|at| (at + INDEX_FLUSH_MS).saturating_sub(mono_ms()))
    }

    pub fn flush_index_if_due(&mut self) {
        if let Some(at) = self.index_dirty_at {
            if mono_ms().saturating_sub(at) >= INDEX_FLUSH_MS {
                self.persist_index(true);
            }
        }
    }

    pub fn prune_retained(&mut self, retention: Retention) {
        if self.closed {
            return;
        }
        let mut bytes = self.index.segments.iter().map(|s| s.bytes as f64).sum::<f64>();
        let now = now_ms() as f64;
        if let (Some(_), Some(active)) = (&self.current_file, self.index.segments.last()) {
            if now - active.written_at() > retention.max_age_ms {
                self.handle = None;
                self.current_file = None;
            }
        }
        let current = self.current_file.clone();
        let log_dir = self.log_dir.clone();
        let any = self.index.segments.iter().any(|s| {
            Some(log_dir.join(&s.file)) != current && (bytes > retention.max_disk_bytes || now - s.written_at() > retention.max_age_ms)
        });
        if !any {
            return;
        }
        self.drop_segments(|segment| {
            if bytes <= retention.max_disk_bytes && now - segment.written_at() <= retention.max_age_ms {
                return false;
            }
            bytes -= segment.bytes as f64;
            true
        });
    }

    fn drop_segments(&mut self, mut predicate: impl FnMut(&SegmentMeta) -> bool) {
        let mut kept = Vec::with_capacity(self.index.segments.len());
        for segment in std::mem::take(&mut self.index.segments) {
            let full = self.log_dir.join(&segment.file);
            if predicate(&segment) && Some(&full) != self.current_file.as_ref() {
                match fs::remove_file(&full) {
                    Ok(()) => continue,
                    Err(error) if error.kind() == io::ErrorKind::NotFound => continue,
                    Err(_) => kept.push(segment),
                }
            } else {
                kept.push(segment);
            }
        }
        self.index.segments = kept;
        self.index.oldest_seq = self.index.segments.first().map(|s| s.first_seq).unwrap_or(self.latest_seq + 1);
        self.oldest_seq = self.index.oldest_seq;
        self.persist_index(true);
        let oldest = self.oldest_seq;
        self.events.retain(|event| event.seq >= oldest);
        self.mem_bytes = self.events.iter().map(|e| e.bytes.len()).sum();
    }

    fn hydrate_memory(&mut self) {
        if self.latest_seq == 0 {
            return;
        }
        let mut tail: Vec<Event> = Vec::new();
        let mut bytes = 0usize;
        'outer: for segment in self.index.segments.iter().rev() {
            let mut events = Vec::new();
            let _ = visit_segment_file(&self.log_dir.join(&segment.file), 1, segment.positions.as_deref(), &mut |event| {
                events.push(event);
                ControlFlow::Continue(())
            });
            for event in events.into_iter().rev() {
                bytes += event.bytes.len();
                tail.push(event);
                if bytes >= self.max_mem_bytes {
                    break 'outer;
                }
            }
        }
        tail.reverse();
        for event in tail {
            self.push_memory(event);
        }
    }

    fn push_memory(&mut self, event: Event) {
        self.mem_bytes += event.bytes.len();
        self.events.push_back(event);
        while self.mem_bytes > self.max_mem_bytes && self.events.len() > 1 {
            if let Some(dropped) = self.events.pop_front() {
                self.mem_bytes -= dropped.bytes.len();
            }
        }
    }

    pub fn read(&self, from_seq: u64, from_offset: u64, max_bytes: u64, max_lines: u64) -> ReadSlice {
        let mut gap = from_seq < self.oldest_seq;
        let start = if gap { self.oldest_seq } else { from_seq };
        let mut events: Vec<Event> = Vec::new();
        let mut bytes_left = max_bytes as usize;
        let mut lines_left = max_lines;
        let mut next_seq = start;
        let mut next_offset = if gap { 0 } else { from_offset as usize };
        let mut truncated = false;
        let mut required_bytes = None;
        let durable = self.durable_seq;
        self.visit_events(start, &mut |event: Event| {
            if event.seq > next_seq {
                gap = true;
                next_seq = event.seq;
                next_offset = 0;
            }
            let len = event.bytes.len();
            let offset = if event.seq == start { next_offset } else { 0 };
            let mut end = len.min(offset.saturating_add(bytes_left));
            // Never return half a UTF-8 code point, even with a one-byte limit.
            while end > offset && end < len && is_continuation(event.bytes[end]) {
                end -= 1;
            }
            if end == offset && offset < len {
                if events.is_empty() {
                    let mut boundary = offset + 1;
                    while boundary < len && is_continuation(event.bytes[boundary]) {
                        boundary += 1;
                    }
                    required_bytes = Some((boundary - offset) as u64);
                }
                truncated = true;
                return ControlFlow::Break(());
            }
            for i in offset..end {
                if lines_left == 0 {
                    end = i;
                    break;
                }
                if event.bytes[i] == b'\n' {
                    lines_left -= 1;
                }
            }
            if end > offset {
                let part: Arc<[u8]> = Arc::from(&event.bytes[offset..end]);
                bytes_left -= end - offset;
                events.push(Event { seq: event.seq, ts: event.ts, bytes: part });
            }
            if end < len {
                next_seq = event.seq;
                next_offset = end;
                truncated = true;
                return ControlFlow::Break(());
            }
            next_seq = event.seq + 1;
            next_offset = 0;
            if bytes_left == 0 || lines_left == 0 {
                truncated = next_seq <= durable;
                return ControlFlow::Break(());
            }
            ControlFlow::Continue(())
        });
        if !truncated && next_seq <= durable {
            gap = true;
            next_seq = durable + 1;
            next_offset = 0;
        }
        ReadSlice {
            events,
            next_seq,
            next_offset: next_offset as u64,
            required_bytes,
            truncated,
            gap,
            oldest_seq: self.oldest_seq,
            latest_seq: durable,
        }
    }

    fn visit_events(&self, start: u64, f: &mut dyn FnMut(Event) -> ControlFlow<()>) {
        visit_events(self.events.iter(), &self.index.segments, &self.log_dir, self.latest_seq, start, f);
    }

    pub fn recent_text(&self, max_bytes: usize) -> String {
        let mut parts: Vec<Arc<[u8]>> = Vec::new();
        let mut total = 0usize;
        if !self.events.is_empty() {
            for event in self.events.iter().rev() {
                parts.push(event.bytes.clone());
                total += event.bytes.len();
                if total >= max_bytes {
                    break;
                }
            }
            return decode_recent_tail(parts, max_bytes);
        }
        'outer: for segment in self.index.segments.iter().rev() {
            let events = read_segment_tail(&self.log_dir.join(&segment.file), segment, max_bytes.saturating_sub(total) as u64);
            for event in events.iter().rev() {
                parts.push(event.bytes.clone());
                total += event.bytes.len();
                if total >= max_bytes {
                    break 'outer;
                }
            }
        }
        decode_recent_tail(parts, max_bytes)
    }

    pub fn last_event_ts(&self) -> Option<u64> {
        self.events.back().map(|e| e.ts)
    }

    /// An owned copy of what a search needs, so it can run off the event loop
    /// while appends continue.
    pub fn view(&self) -> StoreView {
        StoreView {
            events: self.events.iter().cloned().collect(),
            segments: self.index.segments.clone(),
            log_dir: self.log_dir.clone(),
            latest_seq: self.latest_seq,
            oldest_seq: self.oldest_seq,
            echo_nonce: self.echo_nonce.clone(),
        }
    }

    pub fn close(&mut self) {
        self.closed = true;
        self.handle = None;
        self.persist_index(true);
        self.current_file = None;
    }
}

pub struct StoreView {
    events: Vec<Event>,
    segments: Vec<SegmentMeta>,
    log_dir: PathBuf,
    latest_seq: u64,
    pub oldest_seq: u64,
    echo_nonce: Option<String>,
}

fn visit_events<'a>(
    mut memory: impl Iterator<Item = &'a Event> + Clone,
    segments: &[SegmentMeta],
    log_dir: &Path,
    latest_seq: u64,
    start: u64,
    f: &mut dyn FnMut(Event) -> ControlFlow<()>,
) {
    let mem_oldest = memory.clone().next().map(|e| e.seq).unwrap_or(latest_seq + 1);
    if start >= mem_oldest {
        for event in memory.by_ref() {
            if event.seq >= start && f(event.clone()).is_break() {
                return;
            }
        }
        return;
    }
    for segment in segments {
        if segment.last_seq < start {
            continue;
        }
        let flow = visit_segment_file(&log_dir.join(&segment.file), start, segment.positions.as_deref(), &mut |event| {
            if event.seq >= start {
                f(event)
            } else {
                ControlFlow::Continue(())
            }
        });
        if flow.is_break() {
            return;
        }
    }
}

fn record_position(positions: &mut Vec<Position>, seq: u64, offset: u64) {
    match positions.last() {
        Some(last) if !(seq > last.seq && offset.saturating_sub(last.offset) >= POSITION_STRIDE) => {}
        _ => positions.push(Position { seq, offset }),
    }
}

fn visit_segment_file(file: &Path, from_seq: u64, positions: Option<&[Position]>, f: &mut dyn FnMut(Event) -> ControlFlow<()>) -> ControlFlow<()> {
    let Ok(handle) = File::open(file) else { return ControlFlow::Continue(()) };
    let size = handle.metadata().map(|m| m.len()).unwrap_or(0);
    let mut magic = [0u8; 4];
    let is_bin = size >= 4 && handle.read_exact_at(&mut magic, 0).is_ok() && &magic == BIN_MAGIC;
    if !is_bin {
        return visit_jsonl_segment(handle, from_seq, f);
    }
    let mut offset = 4u64;
    if let Some(positions) = positions.filter(|p| !p.is_empty()) {
        let idx = positions.partition_point(|p| p.seq <= from_seq);
        if idx > 0 {
            let pos = positions[idx - 1];
            if pos.seq <= from_seq && pos.offset >= 4 && pos.offset < size {
                offset = pos.offset;
            }
        }
    }
    let mut reader = BufReader::with_capacity(64 * 1024, handle);
    if reader.seek(SeekFrom::Start(offset)).is_err() {
        return ControlFlow::Continue(());
    }
    let mut head = [0u8; 16];
    while offset + 16 <= size {
        if reader.read_exact(&mut head).is_err() {
            break;
        }
        let seq = u32::from_le_bytes(head[0..4].try_into().unwrap_or([0; 4])) as u64;
        let ts = u64::from_le_bytes(head[4..12].try_into().unwrap_or([0; 8]));
        let len = u32::from_le_bytes(head[12..16].try_into().unwrap_or([0; 4])) as u64;
        if len as usize > MAX_RECORD_BYTES || offset + 16 + len > size {
            break;
        }
        if seq >= from_seq {
            let mut bytes = vec![0u8; len as usize];
            if reader.read_exact(&mut bytes).is_err() {
                break;
            }
            if f(Event { seq, ts, bytes: Arc::from(bytes) }).is_break() {
                return ControlFlow::Break(());
            }
        } else if reader.seek_relative(len as i64).is_err() {
            break;
        }
        offset += 16 + len;
    }
    ControlFlow::Continue(())
}

#[derive(Deserialize)]
struct DiskRecord {
    #[serde(deserialize_with = "de_u64")]
    seq: u64,
    #[serde(deserialize_with = "de_u64")]
    ts: u64,
    b64: String,
}

fn visit_jsonl_segment(handle: File, from_seq: u64, f: &mut dyn FnMut(Event) -> ControlFlow<()>) -> ControlFlow<()> {
    for line in BufReader::new(handle).lines() {
        let Ok(line) = line else { break };
        if line.trim().is_empty() {
            continue;
        }
        let Ok(rec) = serde_json::from_str::<DiskRecord>(&line) else { continue };
        if rec.seq < from_seq {
            continue;
        }
        let bytes = base64::engine::general_purpose::STANDARD.decode(rec.b64.as_bytes()).unwrap_or_default();
        if f(Event { seq: rec.seq, ts: rec.ts, bytes: Arc::from(bytes) }).is_break() {
            return ControlFlow::Break(());
        }
    }
    ControlFlow::Continue(())
}

fn read_all(file: &Path) -> Vec<Event> {
    let mut events = Vec::new();
    let _ = visit_segment_file(file, 1, None, &mut |event| {
        events.push(event);
        ControlFlow::Continue(())
    });
    events
}

fn seq_near_end(segment: &SegmentMeta, needed_payload: u64) -> u64 {
    let Some(positions) = segment.positions.as_ref().filter(|p| !p.is_empty()) else {
        return segment.first_seq.max(1);
    };
    let want = needed_payload + POSITION_STRIDE;
    for (i, pos) in positions.iter().enumerate().rev() {
        if i == 0 || segment.bytes.saturating_sub(pos.offset) >= want {
            return pos.seq;
        }
    }
    positions[0].seq
}

fn read_segment_tail(file: &Path, segment: &SegmentMeta, needed_payload: u64) -> Vec<Event> {
    let mut want = needed_payload;
    loop {
        let start_seq = seq_near_end(segment, want);
        let mut events = Vec::new();
        let _ = visit_segment_file(file, start_seq, segment.positions.as_deref(), &mut |event| {
            events.push(event);
            ControlFlow::Continue(())
        });
        let got: u64 = events.iter().map(|e| e.bytes.len() as u64).sum();
        if got >= needed_payload || start_seq <= segment.first_seq.max(1) || want >= segment.bytes {
            return events;
        }
        want += POSITION_STRIDE;
    }
}

fn decode_recent_tail(mut parts: Vec<Arc<[u8]>>, max_bytes: usize) -> String {
    parts.reverse();
    let buf: Vec<u8> = parts.iter().flat_map(|p| p.iter().copied()).collect();
    let mut start = buf.len().saturating_sub(max_bytes);
    while start > 0 && start < buf.len() && is_continuation(buf[start]) {
        start += 1;
    }
    String::from_utf8_lossy(&buf[start..]).into_owned()
}

fn mtime_ms(meta: &fs::Metadata) -> u64 {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn tblog_names(dir: &Path) -> Vec<String> {
    let mut names: Vec<String> = fs::read_dir(dir)
        .map(|entries| {
            entries
                .filter_map(Result::ok)
                .map(|e| e.file_name().to_string_lossy().to_string())
                .filter(|name| name.ends_with(".tblog"))
                .collect()
        })
        .unwrap_or_default();
    names.sort();
    names
}

/// The directory's index, repaired from its segment files when needed, and
/// written back: for the directory's owner (this worker).
pub fn load_or_rebuild_index(dir: &Path) -> StoreIndex {
    load_or_rebuild_index_with(dir, true)
}

/// `persist: false` repairs in memory only: a reader must never write over
/// the index of a directory a live worker owns.
pub fn load_or_rebuild_index_with(dir: &Path, persist: bool) -> StoreIndex {
    let file = dir.join("index.json");
    if let Ok(text) = fs::read_to_string(&file) {
        if let Ok(mut parsed) = serde_json::from_str::<StoreIndex>(&text) {
            let actual: HashSet<String> = tblog_names(dir).into_iter().collect();
            let indexed: HashSet<String> = parsed.segments.iter().map(|s| s.file.clone()).collect();
            if actual != indexed {
                return rebuild_index(dir, Some(&parsed), persist);
            }
            let sizes: Vec<u64> = parsed.segments.iter().map(|s| fs::metadata(dir.join(&s.file)).map(|m| m.len()).unwrap_or(0)).collect();
            let changed: Vec<usize> = parsed.segments.iter().enumerate().filter(|(i, s)| sizes[*i] != s.bytes).map(|(i, _)| i).collect();
            if changed.is_empty() {
                return parsed;
            }
            let last = parsed.segments.len() - 1;
            if changed == [last] && sizes[last] > parsed.segments[last].bytes {
                refresh_stale_index(dir, &mut parsed);
                return parsed;
            }
            return rebuild_index(dir, Some(&parsed), persist);
        }
    }
    rebuild_index(dir, None, persist)
}

fn refresh_stale_index(dir: &Path, parsed: &mut StoreIndex) {
    let Some(last) = parsed.segments.last_mut() else { return };
    let full = dir.join(&last.file);
    let Ok(meta) = fs::metadata(&full) else { return };
    let events = read_all(&full);
    last.bytes = meta.len();
    last.last_write_at = Some(mtime_ms(&meta));
    if let (Some(first), Some(end)) = (events.first(), events.last()) {
        last.first_seq = first.seq;
        last.last_seq = end.seq;
        parsed.latest_seq = end.seq;
        let head = parsed.segments.first().map(|s| s.first_seq).unwrap_or(0);
        if head != 0 {
            parsed.oldest_seq = head;
        }
    }
}

fn rebuild_index(dir: &Path, previous: Option<&StoreIndex>, persist: bool) -> StoreIndex {
    let mut segments = Vec::new();
    let mut oldest = 0u64;
    let mut latest = previous.map(|p| p.latest_seq).unwrap_or(0);
    for name in tblog_names(dir) {
        let full = dir.join(&name);
        let Ok(meta) = fs::metadata(&full) else { continue };
        let events = read_all(&full);
        if events.is_empty() && meta.len() <= 4 {
            continue;
        }
        let first = events.first().map(|e| e.seq);
        let last = events.last().map(|e| e.seq);
        segments.push(SegmentMeta {
            file: name,
            first_seq: first.unwrap_or(0),
            last_seq: last.unwrap_or(0),
            bytes: meta.len(),
            created_at: mtime_ms(&meta),
            last_write_at: Some(mtime_ms(&meta)),
            positions: None,
        });
        if let Some(first) = first {
            if oldest == 0 || first < oldest {
                oldest = first;
            }
        }
        if let Some(last) = last {
            latest = latest.max(last);
        }
    }
    let index = StoreIndex { oldest_seq: if oldest == 0 { latest + 1 } else { oldest }, latest_seq: latest, segments };
    if persist {
        if let Ok(mut json) = serde_json::to_vec(&index) {
            json.push(b'\n');
            let _ = atomic_write(&dir.join("index.json"), &json, true);
        }
    }
    index
}

pub struct Hit {
    pub seq: u64,
    pub ts: u64,
    pub text: String,
}

struct Line {
    seq: u64,
    ts: u64,
    text: String,
}

/// Bytes at the start of `buf` that form complete UTF-8 sequences.
fn utf8_complete_prefix(buf: &[u8]) -> usize {
    if buf.is_empty() {
        return 0;
    }
    let mut i = buf.len();
    while i > 0 && is_continuation(buf[i - 1]) {
        i -= 1;
    }
    if i == 0 {
        return 0;
    }
    let lead = buf[i - 1];
    let needed = if lead & 0x80 == 0 {
        1
    } else if lead & 0xe0 == 0xc0 {
        2
    } else if lead & 0xf0 == 0xe0 {
        3
    } else if lead & 0xf8 == 0xf0 {
        4
    } else {
        1
    };
    if buf.len() - (i - 1) < needed {
        i - 1
    } else {
        buf.len()
    }
}

/// The last char boundary at or before UTF-16 offset `units`: its byte index and
/// its UTF-16 offset. A character that would straddle `units` is left out, as
/// utf16SafeEnd() keeps a surrogate pair whole.
fn floor_utf16(text: &str, units: usize) -> (usize, usize) {
    let mut count = 0usize;
    for (index, ch) in text.char_indices() {
        let next = count + ch.len_utf16();
        if next > units {
            return (index, count);
        }
        count = next;
    }
    (text.len(), count)
}

/// The first char boundary at or after UTF-16 offset `units` (utf16SafeStart()).
fn ceil_utf16(text: &str, units: usize) -> (usize, usize) {
    let mut count = 0usize;
    for (index, ch) in text.char_indices() {
        if count >= units {
            return (index, count);
        }
        count += ch.len_utf16();
    }
    (text.len(), count)
}

impl StoreView {
    /// Line-oriented scan with the same windowing as the TypeScript
    /// searchLines(): very long lines are cut into overlapping windows so a
    /// match straddling a cut is still found once. Windows, overlaps and
    /// offsets count UTF-16 code units, as JavaScript strings do, so both
    /// workers cut a long line at the same places and return the same hits.
    /// `query_len` is in UTF-16 code units too.
    fn lines(&self, start: u64, query_len: usize, deadline: Instant, emit: &mut dyn FnMut(Line) -> ControlFlow<()>) -> Result<(), String> {
        let window = (64 * 1024).max(query_len * 2);
        let overlap = 4096usize.max(query_len);
        let mut pending = String::new();
        let mut seq = start;
        let mut ts = 0u64;
        let mut offset = 0usize;
        let mut carry: Vec<u8> = Vec::new();
        let mut seen: HashSet<(u64, usize)> = HashSet::new();
        let mut stopped = false;
        let mut expired = false;
        let mut push = |seq: u64, ts: u64, text: &str, at: usize, stopped: &mut bool| {
            if seen.insert((seq, at)) && emit(Line { seq, ts, text: text.to_string() }).is_break() {
                *stopped = true;
            }
        };
        let mut parser = crate::ansi::AnsiStripper::default().with_echo_nonce(self.echo_nonce.as_deref());
        visit_events(self.events.iter(), &self.segments, &self.log_dir, self.latest_seq, start, &mut |event| {
            // ANSI control strings can consume many records without emitting
            // any lines. Budget raw traversal, not just batches of plain text.
            if Instant::now() >= deadline {
                expired = true;
                return ControlFlow::Break(());
            }
            if pending.is_empty() && carry.is_empty() {
                seq = event.seq;
                ts = event.ts;
                offset = 0;
            }
            let mut buf = std::mem::take(&mut carry);
            buf.extend_from_slice(&event.bytes);
            let split = utf8_complete_prefix(&buf);
            pending.push_str(&parser.push(&String::from_utf8_lossy(&buf[..split])));
            carry = buf[split..].to_vec();
            let mut head = 0usize;
            while head < pending.len() {
                let rest = &pending[head..];
                // A UTF-16 unit takes at most three UTF-8 bytes, so a newline more
                // than 3 * window bytes away is past the window without counting.
                let line = rest.find('\n').filter(|end| *end <= 3 * window).map(|end| (end, utf16_len(&rest[..end]))).filter(|(_, units)| *units <= window);
                if let Some((end, units)) = line {
                    push(seq, ts, &rest[..end], offset, &mut stopped);
                    offset += units + 1;
                    head += end + 1;
                    seq = event.seq;
                    ts = event.ts;
                } else {
                    let (cut, cut_units) = floor_utf16(rest, window);
                    // Short enough to wait for more output, or a window too narrow for one character.
                    if cut == rest.len() || cut == 0 {
                        break;
                    }
                    push(seq, ts, &rest[..cut], offset, &mut stopped);
                    let (keep, keep_units) = ceil_utf16(rest, cut_units.saturating_sub(overlap));
                    offset += keep_units;
                    head += keep;
                    seq = event.seq;
                    ts = event.ts;
                }
                if stopped {
                    return ControlFlow::Break(());
                }
            }
            if head > 0 {
                pending.drain(..head);
            }
            ControlFlow::Continue(())
        });
        if expired || Instant::now() >= deadline {
            return Err("Search query exceeded its execution budget".into());
        }
        if stopped {
            return Ok(());
        }
        if !carry.is_empty() {
            pending.push_str(&parser.push(&String::from_utf8_lossy(&carry)));
        }
        if !pending.is_empty() {
            push(seq, ts, &pending, offset, &mut stopped);
        }
        Ok(())
    }

    /// `deadline` is fixed when the request arrives, so time spent queued for a
    /// search thread counts against the budget.
    pub fn search(&self, query: &str, regex: Option<&Regex>, from_seq: Option<u64>, max_hits: usize, deadline: Instant) -> Result<Vec<Hit>, String> {
        let mut hits: Vec<Hit> = Vec::new();
        let mut batch: Vec<Line> = Vec::new();
        let mut chars = 0usize;
        let mut failure: Option<String> = None;
        let flush = |batch: &mut Vec<Line>, hits: &mut Vec<Hit>| -> Result<(), String> {
            if Instant::now() >= deadline {
                return Err("Search query exceeded its execution budget".into());
            }
            for line in batch.drain(..) {
                if hits.len() >= max_hits {
                    break;
                }
                let matched = match regex {
                    Some(re) => re.is_match(&line.text),
                    None => line.text.contains(query),
                };
                if matched {
                    let text = snippet_around(&line.text, query, regex);
                    hits.push(Hit { seq: line.seq, ts: line.ts, text });
                }
            }
            Ok(())
        };
        self.lines(from_seq.unwrap_or(self.oldest_seq), query.encode_utf16().count(), deadline, &mut |line| {
            chars += line.text.len();
            batch.push(line);
            if chars >= 256 * 1024 || batch.len() >= 4096 {
                chars = 0;
                if let Err(error) = flush(&mut batch, &mut hits) {
                    failure = Some(error);
                    return ControlFlow::Break(());
                }
                if hits.len() >= max_hits {
                    return ControlFlow::Break(());
                }
            }
            ControlFlow::Continue(())
        })?;
        if let Some(error) = failure {
            return Err(error);
        }
        if !batch.is_empty() && hits.len() < max_hits {
            flush(&mut batch, &mut hits)?;
        }
        Ok(hits)
    }
}

fn snippet_around(text: &str, query: &str, regex: Option<&Regex>) -> String {
    let idx = if query.is_empty() {
        0
    } else if let Some(re) = regex {
        re.find(text).map(|m| utf16_offset(text, m.start())).unwrap_or(0)
    } else {
        text.find(query).map(|b| utf16_offset(text, b)).unwrap_or(0)
    };
    // Whole characters only, as snippetAround() in packages/output-store.
    let (begin, begin_units) = ceil_utf16(text, idx.saturating_sub(80));
    let (end, _) = floor_utf16(text, begin_units + 500);
    text[begin..end.max(begin)].to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn expired_search_rejects_control_only_output_without_waiting_for_plain_lines() {
        with_home(|dir| {
            let mut store = Store::open(dir, 1024, 1024 * 1024).unwrap();
            store.append(b"\x1b]0;hidden control payload", None).unwrap();
            assert!(matches!(store.view().search("missing", None, None, 1, Instant::now()), Err(error) if error.contains("budget")));
        });
    }

    fn with_home<F: FnOnce(&Path)>(f: F) {
        let dir = std::env::temp_dir().join(format!("tb-rust-store-{}", crate::paths::random_hex(6)));
        fs::create_dir_all(&dir).unwrap();
        let dir = fs::canonicalize(&dir).unwrap();
        // Tests share one process and the state root is set once, so each test
        // writes under a directory of its own inside it.
        crate::paths::init_state_root(&std::env::temp_dir());
        let outcome = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| f(&dir)));
        let _ = fs::remove_dir_all(&dir);
        if let Err(panic) = outcome {
            std::panic::resume_unwind(panic);
        }
    }

    #[test]
    fn reopening_a_torn_segment_preserves_it_and_keeps_new_records_readable() {
        with_home(|dir| {
            let mut store = Store::open(dir, 64, 1024 * 1024).unwrap();
            store.append(b"first\n", None).unwrap();
            let segment = store.current_file.clone().unwrap();
            store.close();
            let mut torn = fs::read(&segment).unwrap();
            torn.extend_from_slice(&2u32.to_le_bytes());
            torn.extend_from_slice(&1u64.to_le_bytes());
            torn.extend_from_slice(&1000u32.to_le_bytes());
            torn.extend_from_slice(b"partial");
            fs::write(&segment, &torn).unwrap();
            let reader = Store::open_read_only(dir).unwrap();
            assert_eq!(reader.read(1, 0, 1024, 100).events.len(), 1);
            assert_eq!(fs::read(&segment).unwrap(), torn, "a reader never repairs live files");
            let mut writer = Store::open(dir, 64, 1024 * 1024).unwrap();
            assert_eq!(writer.append(b"second\n", None).unwrap().seq, 2);
            writer.close();
            assert_eq!(fs::read(&segment).unwrap(), torn, "recovery retains the damaged segment");
            let reader = Store::open_read_only(dir).unwrap();
            let events = reader.read(1, 0, 1024, 100).events;
            assert_eq!(events.iter().map(|e| e.seq).collect::<Vec<_>>(), [1, 2]);
            assert_eq!(&*events[1].bytes, b"second\n");
        });
    }

    #[test]
    fn search_ignores_osc_payloads_across_records() {
        with_home(|dir| {
            let mut store = Store::open(dir, 1024, 1024).unwrap();
            store.append(b"\x1b]0;FAKE_READY", None).unwrap();
            store.append(b"\x07real \x1b[3", None).unwrap();
            store.append(b"1mREADY\x1b[0m\n", None).unwrap();
            let view = store.view();
            let deadline = Instant::now() + std::time::Duration::from_secs(1);
            assert!(view.search("FAKE_READY", None, None, 10, deadline).unwrap().is_empty());
            assert_eq!(view.search("real READY", None, None, 10, deadline).unwrap().len(), 1);
        });
    }

    /// Search honours only echo markers with the journal's own nonce, which
    /// every reader of the directory picks up, read-only ones included.
    #[test]
    fn search_hides_only_echoes_carrying_the_journal_nonce() {
        with_home(|dir| {
            let nonce = "5f0c6c1e-9d7a-4b8e-8f55-2c1d0e9b7a31";
            let mut store = Store::open(dir, 1024, 1024 * 1024).unwrap();
            store.set_echo_nonce(nonce).unwrap();
            let start = crate::ansi::echo_start_marker(nonce);
            let end = crate::ansi::echo_end_marker(nonce);
            store.append(format!("\x1b]{start}\x07\x1b[2m$ echo ECHOED\x1b[0m\n\x1b]{end}\x07ECHOED\n").as_bytes(), None).unwrap();
            // An old un-nonced marker in program output, then later output.
            store.append(b"\x1b]133;TermBridge;echo\x07AFTER_SPOOF\n", None).unwrap();
            let deadline = Instant::now() + std::time::Duration::from_secs(5);
            for view in [store.view(), Store::open_read_only(dir).unwrap().view()] {
                let hits = view.search("ECHOED", None, None, 10, deadline).unwrap();
                assert_eq!(hits.iter().map(|h| h.text.as_str()).collect::<Vec<_>>(), ["ECHOED"], "the echo line is left out, the output is not");
                assert_eq!(view.search("AFTER_SPOOF", None, None, 10, deadline).unwrap().len(), 1, "a spoofed marker hides nothing");
            }
            assert_eq!(read_echo_nonce(dir).as_deref(), Some(nonce));
            assert_eq!(Store::open(dir, 1024, 1024 * 1024).unwrap().echo_nonce(), Some(nonce));
        });
    }

    #[test]
    fn append_read_roundtrip_and_utf8_safe_limits() {
        with_home(|home| {
            let log_dir = home.join("state").join("logs").join(crate::paths::random_uuid()).join("1");
            let mut store = Store::open(&log_dir, 4 * 1024 * 1024, 4 * 1024 * 1024).unwrap();
            store.append("hello\n".as_bytes(), None).unwrap();
            store.append("你好\n".as_bytes(), None).unwrap();
            assert_eq!(store.durable_seq, 2);
            let slice = store.read(1, 0, 1024, 200);
            assert_eq!(slice.events.len(), 2);
            assert!(!slice.truncated);
            assert_eq!(slice.next_seq, 3);
            let tiny = store.read(2, 0, 1, 200);
            assert!(tiny.events.is_empty());
            assert_eq!(tiny.required_bytes, Some(3));
            store.close();
            let index = load_or_rebuild_index(&store.log_dir);
            assert_eq!(index.latest_seq, 2);
            assert_eq!(index.segments.len(), 1);
            let view = store.view();
            let hits = view.search("你好", None, None, 10, Instant::now() + std::time::Duration::from_secs(5)).unwrap();
            assert_eq!(hits.len(), 1);
            assert_eq!(hits[0].seq, 2);
        });
    }
}
