# termbridged (Rust)

The TermBridge daemon. It owns the state tree (`TERMBRIDGE_HOME`), the SQLite
registry (schema 3), the client socket and auth token, and speaks IPC protocol 1
to every client: the CLI, the MCP server and the UI. It supervises
`termbridge-worker` through [docs/WORKER_PROTOCOL.md](../../docs/WORKER_PROTOCOL.md).

It started as a port of an earlier TypeScript daemon (`apps/daemon`, no longer
in the repository). Behaviour is pinned by tests that talk to the daemon only
over its socket, plus a frozen API golden captured from that TypeScript
daemon:

| Check | What it holds |
|---|---|
| `tests/conformance/daemon.conformance.test.ts` | singleton, auth, lifecycle, attach streaming (every seq delivered or reported as a gap), leases, tracked runs, restart re-adoption, crash with a stale socket, stop/respawn/history/delete, task groups, doctor/diagnostics, `kill_workers` |
| `tests/conformance/clients.conformance.test.ts` | the CLI starting the daemon, every MCP tool path used in practice, a claim completed by token |
| `tests/conformance/parity.ts` + `golden/ts-daemon.json` | 81 scripted requests, success and error paths; the shape of every response (key order, JSON types, exact `ok`/`code`/`status`) diffed against the TypeScript daemon's frozen output. New fields must be listed in `ALLOWED_EXTRA` |
| `cargo test -p termbridge-daemon` | state machine, registry migrations and transactions, activity cursors, task plans, read formatting, scope, worker-client contract checks |

## Build and select

```bash
npm run build:native
```

`npm run build` compiles this crate and copies `termbridged` / `termbridge-worker`
to `dist/native/`. `daemonLaunch()` then picks the installed
`$TERMBRIDGE_HOME/libexec/termbridged`, else `dist/native/`, else
`native/target/release/`; `termbridge install` copies both binaries into
`libexec/` so LaunchAgent does not depend on the repo path. There is no other
implementation: without a binary the CLI fails with a build hint.
`TERMBRIDGE_DAEMON_BIN` forces a specific executable.

```bash
npm run cli -- daemon start
npm run test:conformance
npm run test:parity
```

Worker selection: `TERMBRIDGE_WORKER_BIN` when set, otherwise the
`termbridge-worker` next to `termbridged`; otherwise `terminal.create` fails and
`terminal.doctor` reports it under `worker_binary`. `termbridged --build-id`
prints the source hash; `health.runtime` and `diagnostics.runtime` carry
`daemon_impl: "rust"`.

## Design

One thread, one `tokio` `LocalSet`, one `Rc<Daemon>`: the original daemon's
event-loop model without locks. Each TypeScript class became an `impl Daemon`
block over that struct; the table below maps modules to the TypeScript sources
they were ported from.

| Module | TypeScript source |
|---|---|
| `main.rs` | `apps/daemon/main.ts`, `instance-lock.ts` |
| `ipc.rs`, `params.rs` | `apps/daemon/ipc.ts`, `packages/client-protocol` |
| `sessions.rs`, `leases.rs`, `read_format.rs` | `apps/daemon/sessions.ts`, `leases.ts`, `read-format.ts` |
| `supervisor.rs`, `spawn.rs`, `worker_client.rs` | `apps/daemon/worker-supervisor.ts`, `worker-spawn.ts`, `worker-client.ts` |
| `state.rs`, `registry.rs`, `activity.rs` | `apps/daemon/terminal-state.ts`, `registry.ts`, `activity-store.ts` |
| `features.rs`, `tasks.rs` | `apps/daemon/features.ts`, `packages/project-tasks` |
| `doctor.rs` | `apps/daemon/doctor.ts` |
| `disk.rs`, `layout.rs`, `config.rs`, `scope.rs`, `procs.rs` | `terminal-files.ts`, `packages/state-paths`, `fs-safe`, `config`, `project-scope`, `process-control` |
| `results.rs`, `util.rs` | `ToolResult`, `packages/protocol` helpers |

`termbridge-common` is shared with the worker: framing, constants generated from
`packages/protocol/constants.ts`, the journal reader (history reads and search
run in the daemon against `*.tblog` segments), process identity, the shell
resolver and the boot file.

Kept exactly:

- Every status change goes through `TerminalStateMachine` (compare-and-swap,
  per-terminal serialization, re-entrant within a task via a task-local set).
- In-flight results are shared, not repeated: concurrent creates of one name,
  reconnects of one terminal (`Flight<T>`).
- Response objects keep the TypeScript key order and omit what
  `JSON.stringify` would omit; client-supplied values go through `String()`,
  `Number()` and `Boolean()` semantics (`params.rs`), UTF-16 lengths and slices
  where clients count characters.
- Attach streaming keeps Node's socket semantics: a frame goes to the kernel at
  once when nothing is queued, output frames are skipped while the queue is
  over 16 KiB and reported as one `terminal.gap` on drain, 200 skips or 1 MiB
  queued drops the client.
- Startup: umask 077, the `daemon-lock.sqlite` write-transaction lock, crash-loop
  detection under launchd, launchd takeover, stale-socket removal only on
  `ECONNREFUSED` for the same inode, pid file, recovery before the retention
  sweep, graceful shutdown that leaves workers running (or kills them for
  `kill_workers`).

What differs by design:

| Concern | TypeScript daemon | Native daemon |
|---|---|---|
| An uncaught error | logged, graceful shutdown, exit 1 | panic hook logs and records `daemon_error`, exit 1; workers keep running for their orphan grace (24 h by default) until a daemon re-adopts them |
| Heartbeat | `Promise.all` per batch | the same batching, one local task per worker |
| `.termbridge.json` validation messages | zod issue text | `path: message` in the same spirit; codes are identical |
| HTTP readiness | `fetch` (http and https) | loopback `http://` GET with no redirects; `https://` never becomes ready |
| `ping.cache` with `TERMBRIDGE_CACHE_STATS` | per-cache counters | an empty object |
| `runtime` | Node version in `node` | `node: "rust-daemon <version>"`, plus `daemon_impl` |
| Client socket send buffer | the system default (8 KB on macOS) | 256 KB, so one burst of relayed output frames does not trip the 16 KiB high-water mark |

## Reconnect limits

Background readopt retries a disconnected worker with exponential backoff,
from three seconds up to a five-minute cap. Only background readopt counts
toward the limit; clients polling inspect, attach or send never push a terminal
toward it. After eight consecutive failures the terminal stops reading as
`RUNNING`:

- A refusal that proves the worker gone (`no_meta`, `pid_gone`,
  `identity_mismatch`), when the registry's own pid and start time do not prove
  it alive, reaps the terminal: `LOST`, or `EXITED` if it left an exit record.
- Anything else, such as a live worker that does not answer or metadata naming
  another socket, leaves it `DETACHED`. Its processes are never signalled, and
  it keeps being retried at the capped delay, so it recovers once the cause
  goes away.

Both handshake pings must report the generation and pid the metadata names.
Counters belong to one generation; a respawned terminal starts with a fresh
budget. `terminal.diagnostics` reports `reconnect_attempts`,
`reconnect_failures`, `reconnect_refusal` and `last_error`, and reconnect
failure logs carry the concrete error in `reason.message`.
