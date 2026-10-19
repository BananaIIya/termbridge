//! Clocks, panic containment for request futures, and the UTF-16 and UTF-8
//! helpers that keep text offsets identical to the TypeScript side.

use std::sync::OnceLock;

/// `eprintln!` that never panics. A worker's stderr is a log file on the state
/// volume; with the disk full (ENOSPC) or the file gone (EPIPE) `eprintln!`
/// panics, which on an exit path turns an orderly exit into a crash. A line
/// that cannot be written is dropped.
#[macro_export]
macro_rules! log_line {
    ($($arg:tt)*) => {{
        use ::std::io::Write as _;
        let _ = ::std::writeln!(::std::io::stderr().lock(), $($arg)*);
    }};
}
use std::time::{Instant, SystemTime, UNIX_EPOCH};

/// Wall-clock epoch milliseconds. Only for timestamps that are stored or
/// compared with stored times; never for timeouts or intervals.
pub fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

/// Monotonic milliseconds for deadlines and intervals, immune to the system
/// clock being stepped. Offset so a zero-initialised "last time" reads as long
/// ago rather than as now.
pub fn mono_ms() -> u64 {
    static START: OnceLock<Instant> = OnceLock::new();
    START.get_or_init(Instant::now).elapsed().as_millis() as u64 + (1 << 32)
}

/// Poll a future inside `catch_unwind`, so a panic in a request handler turns
/// into an error reply instead of a silently vanished task.
pub struct CatchUnwind<F>(pub F);

impl<F: std::future::Future> std::future::Future for CatchUnwind<F> {
    type Output = Result<F::Output, ()>;

    fn poll(self: std::pin::Pin<&mut Self>, cx: &mut std::task::Context<'_>) -> std::task::Poll<Self::Output> {
        // SAFETY: the inner future is never moved out of the pinned wrapper.
        let inner = unsafe { self.map_unchecked_mut(|s| &mut s.0) };
        match std::panic::catch_unwind(std::panic::AssertUnwindSafe(move || inner.poll(cx))) {
            Ok(std::task::Poll::Ready(value)) => std::task::Poll::Ready(Ok(value)),
            Ok(std::task::Poll::Pending) => std::task::Poll::Pending,
            Err(_) => std::task::Poll::Ready(Err(())),
        }
    }
}

/// UTF-16 length, which is what JavaScript string lengths and slices count.
pub fn utf16_len(text: &str) -> usize {
    text.chars().map(char::len_utf16).sum()
}

/// UTF-16 offset of a byte index inside `text`.
pub fn utf16_offset(text: &str, byte_index: usize) -> usize {
    utf16_len(&text[..byte_index.min(text.len())])
}

/// Streaming UTF-8 decoder that holds an incomplete trailing sequence for the
/// next chunk and replaces invalid bytes with U+FFFD, like Node's StringDecoder.
#[derive(Default)]
pub struct Utf8Stream {
    carry: Vec<u8>,
}

impl Utf8Stream {
    pub fn push(&mut self, chunk: &[u8]) -> String {
        let mut data = std::mem::take(&mut self.carry);
        data.extend_from_slice(chunk);
        let mut out = String::with_capacity(data.len());
        let mut rest: &[u8] = &data;
        loop {
            match std::str::from_utf8(rest) {
                Ok(valid) => {
                    out.push_str(valid);
                    break;
                }
                Err(error) => {
                    let (valid, after) = rest.split_at(error.valid_up_to());
                    out.push_str(std::str::from_utf8(valid).unwrap_or(""));
                    match error.error_len() {
                        Some(len) => {
                            out.push('\u{FFFD}');
                            rest = &after[len..];
                        }
                        None => {
                            self.carry = after.to_vec();
                            break;
                        }
                    }
                }
            }
        }
        out
    }

    /// End of stream: whatever is still held is an invalid sequence.
    pub fn finish(&mut self) -> String {
        if self.carry.is_empty() {
            String::new()
        } else {
            self.carry.clear();
            "\u{FFFD}".to_string()
        }
    }
}

pub fn is_continuation(byte: u8) -> bool {
    byte & 0xc0 == 0x80
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn catch_unwind_turns_a_panicking_future_into_err() {
        let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
        let hook = std::panic::take_hook();
        std::panic::set_hook(Box::new(|_| {}));
        let caught = runtime.block_on(CatchUnwind(async {
            tokio::task::yield_now().await;
            panic!("handler bug");
        }));
        std::panic::set_hook(hook);
        assert!(caught.is_err());
        assert_eq!(runtime.block_on(CatchUnwind(async { 7 })), Ok(7));
    }

    #[test]
    fn mono_ms_is_monotonic_and_offset() {
        let a = mono_ms();
        let b = mono_ms();
        assert!(b >= a);
        assert!(a >= 1 << 32);
    }
}
