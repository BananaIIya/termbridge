/**
 * Streaming control-sequence removal, as native/common/src/ansi.rs does it
 * for search: escape sequences go (ending where vte, the screen's parser,
 * ends them), and a `$ command` line the shell integration echoes between
 * its nonce-bearing OSC markers is left out. Only the search oracle uses
 * this; it does not model cursor state encoding.
 */
const TB_PREFIX = "133;TermBridge;";
const ECHO_TAIL = ";echo-end";
const NONCE_LEN = 36;
const START_LEN = TB_PREFIX.length + NONCE_LEN + ";echo".length;
const OSC_133_LEN = "133;".length;
const OTHER_133 = -2;
const NO_MATCH = -1;

export class AnsiStripper {
  private state = 0;
  private suppress = false;
  private matched = 0;
  /** Without the journal's nonce no echo marker is honoured. */
  private readonly nonce: string | null;

  constructor(nonce?: string | null) {
    this.nonce = nonce && nonce.length === NONCE_LEN ? nonce : null;
  }

  private beginOsc(): void {
    this.state = 4;
    this.matched = 0;
  }

  private expected(at: number): string | undefined {
    if (at < TB_PREFIX.length) return TB_PREFIX[at];
    if (this.nonce === null) return undefined;
    const rest = at - TB_PREFIX.length;
    return rest < NONCE_LEN ? this.nonce[rest] : ECHO_TAIL[rest - NONCE_LEN];
  }

  private oscChar(ch: string): void {
    if (this.matched < 0) return;
    if (this.expected(this.matched) === ch) this.matched += 1;
    else this.matched = this.matched >= OSC_133_LEN ? OTHER_133 : NO_MATCH;
  }

  private endOsc(): void {
    if (this.matched === START_LEN) this.suppress = true;
    else if (this.matched === OTHER_133 || this.matched >= OSC_133_LEN) this.suppress = false;
    this.state = 0;
    this.matched = 0;
  }

  private executed(ch: string): string {
    return !this.suppress && (ch === "\n" || ch === "\r" || ch === "\t") ? ch : "";
  }

  push(text: string): string {
    let plain = "";
    for (const ch of text) {
      if (ch === "\u0018" || ch === "\u001a") {
        if (this.state === 4) this.endOsc();
        this.state = 0;
        this.matched = 0;
        continue;
      }
      const code = ch.codePointAt(0)!;
      switch (this.state) {
        case 0:
          if (ch === "\u001b") this.state = 1;
          else if (ch === "\u009b") this.state = 3;
          else if (ch === "\u009d") this.beginOsc();
          else if (ch === "\u0090" || ch === "\u0098" || ch === "\u009e" || ch === "\u009f") this.state = 6;
          else if (this.suppress) { /* echoed command line */ }
          else if (ch === "\n" || ch === "\r" || ch === "\t") plain += ch;
          else if (!(code < 0x20 || (code >= 0x7f && code <= 0x9f))) plain += ch;
          break;
        case 1:
          if (ch === "[") this.state = 3;
          else if (ch === "]") this.beginOsc();
          else if (ch === "P" || ch === "X" || ch === "^" || ch === "_") this.state = 6;
          else if (ch === "\u001b") this.state = 1;
          else if (ch >= " " && ch <= "/") this.state = 2;
          else if (code < 0x20) plain += this.executed(ch);
          else this.state = 0;
          break;
        case 2:
        case 3:
          if (ch === "\u001b") this.state = 1;
          else if ((ch >= "@" && ch <= "~") || (this.state === 2 && ch >= "0" && ch <= "?")) this.state = 0;
          else if (code < 0x20) plain += this.executed(ch);
          break;
        case 4:
          if (ch === "\u009c" || ch === "\u0007") this.endOsc();
          else if (ch === "\u001b") { this.endOsc(); this.state = 1; }
          else if (code >= 0x20) this.oscChar(ch);
          break;
        case 6:
          if (ch === "\u009c") this.state = 0;
          else if (ch === "\u001b") this.state = 1;
          break;
      }
    }
    return plain;
  }
}
