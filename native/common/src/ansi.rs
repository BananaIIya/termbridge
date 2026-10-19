//! Streaming removal of terminal control sequences. Only parser state travels
//! in cursors; OSC/DCS payloads are discarded without buffering them.
//!
//! Sequence boundaries follow vte, the parser behind the screen model, so
//! plain text shows what the screen shows: an ESC inside an OSC or DCS string
//! ends that string and starts a new escape sequence, and CAN/SUB cancel. An
//! OSC string has no length limit in vte either; it lasts until BEL, ST, ESC,
//! CAN or SUB, and nothing here buffers it.
//!
//! The shell integration prints each tracked command as a dim `$ command` line
//! for people watching the screen. That line sits between two OSC markers that
//! carry the terminal's nonce, and plain text leaves it out, so search, wait
//! and log readiness only match what the command printed, not its own text.
//! A marker without the right nonce is an ordinary OSC: program output that
//! happens to contain one can neither hide later output nor start an echo.

use unicode_width::UnicodeWidthChar;

/// Parser state carried in a cursor. See the bit layout below.
pub type ParserState = u16;

/// Length of the per-terminal nonce (a UUID) the echo markers carry.
pub const NONCE_LEN: usize = 36;
/// Every TermBridge OSC payload starts with this.
const TB_PREFIX: &str = "133;TermBridge;";
/// After the nonce: `;echo` starts the echoed command line and `;echo-end`
/// ends it. The start marker is a prefix of the end marker, so one count of
/// matched characters follows both.
const ECHO_TAIL: &str = ";echo-end";
/// Characters of `TB_PREFIX + nonce + ";echo"`.
const START_LEN: usize = TB_PREFIX.len() + NONCE_LEN + ";echo".len();
/// Characters of `TB_PREFIX + nonce + ";echo-end"`.
const END_LEN: usize = TB_PREFIX.len() + NONCE_LEN + ECHO_TAIL.len();
/// Any OSC 133 payload other than a valid echo start ends a suppressed echo:
/// the integration's prompt marker, its run fences, other shell integrations'
/// prompt marks, and stray or forged TermBridge markers.
const OSC_133_LEN: usize = "133;".len();

/// The OSC payload that starts an echoed command line.
pub fn echo_start_marker(nonce: &str) -> String {
    format!("{TB_PREFIX}{nonce};echo")
}

/// The OSC payload that ends an echoed command line.
pub fn echo_end_marker(nonce: &str) -> String {
    format!("{TB_PREFIX}{nonce}{ECHO_TAIL}")
}

// Bits 0-2: control-sequence state. Bit 3: inside an echoed command line.
// Bits 4-9, in an OSC only: how many payload characters matched the echo
// markers (0..=END_LEN), OTHER_133 once a payload that started with "133;"
// stopped matching, or NO_MATCH.
const BASE_MASK: ParserState = 0x7;
const SUPPRESS: ParserState = 0x8;
const MATCH_SHIFT: u32 = 4;
const OTHER_133: u8 = 61;
const NO_MATCH: u8 = 63;
pub const MAX_STATE: ParserState = BASE_MASK | SUPPRESS | ((NO_MATCH as ParserState) << MATCH_SHIFT);

const GROUND: u8 = 0;
const ESCAPE: u8 = 1;
const ESCAPE_INTERMEDIATE: u8 = 2;
const CSI: u8 = 3;
const OSC: u8 = 4;
/// Cursors written before ESC ended an OSC carried 5 (ESC seen inside an OSC)
/// and 7 (ESC seen inside a DCS). Under vte that ESC already ended the string.
const LEGACY_OSC_ESCAPE: u8 = 5;
const STRING: u8 = 6;
const LEGACY_STRING_ESCAPE: u8 = 7;

#[derive(Clone, Copy, Default)]
pub struct AnsiStripper {
    state: u8,
    suppress: bool,
    matched: u8,
    /// Keep backspace so plain folding can overwrite the previous cell.
    /// Cursor state does not include this flag.
    keep_backspace: bool,
    /// The terminal's nonce. Without it no echo marker is honoured: echoed
    /// command lines show up in plain text, and nothing is ever hidden.
    nonce: Option<[u8; NONCE_LEN]>,
}

impl AnsiStripper {
    pub fn from_state(state: ParserState) -> Option<Self> {
        if state > MAX_STATE {
            return None;
        }
        let matched = (state >> MATCH_SHIFT) as u8;
        if matched as usize > END_LEN && matched != OTHER_133 && matched != NO_MATCH {
            return None;
        }
        let base = match (state & BASE_MASK) as u8 {
            LEGACY_OSC_ESCAPE | LEGACY_STRING_ESCAPE => ESCAPE,
            base => base,
        };
        Some(Self {
            state: base,
            suppress: state & SUPPRESS != 0,
            matched: if base == OSC { matched } else { 0 },
            keep_backspace: false,
            nonce: None,
        })
    }

    /// Honour echo markers that carry `nonce` (the terminal's integration
    /// nonce, see `store::read_echo_nonce`). Anything but a 36-character
    /// printable ASCII nonce is ignored, which leaves no marker honoured.
    pub fn with_echo_nonce(mut self, nonce: Option<&str>) -> Self {
        self.nonce = nonce.filter(|n| n.len() == NONCE_LEN && n.bytes().all(|b| b.is_ascii_graphic())).map(|n| {
            let mut bytes = [0u8; NONCE_LEN];
            bytes.copy_from_slice(n.as_bytes());
            bytes
        });
        self
    }

    pub fn keep_backspace(&mut self) {
        self.keep_backspace = true;
    }

    pub fn state(&self) -> ParserState {
        let mut state = self.state as ParserState;
        if self.suppress {
            state |= SUPPRESS;
        }
        if self.state == OSC {
            state |= (self.matched as ParserState) << MATCH_SHIFT;
        }
        state
    }

    fn begin_osc(&mut self) {
        self.state = OSC;
        self.matched = 0;
    }

    /// The payload character an echo marker has at `at`, if any.
    fn expected(&self, at: usize) -> Option<u8> {
        let prefix = TB_PREFIX.as_bytes();
        if at < prefix.len() {
            return Some(prefix[at]);
        }
        let nonce = self.nonce.as_ref()?;
        let at = at - prefix.len();
        if at < NONCE_LEN {
            return Some(nonce[at]);
        }
        ECHO_TAIL.as_bytes().get(at - NONCE_LEN).copied()
    }

    fn osc_char(&mut self, ch: char) {
        if self.matched >= OTHER_133 {
            return;
        }
        let at = self.matched as usize;
        if self.expected(at).is_some_and(|byte| byte as char == ch) {
            self.matched += 1;
        } else {
            self.matched = if at >= OSC_133_LEN { OTHER_133 } else { NO_MATCH };
        }
    }

    /// The OSC is complete (vte dispatches it here).
    fn end_osc(&mut self) {
        if self.matched as usize == START_LEN {
            self.suppress = true;
        } else if self.matched != NO_MATCH && self.matched as usize >= OSC_133_LEN {
            self.suppress = false;
        }
        self.state = GROUND;
        self.matched = 0;
    }

    /// A C0 control that vte executes in the middle of an escape or control
    /// sequence: the screen acts on it, so plain text keeps it.
    fn executed(&self, ch: char, plain: &mut String) {
        if self.suppress {
            return;
        }
        match ch {
            '\n' | '\r' | '\t' => plain.push(ch),
            '\u{8}' if self.keep_backspace => plain.push(ch),
            _ => {}
        }
    }

    pub fn push(&mut self, text: &str) -> String {
        let mut plain = String::with_capacity(text.len());
        for ch in text.chars() {
            if matches!(ch, '\u{18}' | '\u{1a}') {
                // CAN/SUB cancel any active control sequence. vte still
                // dispatches an OSC they cut short.
                if self.state == OSC {
                    self.end_osc();
                }
                self.state = GROUND;
                self.matched = 0;
                continue;
            }
            match self.state {
                GROUND => match ch {
                    '\x1b' => self.state = ESCAPE,
                    '\u{9b}' => self.state = CSI,
                    '\u{9d}' => self.begin_osc(),
                    '\u{90}' | '\u{98}' | '\u{9e}' | '\u{9f}' => self.state = STRING,
                    _ if self.suppress => {}
                    '\n' | '\r' | '\t' => plain.push(ch),
                    '\u{8}' if self.keep_backspace => plain.push(ch),
                    ch if !ch.is_control() => plain.push(ch),
                    _ => {}
                },
                ESCAPE => match ch {
                    '[' => self.state = CSI,
                    ']' => self.begin_osc(),
                    'P' | 'X' | '^' | '_' => self.state = STRING,
                    '\x1b' => {}
                    ' '..='/' => self.state = ESCAPE_INTERMEDIATE,
                    '\0'..='\x1f' => self.executed(ch, &mut plain),
                    _ => self.state = GROUND,
                },
                ESCAPE_INTERMEDIATE | CSI => {
                    if ch == '\x1b' {
                        self.state = ESCAPE;
                    } else if ('@'..='~').contains(&ch) || (self.state == ESCAPE_INTERMEDIATE && ('0'..='?').contains(&ch)) {
                        self.state = GROUND;
                    } else if ch < ' ' {
                        self.executed(ch, &mut plain);
                    }
                }
                OSC => match ch {
                    '\u{9c}' | '\x07' => self.end_osc(),
                    '\x1b' => {
                        // vte ends the OSC here; the ESC starts the next
                        // sequence (`ESC \` is then just the string terminator).
                        self.end_osc();
                        self.state = ESCAPE;
                    }
                    // vte leaves other C0 controls out of the payload.
                    '\0'..='\x1f' => {}
                    ch => self.osc_char(ch),
                },
                STRING => {
                    if ch == '\u{9c}' {
                        self.state = GROUND;
                    } else if ch == '\x1b' {
                        self.state = ESCAPE;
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
/// `echo_nonce` is the terminal's integration nonce (see `AnsiStripper::with_echo_nonce`).
pub fn to_plain(input: &str, cols: Option<usize>, echo_nonce: Option<&str>) -> String {
    let mut parser = AnsiStripper::default().with_echo_nonce(echo_nonce);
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
pub fn line_prefix(raw: &str, echo_nonce: Option<&str>) -> String {
    let mut parser = AnsiStripper::default().with_echo_nonce(echo_nonce);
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

    const NONCE: &str = "5f0c6c1e-9d7a-4b8e-8f55-2c1d0e9b7a31";

    fn echo(nonce: &str, command: &str) -> String {
        format!("\x1b]{}\x07\x1b[2m$ {command}\x1b[0m\n\x1b]{}\x07", echo_start_marker(nonce), echo_end_marker(nonce))
    }

    fn strip(nonce: Option<&str>, raw: &str) -> String {
        AnsiStripper::default().with_echo_nonce(nonce).push(raw)
    }

    #[test]
    fn echoed_command_lines_are_left_out_at_every_split_boundary() {
        let raw = format!("out1\n{}out2\n", echo(NONCE, "echo SECRET"));
        for split in 0..=raw.len() {
            let mut parser = AnsiStripper::default().with_echo_nonce(Some(NONCE));
            let first = parser.push(&raw[..split]);
            assert!(parser.state() <= MAX_STATE);
            let mut resumed = AnsiStripper::from_state(parser.state()).unwrap().with_echo_nonce(Some(NONCE));
            assert_eq!(first + &resumed.push(&raw[split..]), "out1\nout2\n", "split {split}");
        }
        assert_eq!(strip(None, &raw), "out1\n$ echo SECRET\nout2\n", "without the nonce nothing is hidden");
    }

    /// Program output can contain an echo marker: an old un-nonced one, one
    /// from another terminal, or a forged one. None of them hides anything.
    #[test]
    fn markers_without_this_terminals_nonce_hide_nothing() {
        let other = "0123abcd-9d7a-4b8e-8f55-2c1d0e9b7a31";
        for marker in ["133;TermBridge;echo".to_string(), echo_start_marker(other), format!("133;TermBridge;{};echo", &NONCE[..35]), format!("{};", echo_start_marker(NONCE))] {
            let raw = format!("a\x1b]{marker}\x07later output\nmore");
            assert_eq!(strip(Some(NONCE), &raw), "alater output\nmore", "{marker}");
            assert_eq!(strip(None, &raw), "alater output\nmore", "{marker}");
        }
        assert_eq!(strip(Some(NONCE), &echo(other, "x")), "$ x\n", "another terminal's echo line is ordinary text");
    }

    #[test]
    fn any_other_osc_133_ends_an_echo() {
        let start = format!("\x1b]{}\x07", echo_start_marker(NONCE));
        for end in ["\x1b]133;TermBridge;prompt\x07", "\x1b]133;A\x07", "\x1b]133;TermBridge;echo-end\x07", "\x1b]133;TermBridge;5f0c6c1e-9d7a-4b8e-8f55-2c1d0e9b7a31;run-1\x07"] {
            assert_eq!(strip(Some(NONCE), &format!("a{start}hidden{end}b")), "ab", "{end:?}");
        }
        assert_eq!(strip(Some(NONCE), &format!("a{start}hidden\x1b]0;title\x07still")), "a", "an unrelated OSC does not end it");
        assert_eq!(strip(Some(NONCE), &format!("a\x1b]{}es\x07b\x1b]133;TermBridge;ech\x07c", echo_start_marker(NONCE))), "abc", "only the exact payload starts it");
        assert!(AnsiStripper::from_state(MAX_STATE + 1).is_none());
        assert!(AnsiStripper::from_state(4 | (62 << MATCH_SHIFT)).is_none());
        assert_eq!(MAX_STATE, 1023, "packages/protocol MAX_PARSER_STATE");
    }

    /// vte ends an OSC at ESC and parses what follows as a new sequence; the
    /// screen shows "hello", so plain text must too.
    #[test]
    fn an_unterminated_osc_ends_at_the_next_escape_like_the_screen() {
        let raw = "\x1b]0;title\x1b[31mhello\x1b[0m\nworld";
        assert_eq!(strip(None, raw), "hello\nworld");
        for split in 0..=raw.len() {
            let mut parser = AnsiStripper::default();
            let first = parser.push(&raw[..split]);
            let mut resumed = AnsiStripper::from_state(parser.state()).unwrap();
            assert_eq!(first + &resumed.push(&raw[split..]), "hello\nworld", "split {split}");
        }
        assert_eq!(strip(None, "\x1bPq#0\x1b[1mbold"), "bold", "DCS too");
        assert_eq!(strip(None, "\x1b_apc\x1bXsos\x1b\\shown"), "shown", "APC and SOS too");
        assert_eq!(strip(None, "\x1b]2;t\x18shown"), "shown", "CAN ends it");
        // An echo start marker cut short by ESC is still dispatched, as vte does.
        let cut = format!("\x1b]{}\x1b\\hidden\x1b]133;TermBridge;prompt\x07shown", echo_start_marker(NONCE));
        assert_eq!(strip(Some(NONCE), &cut), "shown");
        // Cursors from before this change could stop on the old "ESC inside
        // OSC" (5) or "ESC inside DCS" (7) states: both resume as an escape.
        assert_eq!(AnsiStripper::from_state(5).unwrap().push("\\after"), "after");
        assert_eq!(AnsiStripper::from_state(7).unwrap().push("[1mafter"), "after");
    }

    /// vte executes C0 controls in the middle of a control sequence.
    #[test]
    fn controls_inside_a_sequence_still_reach_plain_text() {
        assert_eq!(strip(None, "a\x1b[3\n1mb"), "a\nb");
        assert_eq!(strip(None, "a\x1b\rb"), "a\r", "ESC \\r: the CR acts, b ends the escape");
        assert_eq!(strip(None, "\x1b]0;a\nb\x07c"), "c", "inside an OSC the control is dropped");
    }

    #[test]
    fn a_huge_unterminated_osc_needs_no_memory() {
        let mut parser = AnsiStripper::default();
        let chunk = "x".repeat(1 << 20);
        assert_eq!(parser.push("\x1b]0;"), "");
        for _ in 0..8 {
            assert_eq!(parser.push(&chunk), "");
        }
        assert_eq!(parser.state(), 4 | ((NO_MATCH as ParserState) << MATCH_SHIFT), "only the state survives");
        assert_eq!(parser.push("\x07visible"), "visible");
    }

    #[test]
    fn carriage_return_redraws_collapse_and_crlf_does_not() {
        assert_eq!(to_plain("hello\r\nworld\n", None, None), "hello\nworld\n");
        assert_eq!(to_plain("hello\rhi\n", None, None), "hi\n");
        assert_eq!(to_plain(&format!("%{}\rprompt$ ", " ".repeat(20)), None, None), "prompt$ ");
        assert_eq!(to_plain(" \u{8}. '/tmp/run.sh'\r\n", None, None), ". '/tmp/run.sh'\n");
        assert_eq!(to_plain("a\x1b[31mb\x1b[0m\rc\n", None, None), "c\n");
        assert_eq!(to_plain("done   \nprompt % ", None, None), "done\nprompt % ", "finished lines lose trailing spaces, the prompt keeps them");
    }

    #[test]
    fn a_carriage_return_after_an_automatic_wrap_stays_on_the_wrapped_row() {
        // zsh at a 10-column terminal: PROMPT_SP, then a 13-character command
        // line. At the margin zsh writes " \r" to force the wrap, then redraws
        // the second row from its start.
        let raw = format!("%{}\r \r\r% echo abc \rd\rdef\r\ndef\n% ", " ".repeat(9));
        assert_eq!(to_plain(&raw, Some(10), None), "% echo abcdef\ndef\n% ");
        assert_eq!(to_plain(&raw, None, None), "defcho abc\ndef\n% ", "without the width the second row overwrites the first");
        let long = format!("% echo START-{}-END", "a".repeat(150));
        assert_eq!(to_plain(&format!("{long}\r\n"), Some(120), None), format!("{long}\n"));
        // A progress bar that fills the row and redraws from its start.
        assert_eq!(to_plain(&format!("{}\r{}\n", "#".repeat(10), "done"), Some(10), None), "done\n");
    }

    #[test]
    fn a_page_that_starts_mid_line_keeps_the_column_of_the_text_before_it() {
        // The prompt went out on an earlier page; this one holds the typed
        // command, which wraps at column 10 and is redrawn with " \r".
        let prefix = line_prefix("old\r\n\x1b[1mp% \x1b[0m", None);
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
        assert_eq!(to_plain("你好ab\rX\n", None, None), "X\n");
        assert_eq!(to_plain("你好\r世\n", Some(80), None), "世\n");
        // Five columns: "abcd" leaves one column, so 你 wraps first.
        assert_eq!(to_plain("abcd你\rZ\n", Some(5), None), "abcd Z\n");
        assert_eq!(to_plain("e\u{301}x\n", None, None), "e\u{301}x\n", "combining marks stay on their base");
    }
}
