/**
 * Streaming control-sequence removal, as native/common/src/ansi.rs does it
 * for search: escape sequences go, and a `$ command` line the shell
 * integration echoes between its OSC markers is left out. Only the search
 * oracle uses this; it does not model cursor state encoding.
 */
const ECHO_END = "133;TermBridge;echo-end";
const ECHO_START_LEN = "133;TermBridge;echo".length;
const PREFIX_LEN = "133;TermBridge;".length;

export class AnsiStripper {
  private state = 0;
  private suppress = false;
  private prefix = false;
  private matched = 0; // -1 once the payload stops matching

  private beginOsc(): void {
    this.state = 4;
    this.prefix = false;
    this.matched = 0;
  }

  private oscChar(ch: string): void {
    if (this.matched >= 0 && this.matched < ECHO_END.length && ECHO_END[this.matched] === ch) {
      this.matched += 1;
      if (this.matched === PREFIX_LEN) this.prefix = true;
    } else {
      this.matched = -1;
    }
  }

  private endOsc(): void {
    if (this.matched === ECHO_START_LEN) this.suppress = true;
    else if (this.prefix) this.suppress = false;
    this.state = 0;
    this.prefix = false;
    this.matched = 0;
  }

  push(text: string): string {
    let plain = "";
    for (const ch of text) {
      if (ch === "\u0018" || ch === "\u001a") {
        this.state = 0;
        this.prefix = false;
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
          else this.state = 0;
          break;
        case 2:
        case 3:
          if (ch === "\u001b") this.state = 1;
          else if ((ch >= "@" && ch <= "~") || (this.state === 2 && ch >= "0" && ch <= "?")) this.state = 0;
          break;
        case 4:
          if (ch === "\u009c" || ch === "\u0007") this.endOsc();
          else if (ch === "\u001b") this.state = 5;
          else this.oscChar(ch);
          break;
        case 5:
          if (ch === "\\" || ch === "\u009c" || ch === "\u0007") this.endOsc();
          else if (ch !== "\u001b") { this.state = 4; this.matched = -1; }
          break;
        case 6:
          if (ch === "\u009c") this.state = 0;
          else if (ch === "\u001b") this.state = 7;
          break;
        case 7:
          if (ch === "\\" || ch === "\u009c") this.state = 0;
          else if (ch !== "\u001b") this.state = 6;
          break;
      }
    }
    return plain;
  }
}
