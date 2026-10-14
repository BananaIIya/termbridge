//! Streaming removal of terminal control sequences. Only parser state travels
//! in cursors; OSC/DCS payloads are discarded without buffering them.
//!
//! The shell integration prints each tracked command as a dim `$ command` line
//! for people watching the screen. That line sits between two OSC markers, and
//! plain text leaves it out, so search, wait and log readiness only match
//! what the command printed, not its own text.

use unicode_width::UnicodeWidthChar;

/// Parser state carried in a cursor. See the bit layout below.
pub type ParserState = u16;

/// OSC payload that starts the echoed command line.
pub const ECHO_START: &str = "133;TermBridge;echo";
/// OSC payload that ends it. ECHO_START is a prefix of this one.
pub const ECHO_END: &str = "133;TermBridge;echo-end";
/// Every TermBridge OSC starts with this. Any of them, other than
/// ECHO_START, ends a suppressed echo, so a stray start marker in program
/// output hides text only until the next command boundary.
const FENCE_PREFIX_LEN: usize = "133;TermBridge;".len();

// Bits 0-2: control-sequence state. Bit 3: inside an echoed command line.
// Bit 4: the current OSC payload started with FENCE_PREFIX. Bits 5-9: how many
// payload characters matched ECHO_END, or NO_MATCH.
const BASE_MASK: ParserState = 0x7;
const SUPPRESS: ParserState = 0x8;
const PREFIX: ParserState = 0x10;
const MATCH_SHIFT: u32 = 5;
const NO_MATCH: ParserState = 31;
pub const MAX_STATE: ParserState = BASE_MASK | SUPPRESS | PREFIX | (NO_MATCH << MATCH_SHIFT);

#[derive(Clone, Copy, Default)]
pub struct AnsiStripper {
    state: u8,
    suppress: bool,
    prefix: bool,
    matched: u8,
    /// Keep backspace so plain folding can overwrite the previous cell.
    /// Cursor state does not include this flag.
    keep_backspace: bool,
}

impl AnsiStripper {
    pub fn from_state(state: ParserState) -> Option<Self> {
        if state > MAX_STATE {
            return None;
        }
        let matched = (state >> MATCH_SHIFT) as u8;
        if matched as usize > ECHO_END.len() && matched as ParserState != NO_MATCH {
            return None;
        }
        Some(Self {
            state: (state & BASE_MASK) as u8,
            suppress: state & SUPPRESS != 0,
            prefix: state & PREFIX != 0,
            matched,
            keep_backspace: false,
        })
    }

    pub fn keep_backspace(&mut self) {
        self.keep_backspace = true;
    }

    pub fn state(&self) -> ParserState {
        let mut state = self.state as ParserState;
        if self.suppress {
            state |= SUPPRESS;
        }
        if matches!(self.state, 4 | 5) {
            if self.prefix {
                state |= PREFIX;
            }
            state |= (self.matched as ParserState) << MATCH_SHIFT;
        }
        state
    }

    fn begin_osc(&mut self) {
        self.state = 4;
        self.prefix = false;
        self.matched = 0;
    }

    fn osc_char(&mut self, ch: char) {
        let at = self.matched as usize;
        if self.matched as ParserState != NO_MATCH && at < ECHO_END.len() && ECHO_END.as_bytes()[at] as char == ch {
            self.matched += 1;
            if self.matched as usize == FENCE_PREFIX_LEN {
                self.prefix = true;
            }
        } else {
            self.matched = NO_MATCH as u8;
        }
    }

    fn end_osc(&mut self) {
        if self.matched as usize == ECHO_START.len() {
            self.suppress = true;
        } else if self.prefix {
            self.suppress = false;
        }
        self.state = 0;
        self.prefix = false;
        self.matched = 0;
    }

    pub fn push(&mut self, text: &str) -> String {
        let mut plain = String::with_capacity(text.len());
        for ch in text.chars() {
            if matches!(ch, '\u{18}' | '\u{1a}') {
                // CAN/SUB cancel any active control sequence.
                self.state = 0;
                self.prefix = false;
                self.matched = 0;
                continue;
            }
            match self.state {
                0 => match ch {
                    '\x1b' => self.state = 1,
                    '\u{9b}' => self.state = 3,
                    '\u{9d}' => self.begin_osc(),
                    '\u{90}' | '\u{98}' | '\u{9e}' | '\u{9f}' => self.state = 6,
                    _ if self.suppress => {}
                    '\n' | '\r' | '\t' => plain.push(ch),
                    '\u{8}' if self.keep_backspace => plain.push(ch),
                    ch if !ch.is_control() => plain.push(ch),
                    _ => {}
                },
                1 => match ch {
                    '[' => self.state = 3,
                    ']' => self.begin_osc(),
                    'P' | 'X' | '^' | '_' => self.state = 6,
                    '\x1b' => self.state = 1,
                    ' '..='/' => self.state = 2,
                    _ => self.state = 0,
                },
                2 | 3 => {
                    if ch == '\x1b' {
                        self.state = 1;
                    } else if ('@'..='~').contains(&ch) || (self.state == 2 && ('0'..='?').contains(&ch)) {
                        self.state = 0;
                    }
                }
                4 => {
                    if ch == '\u{9c}' || ch == '\x07' {
                        self.end_osc();
                    } else if ch == '\x1b' {
                        self.state = 5;
                    } else {
                        self.osc_char(ch);
                    }
                }
                5 => {
                    if ch == '\\' || ch == '\u{9c}' || ch == '\x07' {
                        self.end_osc();
                    } else if ch != '\x1b' {
                        self.state = 4;
                        self.matched = NO_MATCH as u8;
                    }
                }
                6 => {
                    if ch == '\u{9c}' {
                        self.state = 0;
                    } else if ch == '\x1b' {
                        self.state = 7;
                    }
                }
                7 => {
                    if ch == '\\' || ch == '\u{9c}' {
                        self.state = 0;
                    } else if ch != '\x1b' {
                        self.state = 6;
                    }
                }
                _ => unreachable!(),
            }
        }
        plain
    }
}

/// Plain text for humans and models. ANSI is gone, then `\r` redraws replace
/// the current row the way the screen did. `cols` is the terminal width, so a
/// carriage return after an automatic wrap returns to the start of the
/// wrapped row, not of the whole line. Without it no wrap is modelled.
pub fn to_plain(input: &str, cols: Option<usize>) -> String {
    let mut parser = AnsiStripper::default();
    parser.keep_backspace();
    fold_editing(&parser.push(input), cols)
}

/// Replays `\r` and backspace over one logical line at a time. A carriage
/// return followed by more text drops the leftover tail, which is what
/// erase-to-end did before that sequence was stripped. `\r\n` keeps the line.
/// Rows are joined back into logical lines, so a long line is never split.
/// Trailing spaces are trimmed from finished lines.
pub fn fold_editing(input: &str, cols: Option<usize>) -> String {
    fold_editing_after("", input, cols)
}

/// `fold_editing` for a page that starts in the middle of a line. `prefix` is
/// the plain text of that line before the page (see `line_prefix`); it sets
/// the starting column but is not repeated, unless the page redraws over it.
pub fn fold_editing_after(prefix: &str, input: &str, cols: Option<usize>) -> String {
    let width = cols.filter(|cols| *cols >= 2).unwrap_or(usize::MAX);
    let mut out = String::with_capacity(input.len());
    let mut line = Line::default();
    for ch in prefix.chars() {
        line.apply(ch, width);
    }
    line.emit_from = line.cells.len().min(line.col);
    for ch in input.chars() {
        match ch {
            '\n' => {
                line.commit(&mut out, true);
                out.push('\n');
                line = Line::default();
            }
            ch => line.apply(ch, width),
        }
    }
    line.commit(&mut out, false);
    out
}

/// The plain text of the line `raw` ends in: everything after its last
/// newline, with control sequences removed. `raw` is the output just before
/// a page; a page that starts at a line boundary gets "".
pub fn line_prefix(raw: &str) -> String {
    let mut parser = AnsiStripper::default();
    parser.keep_backspace();
    let plain = parser.push(raw);
    match plain.rfind('\n') {
        Some(at) => plain[at + 1..].to_string(),
        None => plain,
    }
}

/// A tail cut from the middle of the output starts mid-line, at an unknown
/// column. Drop that partial first line before folding.
pub fn from_first_full_line(text: &str) -> &str {
    text.find('\n').map_or(text, |at| &text[at + 1..])
}

/// One logical line as terminal cells. An empty cell continues the wide
/// character before it.
#[derive(Default)]
struct Line {
    cells: Vec<String>,
    col: usize,
    /// The cursor is past the last column of a full row and wraps on the
    /// next printable character.
    pending_wrap: bool,
    rewrote: bool,
    wrote_after_cr: usize,
    /// First cell to output. Cells before it came from an earlier page, so
    /// only a redraw that reaches back over them emits them again.
    emit_from: usize,
}

impl Line {
    fn row_start(&self, width: usize) -> usize {
        if width == usize::MAX {
            0
        } else if self.pending_wrap {
            self.col - width
        } else {
            self.col - self.col % width
        }
    }

    fn apply(&mut self, ch: char, width: usize) {
        match ch {
            '\r' => self.carriage_return(width),
            '\u{8}' => self.backspace(width),
            ch => self.write(ch, width),
        }
    }

    fn carriage_return(&mut self, width: usize) {
        self.col = self.row_start(width);
        self.pending_wrap = false;
        self.rewrote = true;
        self.wrote_after_cr = 0;
    }

    fn backspace(&mut self, width: usize) {
        let start = self.row_start(width);
        let step = if self.pending_wrap { 2 } else { 1 };
        self.col = self.col.saturating_sub(step).max(start);
        self.pending_wrap = false;
    }

    fn write(&mut self, ch: char, width: usize) {
        let Some(char_width) = ch.width() else { return };
        if char_width == 0 {
            let mut at = self.col;
            while at > 0 {
                at -= 1;
                if !self.cells.get(at).is_none_or(String::is_empty) {
                    self.cells[at].push(ch);
                    break;
                }
            }
            return;
        }
        self.pending_wrap = false;
        if char_width == 2 && width != usize::MAX && self.col % width == width - 1 {
            // A wide character never splits: the terminal wraps first.
            self.put(self.col, " ".to_string());
            self.col += 1;
        }
        self.emit_from = self.emit_from.min(self.col);
        self.put(self.col, ch.to_string());
        if char_width == 2 {
            self.put(self.col + 1, String::new());
        }
        self.col += char_width;
        if width != usize::MAX && self.col.is_multiple_of(width) {
            self.pending_wrap = true;
        }
        if self.rewrote {
            self.wrote_after_cr = self.col;
        }
    }

    fn put(&mut self, at: usize, cell: String) {
        if self.cells.len() <= at {
            self.cells.resize(at + 1, " ".to_string());
        }
        // Overwriting half of a wide character blanks the other half.
        if self.cells[at].is_empty() && at > 0 && !cell.is_empty() {
            self.cells[at - 1] = " ".to_string();
        }
        if self.cells.get(at + 1).is_some_and(String::is_empty) && !self.cells[at].is_empty() {
            self.cells[at + 1] = " ".to_string();
        }
        self.cells[at] = cell;
    }

    fn commit(&mut self, out: &mut String, finished: bool) {
        if self.rewrote && self.wrote_after_cr > 0 {
            self.cells.truncate(self.wrote_after_cr);
        }
        let start = out.len();
        for cell in self.cells.iter().skip(self.emit_from) {
            out.push_str(cell);
        }
        if finished {
            let trimmed = out[start..].trim_end_matches(' ').len();
            out.truncate(start + trimmed);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn controls_are_removed_at_every_split_boundary() {
        for control in ["\x1b[31m", "\x1b]0;title\x07", "\x1b]2;title\x1b\\", "\x1b]8;;https://example.test\x1b\\", "\x1bPpayload\x1b\\", "\x1b_hidden\x1b\\", "\x1b(B"] {
            let raw = format!("before{control}after");
            for split in 0..=raw.len() {
                let mut parser = AnsiStripper::default();
                let first = parser.push(&raw[..split]);
                let mut resumed = AnsiStripper::from_state(parser.state()).unwrap();
                assert_eq!(first + &resumed.push(&raw[split..]), "beforeafter", "{control:?} at {split}");
            }
            let mut parser = AnsiStripper::default();
            let text: String = raw.as_bytes().iter().map(|b| parser.push(std::str::from_utf8(std::slice::from_ref(b)).unwrap())).collect();
            assert_eq!(text, "beforeafter");
        }
        assert_eq!(AnsiStripper::default().push("你好\x07\n\u{9d}hidden\u{9c}世界"), "你好\n世界");
    }

    #[test]
    fn echoed_command_lines_are_left_out_at_every_split_boundary() {
        let raw = "out1\n\x1b]133;TermBridge;echo\x07\x1b[2m$ echo SECRET\x1b[0m\n\x1b]133;TermBridge;echo-end\x07out2\n";
        for split in 0..=raw.len() {
            let mut parser = AnsiStripper::default();
            let first = parser.push(&raw[..split]);
            assert!(parser.state() <= MAX_STATE);
            let mut resumed = AnsiStripper::from_state(parser.state()).unwrap();
            assert_eq!(first + &resumed.push(&raw[split..]), "out1\nout2\n", "split {split}");
        }
    }

    #[test]
    fn any_other_termbridge_fence_ends_a_stray_echo_marker() {
        let mut parser = AnsiStripper::default();
        assert_eq!(parser.push("a\x1b]133;TermBridge;echo\x07hidden\x1b]133;TermBridge;nonce;run\x07b"), "ab");
        let mut parser = AnsiStripper::default();
        assert_eq!(parser.push("a\x1b]133;TermBridge;echo\x07hidden\x1b]0;title\x07still"), "a", "an unrelated OSC does not end it");
        let mut parser = AnsiStripper::default();
        assert_eq!(parser.push("a\x1b]133;TermBridge;echoes\x07b\x1b]133;TermBridge;ech\x07c"), "abc", "only the exact payload starts it");
        assert!(AnsiStripper::from_state(MAX_STATE + 1).is_none());
        assert!(AnsiStripper::from_state(4 | (24 << MATCH_SHIFT)).is_none());
    }

    #[test]
    fn carriage_return_redraws_collapse_and_crlf_does_not() {
        assert_eq!(to_plain("hello\r\nworld\n", None), "hello\nworld\n");
        assert_eq!(to_plain("hello\rhi\n", None), "hi\n");
        assert_eq!(to_plain(&format!("%{}\rprompt$ ", " ".repeat(20)), None), "prompt$ ");
        assert_eq!(to_plain(" \u{8}. '/tmp/run.sh'\r\n", None), ". '/tmp/run.sh'\n");
        assert_eq!(to_plain("a\x1b[31mb\x1b[0m\rc\n", None), "c\n");
        assert_eq!(to_plain("done   \nprompt % ", None), "done\nprompt % ", "finished lines lose trailing spaces, the prompt keeps them");
    }

    #[test]
    fn a_carriage_return_after_an_automatic_wrap_stays_on_the_wrapped_row() {
        // zsh at a 10-column terminal: PROMPT_SP, then a 13-character command
        // line. At the margin zsh writes " \r" to force the wrap, then redraws
        // the second row from its start.
        let raw = format!("%{}\r \r\r% echo abc \rd\rdef\r\ndef\n% ", " ".repeat(9));
        assert_eq!(to_plain(&raw, Some(10)), "% echo abcdef\ndef\n% ");
        assert_eq!(to_plain(&raw, None), "defcho abc\ndef\n% ", "without the width the second row overwrites the first");
        let long = format!("% echo START-{}-END", "a".repeat(150));
        assert_eq!(to_plain(&format!("{long}\r\n"), Some(120)), format!("{long}\n"));
        // A progress bar that fills the row and redraws from its start.
        assert_eq!(to_plain(&format!("{}\r{}\n", "#".repeat(10), "done"), Some(10)), "done\n");
    }

    #[test]
    fn a_page_that_starts_mid_line_keeps_the_column_of_the_text_before_it() {
        // The prompt went out on an earlier page; this one holds the typed
        // command, which wraps at column 10 and is redrawn with " \r".
        let prefix = line_prefix("old\r\n\x1b[1mp% \x1b[0m");
        assert_eq!(prefix, "p% ");
        let page = "echo ab \rc\rcd\r\ncd\n";
        assert_eq!(fold_editing_after(&prefix, page, Some(10)), "echo abcd\ncd\n");
        assert_eq!(fold_editing(page, Some(10)), "cdho ab\ncd\n", "without the prefix the wrap lands in the wrong place");
        assert_eq!(fold_editing_after("Progress 10%", "\rProgress 20%\n", Some(80)), "Progress 20%\n", "a redraw over the prefix is emitted again");
        assert_eq!(fold_editing_after("abc", "\n", Some(80)), "\n", "nothing written, nothing repeated");
        assert_eq!(from_first_full_line("tial line\nfull\n"), "full\n");
    }

    #[test]
    fn wide_characters_take_two_columns_and_never_split() {
        assert_eq!(to_plain("你好ab\rX\n", None), "X\n");
        assert_eq!(to_plain("你好\r世\n", Some(80)), "世\n");
        // Five columns: "abcd" leaves one column, so 你 wraps first.
        assert_eq!(to_plain("abcd你\rZ\n", Some(5)), "abcd Z\n");
        assert_eq!(to_plain("e\u{301}x\n", None), "e\u{301}x\n", "combining marks stay on their base");
    }
}
