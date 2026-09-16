/**
 * Protocol constants shared by the daemon, both workers and the clients. This
 * file is their only definition: native/worker/build.rs parses it and generates
 * the Rust constants, and fails the build when one is missing.
 *
 * Keep every line a plain literal, `export const NAME = <integer or "string">;`
 * (digit separators allowed). No expressions, imports or other statements.
 */

/** Equal to package.json "version" (tests/unit/protocol.test.ts). */
export const PRODUCT_VERSION = "0.1.0";
/** The daemon IPC protocol clients speak; reported as runtime.protocol_version. */
export const IPC_PROTOCOL_VERSION = 1;

/** What this build's workers speak (packages/worker-protocol). */
export const WORKER_PROTOCOL_VERSION = 2;
/** The oldest worker this daemon can still adopt (one left running across an upgrade). */
export const MIN_WORKER_PROTOCOL_VERSION = 1;
/** The boot file layout this build writes and its workers require. */
export const WORKER_BOOT_VERSION = 2;

/** One length-prefixed JSON frame, daemon IPC and worker IPC alike. */
export const MAX_FRAME_BYTES = 16_777_216;
/** One send's text. */
export const MAX_INPUT_BYTES = 65_536;
export const MAX_READ_BYTES = 1_048_576;
export const MAX_READ_LINES = 5_000;
export const MAX_SEARCH_HITS = 100;
/** Regular expression source length, in UTF-16 code units. */
export const MAX_REGEX_SOURCE = 200;

/** Scrollback rows a screen snapshot carries. */
export const SNAPSHOT_SCROLLBACK_LINES = 500;
/** Screen history a worker keeps (terminal.scrollback_lines is capped to it). */
export const MAX_SCREEN_HISTORY_LINES = 2_000;
