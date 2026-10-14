//! Headless screen model. Replaces @xterm/headless with alacritty_terminal.
//!
//! The TypeScript model parsed asynchronously and had to queue, cap and drop
//! pending chunks. Parsing here is synchronous and fast enough to run on every
//! durable batch, so the snapshot version always equals the durable seq and no
//! bytes are ever dropped.

use std::time::Duration;

use alacritty_terminal::grid::Dimensions;
use alacritty_terminal::index::{Column, Line};
use alacritty_terminal::term::cell::{Cell, Flags};
use alacritty_terminal::term::{Config, Term, TermMode};
use alacritty_terminal::event::VoidListener;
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
    term: Term<VoidListener>,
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

impl Screen {
    pub fn new(cols: usize, rows: usize, scrollback_lines: usize) -> Self {
        let config = Config { scrolling_history: scrollback_lines.clamp(SNAPSHOT_SCROLLBACK_LINES, MAX_HISTORY_ROWS), ..Config::default() };
        let term = Term::new(config, &Size { cols, rows }, VoidListener);
        Self { term, parser: Processor::new(), cols, rows, version: 0, cached: None }
    }

    pub fn write(&mut self, bytes: &[u8], version: u64) {
        self.parser.advance(&mut self.term, bytes);
        self.version = version;
        self.cached = None;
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
        let mut visible = Vec::with_capacity(self.rows);
        for i in 0..grid.screen_lines() {
            let keep_to = if cursor.line.0 == i as i32 { cursor.column.0 } else { 0 };
            visible.push(row_text(&grid[Line(i as i32)], columns, keep_to));
        }
        let cursor_y = cursor.line.0.max(0) as usize;
        trim_trailing_blank_rows(&mut visible, cursor_y);
        let history = grid.history_size().min(SNAPSHOT_SCROLLBACK_LINES);
        let mut scrollback = Vec::with_capacity(history);
        for i in (1..=history).rev() {
            scrollback.push(row_text(&grid[Line(-(i as i32))], columns, 0));
        }
        let value = Snapshot {
            cols: self.cols,
            rows: self.rows,
            cursor: Cursor { x: cursor.column.0, y: cursor.line.0.max(0) as usize },
            alt_screen: self.term.mode().contains(TermMode::ALT_SCREEN),
            visible,
            scrollback,
            version: self.version,
            dropped_bytes: 0,
        };
        self.cached = Some((self.version, self.cols, self.rows, value.clone()));
        value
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
            text.extend(extra.iter());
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
    fn alt_screen_is_reported() {
        let mut screen = Screen::new(20, 2, 1000);
        screen.write(b"\x1b[?1049hfull", 1);
        let snap = screen.snapshot();
        assert!(snap.alt_screen);
        assert!(snap.scrollback.is_empty());
    }
}
