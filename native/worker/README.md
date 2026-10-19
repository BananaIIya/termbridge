# termbridge-worker (Rust)

The per-terminal worker process, spawned by [termbridged](../daemon/README.md)
(one per managed terminal; the MCP server and CLI stay in TypeScript). It
started as a port of `apps/worker/main.ts`, removed in Phase 2 S2 (last present
at tag `pre-s2`). It implements one contract,
[docs/WORKER_PROTOCOL.md](../../docs/WORKER_PROTOCOL.md): the boot file, the
framed JSON-RPC methods and notifications, and the on-disk formats (`*.tblog`
segments and `index.json`, screen checkpoints, `exit.json`, worker meta, saved
runs). The schemas in `packages/worker-protocol` are the source of truth;
`src/wire.rs` and `src/boot.rs` mirror them, and
`tests/integration/worker-contract.test.ts` holds the worker to them over its
socket.

The worker derives nothing from `TERMBRIDGE_HOME` and never reads
`config.json`: every path and setting arrives in the boot file, and retention
changes arrive as `config.update`.

## Build and select

```bash
npm run build:worker
```

The daemon spawns `termbridge-worker` from its own directory, or the binary
named by `TERMBRIDGE_WORKER_BIN`. There is no other worker: without a binary
`terminal.create` fails and `terminal.doctor` says so under `worker_binary`.

```bash
npm run test:integration
```

`termbridge-worker --build-id` prints the hash `build.rs` computes over the
sources. A running worker reports the same value as `worker_build_id`, so the
daemon flags a worker started from an older binary as a mixed build.

## Layout

| File | Holds |
|---|---|
| `boot.rs` | Reading the boot file (types in `termbridge-common`) |
| `wire.rs` | Typed params, results and notifications (the contract); disk records and `Run` come from `termbridge-common` |
| `rpc.rs` | Connections, auth, dispatch |
| `worker.rs` | Shared state: `Shell`, `PtyIo`, `Clients`, `Lifecycle` and the output/input paths |
| `lifecycle.rs` | PTY reader thread and writer task, reaping, stop, finalize, shutdown, SIGTERM, orphan watch |
| `screen.rs`, `runs.rs`, `pump.rs`, `pty.rs` | Screen model, tracked runs, output batching, PTY spawn |
| `../common/src` | Journal (`store.rs`), process identity (`procs.rs`), safe writes (`paths.rs`), diagnostics, framing and constants, shared with the native daemon |

The lifecycle is two enums in `worker.rs`. `Teardown` records why a terminal
is being ended on purpose (force stop, shutdown RPC, SIGTERM, orphaned); a
shutdown RPC never overrides one already under way. `Phase` moves only
forward: `Live` → `Finalizing` → `Finalized`. Every orderly exit announces;
the daemon records LOST only when a worker dies without finalizing.

## What changed structurally against the TypeScript worker

| Concern | TypeScript worker (`pre-s2`) | Native worker |
|---|---|---|
| Process identity, tree, foreground group | `ps` spawns, some synchronous | `proc_pidinfo` / `proc_listchildpids` syscalls |
| Tree kill grace period | `Atomics.wait(1500)` blocks the event loop | a timer; the loop keeps serving |
| A decision to exit | can stall behind the sync wait and flushes | the same steps, plus a watchdog thread that force-exits |
| A bug in a request handler | promise rejection, error reply | `catch_unwind`, error reply, worker marked degraded |
| A critical task dying | n/a (single loop) | supervised: hang up the shell and exit so the daemon records LOST |
| PTY spawn | node-pty `posix_spawn` + spawn-helper | the same steps, with this binary as the helper |
| Screen model | `@xterm/headless`, async parse, may drop chunks | `alacritty_terminal`, synchronous parse, never drops |
| Reading the PTY | libuv on the event loop | a dedicated thread waits on kqueue and drains the master, so journal appends and screen parsing never stall the program (a macOS PTY buffers 1 KB and wakes the reader once per write). Past 64 KiB of continuous output it wakes the event loop every 16 KiB or 1 ms instead of per read, and paces its reads by a few adaptive microseconds so line-by-line writers are interrupted less (see `ReadPacer`) |
| Idle memory | ~45–75 MB | ~5–9 MB |

## Known differences

- **Regex search on a live worker** uses the Rust `regex` engine (linear time,
  no look-around or backreferences). Such patterns return `SEARCH_FAILED` from a
  live worker. Disk search in the daemon still uses JavaScript regex. Pinned by
  `tests/integration/worker-contract.test.ts`.
- **Screen snapshots** come from alacritty instead of xterm. Rows are
  right-trimmed. On the cursor's row, text up to the cursor is kept, so a prompt's
  trailing space survives as it does in xterm. Blank cells the program actually
  wrote elsewhere are trimmed.
- **`runtime.build_id`** is the build of the daemon that spawned the worker
  (`daemon_build_id` in the boot file), so mixed-build detection keeps working;
  `runtime.worker_build_id` is this binary's own source hash.
  `runtime.node` reads `rust-worker <version>`.
- **Session cleanup** reaches every process in the shell's session, where the
  TypeScript worker reached the process tree plus what was still on the terminal
  (see below).
- **Windows** is not supported. The Windows path left with the TypeScript
  worker (see `attic/README.md`).

No longer different, and covered by the contract test: long lines in search are
windowed by UTF-16 code units and snippets never split a surrogate pair (hits
equal the daemon's disk search); both workers cap screen history at
`MAX_SCREEN_HISTORY_LINES` (2000, applied by `resolveWorkerConfig`);
`wait_for_screen` holds on both (this screen model is updated as output lands);
`soft_stop.child_states` is `"<pgid> <state letter>"` on both.

Protocol versions and limits are not written here: `build.rs` generates them
from `packages/protocol/constants.ts`.

## Ending a terminal

Both workers hang the shell up (SIGHUP) when a terminal is stopped, deleted,
orphaned or sent SIGTERM, and send SIGHUP then SIGTERM to everything it
started, then SIGKILL whatever is left after the grace period (1.5 s, but
the wait ends as soon as nothing is left). Interactive zsh and bash ignore
SIGTERM, so before this every stop waited out the full grace period and
SIGKILLed the shell; now the shell exits in milliseconds and runs its own exit
handling (history file, logout hooks) instead of being killed mid-session.
On orderly shutdown, zsh's hangup exit code 1 and bash's hangup signal 1
are reported as terminal exit code 0 with no exit signal. Diagnostics retain
`raw_exit_code` and `raw_exit_signal`. Natural exits, force stops, unexpected
exit codes and SIGKILL keep their actual results. `termination_reason` is unchanged. The wait does not block the event
loop, so the PTY keeps being read while the shell writes its way out.

What is ended, by worker:

| Situation | TypeScript worker | Native worker |
|---|---|---|
| stop --force, delete, orphan exit, SIGTERM | the shell's process tree, plus processes still on its terminal | the shell's process tree, plus every process still in its session |
| the shell exits on its own (`exit`, Ctrl+D) | nothing is signalled | leftovers in the session are hung up; `nohup`'d jobs keep running |

Once a shell exits, the kernel detaches its remaining jobs from the terminal
and only their session id still ties them to it. Node cannot read another
process's session id, so the TypeScript worker cannot find them. Anything
started with `setsid` (tmux servers, daemons) left the session and is never
touched by either worker. A worker killed with SIGKILL cleans up nothing.

## Test-only switch

`TERMBRIDGE_TEST_FAIL_JOURNAL_OPEN=1` makes opening a journal segment fail with
ENOSPC. It is the native counterpart of `tests/fixtures/fail-worker-journal.mjs`,
which reaches the TypeScript worker through `NODE_OPTIONS`.
