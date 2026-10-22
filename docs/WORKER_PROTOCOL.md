[中文](zh-CN/WORKER_PROTOCOL.md)

# Daemon ↔ Worker Protocol

The contract is written in TypeScript (zod). It has one implementation on each side: the Rust worker (`native/worker`) and the Rust daemon (`native/daemon`). The zod schemas are the executable spec: contract tests use them to check every byte the Rust processes put on the socket and on disk.

| Role | Location |
|---|---|
| Source of truth (zod schemas) | `packages/worker-protocol/index.ts` |
| Version and limit constants | `packages/protocol/constants.ts`. `native/common/build.rs` generates `contract.rs` from it, and the build fails if a constant is missing or has no Rust type |
| Test-side stand-in for the daemon | `tests/helpers/worker-client.ts` (`call()` / `notify()` / `onNotification`) checks params, results and notifications against the schemas; `tests/helpers/worker-process.ts` starts the worker with the same boot file and environment the daemon uses |
| Rust mirror | `native/worker/src/wire.rs` (methods, notifications); `native/common/src/wire.rs` (`Run` and other shared records), `boot.rs` (boot file), `store.rs` (journal segments and index), shared by the worker and the daemon |
| Rust daemon side | `native/daemon/src/worker_client.rs`, `supervisor.rs`, `spawn.rs` (the worker binary is `TERMBRIDGE_WORKER_BIN` or `termbridge-worker` next to the daemon; see [native/daemon/README.md](../native/daemon/README.md)) |
| Gate tests | `tests/integration/worker-contract.test.ts`: results are checked against the **strict** schemas, and on-disk files are read back with the reference readers in `tests/helpers/reference/`. `tests/unit/worker-protocol.test.ts` pins the schemas themselves |

The daemon is loose: it ignores fields it does not know. The contract test is strict: any field not in the schema fails it.

`tests/helpers/reference/` holds test-only TypeScript readers for the files a worker writes: the journal (`output-store.ts`, also the search oracle), the exit record and screen checkpoint (`disk.ts`), and the ANSI stripper search uses (`ansi-stripper.ts`). They validate against `packages/worker-protocol` and never write, so tests can check disk artifacts without trusting the daemon's own view of them.

## 1. Startup: the boot file

The daemon writes `state/workers/boot/<id>.json` (mode 0600, in its own 0700 directory, separate from the meta files) and passes its path to the worker in the `TERMBRIDGE_WORKER_BOOT` environment variable. The worker reads the file and deletes it immediately, even when it rejects it, because the file holds the initial command and extra environment variables. If the worker never gets to read it (the spawn fails, or the handshake fails), the daemon deletes it on the failure path. At startup the daemon also removes boot files older than 5 minutes, both in `state/workers/boot/` and as `<id>.boot.json` directly in `state/workers/`.

The worker **derives no state path from `TERMBRIDGE_HOME` and does not read `config.json`**. The state-tree layout and the configuration belong to the daemon, which resolves both into the boot file:

| Field | Meaning |
|---|---|
| `boot_version` | Currently `2` (`WORKER_BOOT_VERSION`). On a mismatch, or a file that does not parse, the worker exits with code 2 and writes the reason to stderr |
| `id` / `generation` / `command` / `cwd` / `cols` / `rows` / `keep_awake` / `env` | The terminal itself |
| `daemon_build_id` | The build of the daemon that spawned the worker, reported as `runtime.build_id` |
| `paths.state_root` | The state root. Once startup is done, the worker refuses to recreate it |
| `paths.watch_state_root` | When true, the worker exits as soon as the state root is deleted or replaced. The daemon sets it to true when `TERMBRIDGE_HOME` is set explicitly |
| `paths.socket` / `token_file` / `diagnostics_file` / `workers_dir` / `meta_file` / `log_dir` / `exit_file` / `checkpoint_file` / `run_dir` | Every location the worker reads or writes |
| `config.*` | See §6 |

The worker uses only the paths in the boot file. At startup it pins the state root and the diagnostics file to the boot values (`native/worker/src/main.rs`), so helpers that still refer to the state root, such as the private-directory checks, agree with the daemon.

Environment variables the worker reads:

| Variable | Use |
|---|---|
| `TERMBRIDGE_WORKER_BOOT` | Path of the boot file. Not passed on to the shell |
| `TERMBRIDGE_WORKER_ID` | Labels a panic in diagnostics. The daemon also sets `TERMBRIDGE_GENERATION`, which the worker does not read |
| `TERMBRIDGE_SHELL` | Absolute path to zsh or bash; default `/bin/zsh` |
| `TERMBRIDGE_ZDOTDIR` | zsh config directory for the managed shell. Without it, a host `ZDOTDIR` is kept only when it lies under `TERMBRIDGE_HOME` (the only use the worker makes of `TERMBRIDGE_HOME`) |
| `TERMBRIDGE_WORKER_ORPHAN_MS` | How long the worker lives with no daemon connected. Default and maximum 24 h, minimum 250 ms |
| `TERMBRIDGE_DIAGNOSTICS` | `off` disables diagnostics records; `verbose` adds one record per request |
| `TERMBRIDGE_TEST_FAIL_JOURNAL_OPEN` | Test switch: `1` makes opening a journal segment fail with ENOSPC. Not passed on to the shell |

See [CONFIGURATION.md](CONFIGURATION.md) for the variables the daemon and CLI read.

## 2. Transport

- A Unix socket at `paths.socket`: the socket file is 0600, its directory 0700 and owned by the current user. Frames are a 4-byte big-endian length followed by UTF-8 JSON, at most 16 MiB per frame (`MAX_FRAME_BYTES`); an oversized frame closes the connection.
- A peer running under a sandbox profile (on macOS, `sandbox_check` on the pid behind the socket), or one whose pid cannot be read, is refused before registration: the worker closes the connection without reading a frame and sends no JSON-RPC reply, whatever token it holds. The caller sees only the connection close. The worker writes one line naming the reason to its stderr log (`workers/<id>.log`), at most every 5 s, and records `ipc_rejected` with stage `peer_sandboxed`, the worker id and the generation. A daemon that is itself sandboxed would be refused by every worker, so `termbridged` refuses to start sandboxed (exit status 77).
- Messages are JSON-RPC 2.0 (`jsonrpc: "2.0"` is required), and every message carries `auth`: the contents of `auth.token`, compared in constant time. The worker re-reads the token file when it changes, so replacing the file rotates the key.
- A message without `id` is a notification and gets no reply. The worker acts on `send` and `unsubscribe` notifications; a notification that fails auth, a malformed `send`, and any other notification are dropped. `subscribe` must be a request: sent as a notification it is dropped and does not start `terminal.output`. The daemon sends terminal input as `send` requests, including input a client sent it as a notification (attach keystrokes), so the worker's refusal reaches that client as `terminal.input_rejected`. It sends only `unsubscribe` as a notification. The daemon queues at most 1 MiB or 1024 messages for one worker; a message that does not fit is not sent, and the client gets `RESOURCE_EXHAUSTED`. A full queue is not counted as a missed heartbeat.

| Error code | Meaning |
|---|---|
| `-32601` | Unknown method. Message `unknown method <name>`, `data.code` `INVALID_ARGUMENT` |
| `-32602` | Invalid params, `data.code` `INVALID_ARGUMENT`. **No coercion**: a string where a number belongs, 0 where a positive integer belongs, or params that are not an object all return this error. Absent or null params count as `{}`; unknown fields are ignored |
| `-32603` | Handler failure. `data.code` is `RESOURCE_EXHAUSTED` (EMFILE, ENFILE, ENOSPC, ENOMEM) or `INVALID_ARGUMENT`. When a soft stop cannot deliver its Ctrl+C, it is the input error instead: `RESOURCE_EXHAUSTED` for a full input queue, `WORKER_UNREACHABLE` for a failed PTY write |
| `-32001` | Authentication failed (wrong or missing token, or no `jsonrpc: "2.0"`). Message `worker auth failed`, no `data` |

The `code` in `send`, `run` and `search` results, and an error's `data.code`, come from `WORKER_RESULT_CODES` (`OK`, `INVALID_ARGUMENT`, `TERMINAL_EXITED`, `RUN_BUSY`, `RUN_NOT_READY`, `INPUT_UNCONFIRMED`, `RESOURCE_EXHAUSTED`, `SEARCH_FAILED`, `WORKER_UNREACHABLE`). `WORKER_UNREACHABLE` means PTY input is unavailable: a write failed before any byte was written, or an earlier write already failed; a partial write is `INPUT_UNCONFIRMED`. The strict schema holds the worker to this set. The daemon accepts any string and maps a value it does not recognize to a default code chosen by the caller (`code::or` in `native/daemon/src/results.rs`, the counterpart of `reasonCodeOr` in `packages/protocol`).

## 3. Versions, capabilities and builds

- `WORKER_PROTOCOL_VERSION = 2`, `MIN_WORKER_PROTOCOL_VERSION = 1`. `ping` returns `protocol_version`, `worker_impl` (always `rust`), `worker_build_id` and `capabilities` (currently `["config.update"]`).
- A worker whose `ping` has no `protocol_version` speaks version 1. The daemon still adopts it, but sends it no `config.update`, because it does not advertise that capability.
- When the version is outside the range the daemon supports (`MIN_WORKER_PROTOCOL_VERSION..WORKER_PROTOCOL_VERSION`), adoption fails with `worker speaks protocol <n>; this daemon supports 1..2`. For a newly spawned worker, the start fails and the error includes the tail of the worker's log.
- **Compatibility rule**: adding an optional field needs no version bump. Renaming, removing or retyping a field, or changing what a method means, requires one.
- There are two build ids:
  - `runtime.build_id`: the build of the daemon that spawned the worker (from the boot file).
  - `runtime.worker_build_id`: the executable's own build, a source hash computed by `native/worker/build.rs`. `termbridge-worker --build-id` prints it.
  - `terminal.diagnostics` reports `mixed_builds: true` when a running worker's `runtime.build_id` differs from the current daemon's build, or when its `runtime.worker_build_id` differs from what the `termbridge-worker` binary on disk reports. The second check catches a worker that is still running after only the Rust binary was rebuilt.

## 4. Methods

The schemas hold the complete definition of params and results. This table covers semantics only.

| Method | Params | Semantics |
|---|---|---|
| `ping` | — | Identity (`pid`, `generation`, `ptyPid` once the PTY exists), `durable_seq`, `exited`, `keep_awake`, `degraded`, versions and capabilities |
| `inspect` | `scrollback_lines?` (null or absent: all of the snapshot's, at most 500), `include_recent_ansi?` (false omits `recent_output`), `wait_for_screen?` | Screen snapshot, persistence state, recent output, command integration state. The screen is updated in the same step that makes output durable, so `wait_for_screen` always holds and needs no wait |
| `read` | `from_seq?`, `from_offset?`, `max_bytes?` (default 32 KiB, capped at 1 MiB), `max_lines?` (default 200, capped at 5000) | Reads the journal by seq; event payloads are base64. The result fields are camelCase (`nextSeq` and so on) because they date from protocol 1; renaming them needs a version bump |
| `search` | `query`, `regex?`, `max_hits?` (default 20, capped at 100), `from_seq?` | Result is `{ok:true,hits}` or `{ok:false,code:"SEARCH_FAILED",message}` (bad or unsafe regex, too many queued searches, or the 5 s budget ran out) |
| `send` | `text`, `submit?` | Result is `{ok,code,message,next_seq}`. Content problems (NUL, more than 64 KiB, empty text without `submit`) return `ok:false` with `INVALID_ARGUMENT`, not an RPC error |
| `resize` | `cols`, `rows` (positive integers; the worker clamps them to 20–400 and 5–120) | Returns the size actually applied |
| `stop` | `force?` | A soft stop sends Ctrl+C, and returns a `-32603` error instead of success when the Ctrl+C cannot be delivered. A forced stop replies first, then hangs up the shell, signals its descendants and session, and sends SIGKILL to whatever is left after 1.5 s |
| `shutdown` | — | Replies first, then stops the shell, flushes the journal, writes the exit file, broadcasts the exit and ends the process |
| `subscribe` / `unsubscribe` | — | Turns `terminal.output` notifications on or off for this connection |
| `run` | `run` (CommandRun) | Submits a tracked command. A malformed params structure returns -32602. Invalid content (bad `run_id`, `terminal_id` or `generation` that do not match this worker, command over 64 KiB) returns `ok:false, INVALID_ARGUMENT`. Other refusals: `RUN_BUSY`, `RUN_NOT_READY` (no idle prompt confirmed within 4 s), `INPUT_UNCONFIRMED` |
| `run.get` | `run_id` | Reads a saved run; null when there is none |
| `diagnostics` | — | `runtime`, persistence state, memory, input queue state, `config_updates` and the retention quotas in effect |
| `set_keep_awake` | `keep_awake` | Takes or releases the keep-awake assertion (`caffeinate -i -w <worker pid>`) |
| `config.update` | `config` | Protocol 2, capability `config.update`. See §6 |

## 5. Notifications

| Notification | Sent to | Notes |
|---|---|---|
| `terminal.output` | Subscribed clients | One batch of durable output |
| `terminal.seq` | Every authenticated client, throttled to one per 25 ms | The durable watermark |
| `terminal.run` | Every authenticated client | A tracked run changed state |
| `terminal.exit` | Every authenticated client | The shell finished. The worker writes `paths.exit_file` first, then broadcasts |

The daemon drops a notification that does not match its schema and records a `worker_protocol` diagnostic (a result that does not match is recorded the same way and fails the call). Dropping one loses no state: output and the watermark are picked up by the next `read` or `ping`, runs are already saved to disk by the worker, and a missed exit is recovered from the exit file once the worker process is gone. Every orderly exit is announced. The daemon records LOST only when the worker is killed with SIGKILL or a critical task crashes before the exit is finalized.

While the exit drains, the PTY reader and the journal writer keep working until the reader reaches EOF and the queue is empty, or the drain budget (2.5 s) runs out. `output_complete` is true only when the reader ended normally and no output is pending or dropped. `output_unread: true` means an unknown amount of output was never read or handed over; `unpersisted_bytes` is then only a lower bound on what was lost. `output_unread` is optional in the schema, so exit files that omit it still parse.

A failed input write never reports success. A partial write returns `INPUT_UNCONFIRMED`; once a write has failed, later `send` calls are refused. Accepted input that has not reached the PTY yet is reported as queued in the message (`Input queued until the shell is ready`, or `Input queued for PTY; execution is not confirmed`). The optional `pending_input_bytes` and `input_error` fields in `diagnostics` show bytes still waiting to be written and an asynchronous write failure.


## 6. Configuration

- The boot file carries the full `config`: `max_memory_bytes`, `max_segment_bytes`, `retention_max_disk_bytes` (`max_disk_mb_total / max_total`), `retention_max_age_ms`, `scrollback_lines` (capped at `MAX_SCREEN_HISTORY_LINES`, 2000), `checkpoint_interval_ms` and `allowed_shells`. The daemon does the conversion (`Config::worker_config` in `native/daemon/src/config.rs`, matching `resolveWorkerConfig()` in the schema package); the worker computes nothing itself. See [CONFIGURATION.md](CONFIGURATION.md) for the user-facing settings.
- On a running worker, only the two retention quotas (`retention_max_disk_bytes` and `retention_max_age_ms`) take effect, at the next prune: the next journal write, or the worker's once-a-minute sweep when the terminal is idle. The other fields are read only at startup.
- When the daemon adopts a worker, and on every heartbeat (every 3 s), it compares the current config with the last one it pushed to that worker and sends `config.update` only when it changed. An edited `config.json` therefore reaches running workers within about one heartbeat.
- An orphaned worker with no daemon connected gets no updates and keeps the last config it received.

## 7. On-disk formats

The daemon reads these files with `native/common/src/store.rs` (journal), `native/daemon/src/disk.rs` (meta, exit, checkpoint, retention) and `native/common/src/runs.rs` (saved runs). The CLI still uses `packages/worker-meta` (meta files) and `packages/command-runs`. Tests cross-check the files with the reference readers in `tests/helpers/reference/`. A file that does not match its schema is treated as absent.

The worker owns these directories and the daemon only reads them while the worker lives: when an index lags behind the segment files, the daemon repairs it in memory and does not write it back. The daemon changes them only when no live worker owns them: retention sweeps, and removing a terminal's files when it is deleted or pruned.

A writer that reopens a journal directory starts a new segment, so it never appends behind a torn record. Existing segments stay as they are, and readers do not truncate files.

| File | Format |
|---|---|
| `paths.meta_file` (`state/workers/<id>.json`) | `{id, generation, pid, startedAt, pipe, ptyPid, ptyStartedAt, encoding, shellKind}`. Exists while the worker is alive; the daemon uses it to re-adopt the worker |
| `paths.log_dir/segment-NNNNNN.tblog` | A 4-byte magic `TBL1`, then records: `u32 LE seq`, `u64 LE ts (ms)`, `u32 LE len`, payload. A record stores only 32 bits of seq, so the writer refuses new records once seq nears 2³² (`0xffff_fff0`); a longer-lived generation would need a format change. Legacy JSONL segments are still readable |
| `paths.log_dir/index.json` | `{oldestSeq, latestSeq, segments:[{file, firstSeq, lastSeq, bytes, createdAt, lastWriteAt?, positions?:[{seq, offset}]}]}`, with a `positions` entry about every 16 KiB. `createdAt` and `lastWriteAt` are integer milliseconds: writers must write integers (strict), and readers accept the fractional values that older index rebuilds wrote (loose) |
| `paths.checkpoint_file` | The same screen snapshot as `inspect.screen`, written every `checkpoint_interval_ms` and on exit |
| `paths.exit_file` | The same record as `terminal.exit` |
| `paths.run_dir/<run_id>.json` | A CommandRun. The other files in that directory (`ready`, `*.start` and `*.done` markers, `integration.sh`, the zsh startup shim in `zdot/` and `shell_history`) are private to the worker and its own shell and not part of this contract. The generated integration scripts are pinned byte for byte by `tests/fixtures/shell-integration`, which both `native/worker/src/runs.rs` and `packages/command-runs/shell.ts` are tested against |

## 8. Implementation notes

The worker's documented implementation choices (regex engine, screen model, how far session cleanup reaches) are listed under [Known differences in native/worker/README.md](../native/worker/README.md#known-differences). The contract tests assert that documented behavior.

These guarantees hold:

- Search windows long lines by UTF-16 code units, and snippets never split a surrogate pair, so live-worker hits match the reference disk search hit for hit (pinned by the contract test).
- Screen history is capped at `MAX_SCREEN_HISTORY_LINES` (2000) through the `scrollback_lines` value the daemon resolves.
- `wait_for_screen` holds: the screen has parsed every durable byte (pinned by the contract test).
- The `soft_stop` diagnostic records `child_states` as `"<pgid> <state letter>"`.

## 9. Changing the protocol

1. Edit `packages/worker-protocol/index.ts`, and decide with the compatibility rule in §3 whether `WORKER_PROTOCOL_VERSION` must go up.
2. Update the Rust worker: `native/worker/src/wire.rs`, and `native/common/src/boot.rs` / `wire.rs` for shared records.
3. If the daemon depends on a new field or method, give it a fallback for workers on an older version or without the matching capability (`native/daemon/src/spawn.rs`, `supervisor.rs`, `worker_client.rs`).
4. Cover the new field or method in `tests/integration/worker-contract.test.ts`. `npm run test:integration` builds the Rust binaries first, then runs the whole integration suite.
   To add or change a constant, edit only `packages/protocol/constants.ts`; rebuilding the Rust side picks it up.
5. Update this document.
