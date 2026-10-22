//! Headless screen model. Replaces @xterm/headless with alacritty_terminal.
//!
//! The TypeScript model parsed asynchronously and had to queue, cap and drop
//! pending chunks. Parsing here is synchronous and fast enough to run on every
//! durable batch, so the snapshot version always equals the durable seq and no
//! bytes are ever dropped.

use std::cell::RefCell;
use std::rc::Rc;
use std::time::Duration;

use alacritty_terminal::grid::Dimensions;
use alacritty_terminal::index::{Column, Line};
use alacritty_terminal::term::cell::{Cell, Flags};
use alacritty_terminal::term::{Config, Term, TermMode};
use alacritty_terminal::event::{Event, EventListener};
use alacritty_terminal::vte::ansi::{Color, NamedColor, Processor, Timeout};

use crate::protocol::SNAPSHOT_SCROLLBACK_LINES;
use crate::wire::{Cursor, Snapshot};

/// Synchronized updates (DECSET 2026) are applied immediately. A snapshot is a
/// read of the current state, and xterm's headless model never buffered them.
#[derive(Default)]
struct NoSync;

impl Timeout for NoSync {
    fn set_timeout(&mut self, _duration: Duration) {}
    fn clear_timeout(&mut self) {}
    fn pending_timeout(&self) -> bool {
        false
    }
}

/// Most reply bytes one write may produce. A reply is a few bytes; output
/// that is nothing but queries cannot make the terminal type without bound.
const MAX_REPLY_BYTES: usize = 64 * 1024;

/// Collects what the terminal says back to the program: answers to device
/// status, device attributes, mode and keyboard-mode queries (Event::PtyWrite).
/// Clipboard reads, colour and pixel-size queries are not answered.
#[derive(Clone, Default)]
struct Replies(Rc<RefCell<Vec<u8>>>);

impl EventListener for Replies {
    fn send_event(&self, event: Event) {
        if let Event::PtyWrite(text) = event {
            let mut buffer = self.0.borrow_mut();
            if buffer.len() + text.len() <= MAX_REPLY_BYTES {
                buffer.extend_from_slice(text.as_bytes());
            }
        }
    }
}

struct Size {
    cols: usize,
    rows: usize,
}

impl Dimensions for Size {
    fn total_lines(&self) -> usize {
        self.rows
    }
    fn screen_lines(&self) -> usize {
        self.rows
    }
    fn columns(&self) -> usize {
        self.cols
    }
}

pub struct Screen {
    term: Term<Replies>,
    replies: Replies,
    parser: Processor<NoSync>,
    pub cols: usize,
    pub rows: usize,
    pub version: u64,
    cached: Option<(u64, usize, usize, Snapshot)>,
}

/// Most history rows the model keeps. Snapshots show 500 rows, but widening the
/// terminal rejoins wrapped rows, so a snapshot after a resize draws on more
/// history than it shows: with 500 rows kept, lines that wrapped once came back
/// as 239 rows of scrollback, with a fragment on top. Four times the snapshot
/// covers that. Each row is a full-width row of 24-byte cells, so at 400
/// columns this is ~24 MB where the configurable 20000 was ~210 MB. Both workers
/// get terminal.scrollback_lines capped to it (resolveWorkerConfig).
const MAX_HISTORY_ROWS: usize = crate::contract::MAX_SCREEN_HISTORY_LINES;

/// Combining characters a snapshot keeps per cell. The model stores every one
/// it is sent, so a flood of them on one cell (9M marks made an 18.9 MB
/// snapshot) would otherwise exceed the frame limit on every inspect.
const MAX_COMBINING_PER_CELL: usize = 8;

/// Most bytes a snapshot's JSON may take. An inspect reply and a checkpoint
/// carry one, and the daemon forwards it inside its own replies, all bounded
/// by MAX_FRAME_BYTES; a quarter leaves room for everything around it.
pub const MAX_SNAPSHOT_BYTES: usize = crate::protocol::MAX_FRAME_BYTES / 4;

impl Screen {
    pub fn new(cols: usize, rows: usize, scrollback_lines: usize) -> Self {
        let config = Config { scrolling_history: scrollback_lines.clamp(SNAPSHOT_SCROLLBACK_LINES, MAX_HISTORY_ROWS), ..Config::default() };
        let replies = Replies::default();
        let term = Term::new(config, &Size { cols, rows }, replies.clone());
        Self { term, replies, parser: Processor::new(), cols, rows, version: 0, cached: None }
    }

    pub fn write(&mut self, bytes: &[u8], version: u64) {
        self.parser.advance(&mut self.term, bytes);
        self.version = version;
        self.cached = None;
    }

    /// What the terminal answered to queries in the output written so far;
    /// it belongs on the PTY's input, as a terminal would type it.
    pub fn take_replies(&mut self) -> Vec<u8> {
        std::mem::take(&mut *self.replies.0.borrow_mut())
    }

    pub fn resize(&mut self, cols: usize, rows: usize) {
        self.cols = cols;
        self.rows = rows;
        self.term.resize(Size { cols, rows });
        self.cached = None;
    }

    pub fn snapshot(&mut self) -> Snapshot {
        if let Some((version, cols, rows, value)) = &self.cached {
            if *version == self.version && *cols == self.cols && *rows == self.rows {
                return value.clone();
            }
        }
        let grid = self.term.grid();
        let cursor = grid.cursor.point;
        let columns = grid.columns();
        let alt_screen = self.term.mode().contains(TermMode::ALT_SCREEN);
        let wraps = |line: Line| columns > 0 && grid[line][Column(columns - 1)].flags.contains(Flags::WRAPLINE);
        // Scrollback then visible rows, oldest first, each with whether it
        // wraps into the next one, so a wrapped echo is seen as one line.
        let history = grid.history_size().min(SNAPSHOT_SCROLLBACK_LINES);
        let mut rows: Vec<(String, bool)> = Vec::with_capacity(history + self.rows);
        // A row that wraps is full to the margin: its trailing spaces belong
        // to the line that continues on the next row.
        for i in (1..=history).rev() {
            let line = Line(-(i as i32));
            let wrapped = wraps(line);
            rows.push((row_text(&grid[line], columns, if wrapped { columns } else { 0 }), wrapped));
        }
        for i in 0..grid.screen_lines() {
            let line = Line(i as i32);
            let wrapped = wraps(line);
            let keep_to = if wrapped { columns } else if cursor.line.0 == i as i32 { cursor.column.0 } else { 0 };
            rows.push((row_text(&grid[line], columns, keep_to), wrapped));
        }
        if !alt_screen {
            hide_integration_echoes(&mut rows);
        }
        let mut visible: Vec<String> = rows.split_off(history).into_iter().map(|(text, _)| text).collect();
        let scrollback: Vec<String> = rows.into_iter().map(|(text, _)| text).collect();
        let cursor_y = cursor.line.0.max(0) as usize;
        trim_trailing_blank_rows(&mut visible, cursor_y);
        let mut value = Snapshot {
            cols: self.cols,
            rows: self.rows,
            cursor: Cursor { x: cursor.column.0, y: cursor.line.0.max(0) as usize },
            alt_screen,
            visible,
            scrollback,
            version: self.version,
            dropped_bytes: 0,
        };
        fit_snapshot(&mut value, MAX_SNAPSHOT_BYTES);
        self.cached = Some((self.version, self.cols, self.rows, value.clone()));
        value
    }
}

/// Bytes `ch` takes inside a JSON string (serde_json's escaping).
fn char_json_len(ch: char) -> usize {
    match ch {
        '"' | '\\' | '\u{8}' | '\u{c}' | '\n' | '\r' | '\t' => 2,
        ch if (ch as u32) < 0x20 => 6,
        ch => ch.len_utf8(),
    }
}

/// Bytes `text` takes as a JSON array element: escaped, quoted, comma.
fn json_len(text: &str) -> usize {
    3 + text.chars().map(char_json_len).sum::<usize>()
}

/// Cut `text` to the longest prefix whose `json_len` is at most `budget`.
fn truncate_json(text: &mut String, budget: usize) {
    let mut used = 3;
    for (at, ch) in text.char_indices() {
        used += char_json_len(ch);
        if used > budget {
            text.truncate(at);
            return;
        }
    }
}

/// Keep a snapshot's JSON within `budget` bytes. The oldest scrollback goes
/// first; if the visible rows alone are still too big, each is cut to an
/// equal share. Rows are never removed from the visible screen, so the cursor
/// row stays addressable.
fn fit_snapshot(snapshot: &mut Snapshot, budget: usize) {
    // Everything but the rows (cursor, sizes, field names) is well under this.
    const FIXED: usize = 512;
    let rows = |rows: &[String]| rows.iter().map(|row| json_len(row)).sum::<usize>();
    let mut total = FIXED + rows(&snapshot.visible) + rows(&snapshot.scrollback);
    if total <= budget {
        return;
    }
    let mut dropped = 0;
    while total > budget && dropped < snapshot.scrollback.len() {
        total -= json_len(&snapshot.scrollback[dropped]);
        dropped += 1;
    }
    snapshot.scrollback.drain(..dropped);
    if total > budget {
        let share = budget.saturating_sub(FIXED) / snapshot.visible.len().max(1);
        for row in &mut snapshot.visible {
            truncate_json(row, share);
        }
    }
}

/// Drop unused rows under the cursor. A 40-row grid otherwise serializes a
/// full page of empty strings on every inspect.
fn trim_trailing_blank_rows(visible: &mut Vec<String>, cursor_y: usize) {
    if visible.is_empty() {
        return;
    }
    let last_text = visible.iter().rposition(|row| !row.is_empty()).unwrap_or(0);
    let keep = last_text.max(cursor_y).saturating_add(1).min(visible.len());
    visible.truncate(keep);
}

/// The lines the worker types into the shell to load its integration and to
/// start a tracked run (`runs::BOOTSTRAP_LINE`, `runs::run_line`). The shell's
/// line editor echoes them after the prompt. They mean nothing to a reader of
/// the screen, so a snapshot shows the prompt without them.
const BOOTSTRAP_ECHO: &str = " . \"$TERMBRIDGE_INTEGRATION\"";
const RUN_ECHO_HEAD: &str = " . \"$__tb_root\"/'";
const RUN_ECHO_TAIL: &str = ".run.sh'";

/// Chars at the end of `line` that are an integration echo, trailing spaces
/// included; 0 when it does not end with one.
fn integration_echo_len(line: &str) -> usize {
    let body = line.trim_end_matches(' ');
    let trailing = line.len() - body.len();
    if body.ends_with(BOOTSTRAP_ECHO) {
        return BOOTSTRAP_ECHO.chars().count() + trailing;
    }
    if let Some(head) = body.strip_suffix(RUN_ECHO_TAIL).and_then(|rest| rest.rfind(RUN_ECHO_HEAD).map(|at| (at, rest))) {
        let (at, rest) = head;
        let run_id = &rest[at + RUN_ECHO_HEAD.len()..];
        if crate::runs::valid_run_id(run_id) {
            return body[at..].chars().count() + trailing;
        }
    }
    0
}

/// Blank the integration echo at the end of each logical line. Rows are only
/// shortened, never removed, so row indexes and the cursor stay valid.
fn hide_integration_echoes(rows: &mut [(String, bool)]) {
    let mut start = 0;
    while start < rows.len() {
        let mut end = start;
        while end + 1 < rows.len() && rows[end].1 {
            end += 1;
        }
        let joined: String = rows[start..=end].iter().map(|(text, _)| text.as_str()).collect();
        let mut remove = integration_echo_len(&joined);
        for (text, _) in rows[start..=end].iter_mut().rev() {
            if remove == 0 {
                break;
            }
            let count = text.chars().count();
            let keep = count.saturating_sub(remove);
            remove -= count - keep;
            let cut = text.char_indices().nth(keep).map_or(text.len(), |(at, _)| at);
            text.truncate(cut);
        }
        if integration_echo_len(&joined) > 0 {
            // The prompt the echo followed keeps no dangling separator space.
            for (text, _) in rows[start..=end].iter_mut().rev() {
                let trimmed = text.trim_end_matches(' ').len();
                let was_empty = trimmed == 0;
                text.truncate(trimmed);
                if !was_empty {
                    break;
                }
            }
        }
        start = end + 1;
    }
}

fn blank(cell: &Cell) -> bool {
    cell.c == ' '
        && cell.extra.is_none()
        && matches!(cell.bg, Color::Named(NamedColor::Background))
        && (cell.flags - Flags::WRAPLINE).is_empty()
}

/// xterm's translateToString(true) trims cells that were never written. Written
/// and erased blanks look alike here, so the cursor's own row keeps everything
/// up to the cursor: a prompt's trailing space survives, as it does in xterm.
fn row_text(row: &alacritty_terminal::grid::Row<Cell>, columns: usize, keep_to: usize) -> String {
    let mut end = 0usize;
    for col in (0..columns).rev() {
        if !blank(&row[Column(col)]) {
            end = col + 1;
            break;
        }
    }
    end = end.max(keep_to.min(columns));
    let mut text = String::with_capacity(end);
    for col in 0..end {
        let cell = &row[Column(col)];
        if cell.flags.intersects(Flags::WIDE_CHAR_SPACER | Flags::LEADING_WIDE_CHAR_SPACER) {
            continue;
        }
        text.push(cell.c);
        if let Some(extra) = cell.zerowidth() {
            text.extend(extra.iter().take(MAX_COMBINING_PER_CELL));
        }
    }
    text
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn prompt_keeps_trailing_space_and_scrollback_orders_oldest_first() {
        let mut screen = Screen::new(20, 3, 1000);
        screen.write(b"one\r\ntwo\r\nthree\r\nfour\r\ntb-test> ", 5);
        let snap = screen.snapshot();
        assert_eq!(snap.visible[2], "tb-test> ");
        assert_eq!(snap.scrollback[0], "one");
        assert_eq!(snap.scrollback[1], "two");
        assert_eq!(snap.version, 5);
    }

    #[test]
    fn integration_echoes_are_hidden_and_other_text_is_kept() {
        let mut screen = Screen::new(60, 6, 100);
        screen.write(b"me@host proj %  . \"$TERMBRIDGE_INTEGRATION\"\r\nme@host proj % ", 1);
        let snap = screen.snapshot();
        assert_eq!(snap.visible[0], "me@host proj %");
        assert_eq!(snap.visible[1], "me@host proj % ");

        let mut screen = Screen::new(40, 6, 100);
        screen.write(b"p %  . \"$__tb_root\"/'3f2a-77.run.sh'\r\n\x1b[2m$ make test\x1b[0m\r\nok\r\np % ", 1);
        let snap = screen.snapshot();
        assert_eq!(snap.visible[..3], ["p %", "$ make test", "ok"]);

        // A run id with characters a run id cannot have is somebody's text.
        let mut screen = Screen::new(60, 4, 100);
        screen.write(b"echo  . \"$__tb_root\"/'../x.run.sh'\r\n", 1);
        assert_eq!(screen.snapshot().visible[0], "echo  . \"$__tb_root\"/'../x.run.sh'");
    }

    #[test]
    fn a_wrapped_integration_echo_is_hidden_across_rows() {
        // 20 columns: the prompt and the echo wrap onto a second row.
        let mut screen = Screen::new(20, 6, 100);
        screen.write(b"long-prompt-here %  . \"$TERMBRIDGE_INTEGRATION\"\r\nnext", 1);
        let snap = screen.snapshot();
        assert_eq!(snap.visible[0], "long-prompt-here %");
        assert!(snap.visible[1].is_empty() && snap.visible[2].is_empty(), "{:?}", snap.visible);
        assert_eq!(snap.visible[3], "next");
    }

    #[test]
    fn the_alternate_screen_is_shown_as_drawn() {
        let mut screen = Screen::new(40, 4, 100);
        screen.write(b"\x1b[?1049hp %  . \"$TERMBRIDGE_INTEGRATION\"", 1);
        assert_eq!(screen.snapshot().visible[0], "p %  . \"$TERMBRIDGE_INTEGRATION\"");
    }

    #[test]
    fn wide_chars_render_once() {
        let mut screen = Screen::new(20, 2, 1000);
        screen.write("中文ok\r\n".as_bytes(), 1);
        assert_eq!(screen.snapshot().visible[0], "中文ok");
    }

    #[test]
    fn trailing_blank_rows_below_the_cursor_are_omitted() {
        let mut screen = Screen::new(20, 10, 100);
        screen.write(b"hi\r\n", 1);
        let snap = screen.snapshot();
        assert!(snap.visible.len() < 10, "{:?}", snap.visible);
        assert_eq!(snap.visible[0], "hi");
        assert!(snap.visible.len() > snap.cursor.y, "the cursor row stays addressable");
    }

    #[test]
    fn history_is_capped_but_still_covers_a_snapshot_after_widening() {
        let mut screen = Screen::new(100, 24, 20_000);
        let mut text = String::new();
        for i in 0..6000 {
            // 150 columns: every line wraps once at 100 and fits in one row at 200.
            let head = format!("L{i:05}-");
            text.push_str(&head);
            text.push_str(&"x".repeat(150 - head.len()));
            text.push_str("\r\n");
        }
        screen.write(text.as_bytes(), 1);
        assert_eq!(screen.term.grid().history_size(), MAX_HISTORY_ROWS);
        screen.resize(200, 24);
        let snap = screen.snapshot();
        assert_eq!(snap.scrollback.len(), SNAPSHOT_SCROLLBACK_LINES);
        assert!(snap.scrollback[0].starts_with('L'), "top line is a fragment: {:?}", snap.scrollback[0]);
    }

    #[test]
    fn a_cell_keeps_a_bounded_number_of_combining_marks() {
        let mut screen = Screen::new(20, 2, 100);
        let mut text = String::from("e");
        text.push_str(&"\u{301}".repeat(100_000));
        text.push_str("x\r\n");
        screen.write(text.as_bytes(), 1);
        let row = &screen.snapshot().visible[0];
        assert_eq!(row.chars().count(), 2 + MAX_COMBINING_PER_CELL, "{}", row.len());
        assert!(row.ends_with('x'));
    }

    fn json_size(snapshot: &Snapshot) -> usize {
        serde_json::to_vec(snapshot).unwrap().len()
    }

    #[test]
    fn json_lengths_match_serde() {
        let text = "a\"b\\c\n\u{1}\u{1f}é中\u{7f}\u{2028}";
        assert_eq!(json_len(text), serde_json::to_string(text).unwrap().len() + 1);
        let mut cut = text.to_string();
        truncate_json(&mut cut, 8);
        assert_eq!(cut, "a\"b", "a cut never splits an escape or a character");
    }

    /// A snapshot never exceeds its budget: scrollback goes first, oldest
    /// first, then the visible rows are shortened; none is removed.
    #[test]
    fn a_snapshot_is_cut_to_its_byte_budget() {
        let row = |fill: &str, n: usize| fill.repeat(n);
        let base = Snapshot {
            cols: 4000,
            rows: 50,
            cursor: Cursor { x: 0, y: 49 },
            alt_screen: false,
            visible: (0..50).map(|_| row("\"", 4000)).collect(),
            scrollback: (0..500).map(|i| format!("{i:04}{}", row("é", 3996))).collect(),
            version: 1,
            dropped_bytes: 0,
        };
        let full = json_size(&base);
        let budget = full / 2;
        let mut fitted = base.clone();
        fit_snapshot(&mut fitted, budget);
        assert!(json_size(&fitted) <= budget, "{} > {budget}", json_size(&fitted));
        assert_eq!(fitted.visible, base.visible, "only scrollback had to go");
        assert!(!fitted.scrollback.is_empty() && fitted.scrollback.len() < 500);
        assert_eq!(fitted.scrollback.last(), base.scrollback.last(), "the newest scrollback stays");

        let mut tiny = base.clone();
        fit_snapshot(&mut tiny, 20_000);
        assert!(json_size(&tiny) <= 20_000, "{}", json_size(&tiny));
        assert!(tiny.scrollback.is_empty());
        assert_eq!(tiny.visible.len(), 50, "the cursor row stays addressable");
        assert!(tiny.visible.iter().all(|r| !r.is_empty() && r.chars().all(|c| c == '"')));

        let mut fits = base.clone();
        fit_snapshot(&mut fits, full + 1024);
        assert_eq!(fits.scrollback.len(), 500, "a snapshot within budget is untouched");
    }

    #[test]
    fn queries_in_the_output_are_answered() {
        let mut screen = Screen::new(20, 5, 100);
        screen.write(b"ab\r\ncd\x1b[6n", 1);
        assert_eq!(screen.take_replies(), b"\x1b[2;3R", "cursor position, 1-based");
        assert!(screen.take_replies().is_empty(), "each reply is taken once");
        screen.write(b"\x1b[c\x1b[5n", 2);
        let replies = String::from_utf8(screen.take_replies()).unwrap();
        assert!(replies.starts_with("\x1b[?") && replies.ends_with("\x1b[0n"), "{replies:?}");
        screen.write(b"\x1b]52;c;?\x07", 3);
        assert!(screen.take_replies().is_empty(), "the clipboard is never read back");
        screen.write("\x1b[6n".repeat(100_000).as_bytes(), 4);
        assert!(screen.take_replies().len() <= MAX_REPLY_BYTES);
    }

    #[test]
    fn alt_screen_is_reported() {
        let mut screen = Screen::new(20, 2, 1000);
        screen.write(b"\x1b[?1049hfull", 1);
        let snap = screen.snapshot();
        assert!(snap.alt_screen);
        assert!(snap.scrollback.is_empty());
    }
}
