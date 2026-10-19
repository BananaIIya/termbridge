/**
 * Characters that change how a terminal shows a command without showing
 * themselves: C0 controls (escape sequences, carriage return, backspace, tab),
 * DEL, C1 controls (including the 8-bit CSI), the bidi marks, embeddings,
 * overrides and isolates, and the line / paragraph separators. A person asked
 * to confirm a command must see what will run, so commands a person confirms
 * (claims, task files) may not contain them, and any display escapes them.
 * native/daemon/src/sessions.rs (has_unsafe_display_char) keeps the same set.
 */
const UNSAFE_DISPLAY = /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/u;
const UNSAFE_DISPLAY_ALL = new RegExp(UNSAFE_DISPLAY.source, "gu");

export function hasUnsafeDisplayChars(text: string): boolean {
  return UNSAFE_DISPLAY.test(text);
}

/** Show each unsafe character as a visible `\u{…}` escape and keep the rest.
 *  layout keeps what lays out a multi-line file shown as is: line feeds, tabs,
 *  and a carriage return that ends a line (one mid-line could overwrite it). */
export function escapeForDisplay(text: string, options: { layout?: boolean } = {}): string {
  return text.replace(UNSAFE_DISPLAY_ALL, (char, offset: number) =>
    options.layout && (char === "\n" || char === "\t" || (char === "\r" && text[offset + 1] === "\n"))
      ? char
      : `\\u{${char.codePointAt(0)!.toString(16).padStart(4, "0")}}`);
}

export const UNSAFE_DISPLAY_MESSAGE = "must not contain control characters or bidirectional formatting characters";
