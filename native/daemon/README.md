# termbridged (Rust)

A drop-in replacement for `apps/daemon/main.ts` on macOS. It owns the same
state tree (`TERMBRIDGE_HOME`), the same SQLite registry (schema 3), the same
client socket and auth token, and speaks IPC protocol 1 to every existing
client: the CLI, the MCP server and the UI use it unchanged. It supervises
either worker through [docs/WORKER_PROTOCOL.md](../../docs/WORKER_PROTOCOL.md)
and prefers the native one.

The TypeScript daemon stays the reference. Behaviour is pinned by tests that
talk to a daemon only over its socket, so the same file checks both:

| Check | What it holds |
|---|---|
| `tests/conformance/daemon.conformance.test.ts` | singleton, auth, lifecycle, attach streaming (every seq delivered or reported as a gap), leases, tracked runs, restart re-adoption, crash with a stale socket, stop/respawn/history/delete, task groups, doctor/diagnostics, `kill_workers` |
| `tests/conformance/clients.conformance.test.ts` | the CLI starting the daemon, every MCP tool path used in practice, a claim completed by token |
| `tests/conformance/handover.test.ts` | a live terminal re-adopted across a switch TypeScript → native → TypeScript |
| `tests/conformance/parity.ts` | 81 scripted requests, success and error paths; the shape of every response (key order, JSON types, exact `ok`/`code`/`status`) diffed between the two daemons |
| `cargo test -p termbridge-daemon` | JavaScript value conversions of the client protocol, task-plan parsing, ISO timestamps |

## Build and select

```bash
npm run build:native
```

`npm run build` compiles this crate and copies `termbridged` / `termbridge-worker`
to `dist/native/`. `daemonLaunch()` then prefers that binary (or the installed
`$TERMBRIDGE_HOME/libexec/termbridged`). `termbridge install` copies both into
`libexec/` so LaunchAgent does not depend on the repo path.

To keep the TypeScript daemon: `TERMBRIDGE_DAEMON_IMPL=typescript`.
`TERMBRIDGE_DAEMON_BIN` still forces a specific executable. Both daemons share
the state tree, so running terminals are re-adopted across a switch.

```bash
npm run cli -- daemon start
TERMBRIDGE_DAEMON_IMPL=typescript npm run cli -- daemon start
```

```bash
npm run test:conformance:both
```

```bash
tsx tests/conformance/parity.ts > ts.json
TERMBRIDGE_DAEMON_BIN=native/target/release/termbridged tsx tests/conformance/parity.ts > rust.json
tsx tests/conformance/parity.ts --compare ts.json rust.json
```

Worker selection: `TERMBRIDGE_WORKER_BIN` when set, otherwise the
`termbridge-worker` next to `termbridged`, otherwise the TypeScript worker under
Node. `termbridged --build-id` prints the source hash; `health.runtime` and
`diagnostics.runtime` carry `daemon_impl: "rust"`.

## Design

One thread, one `tokio` `LocalSet`, one `Rc<Daemon>`: the TypeScript daemon's
event-loop model without locks. Each TypeScript class became an `impl Daemon`
block over that struct, so the port reads side by side with the original.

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
| An uncaught error | logged, graceful shutdown, exit 1 | panic hook logs and records `daemon_error`, exit 1; workers keep running |
| Heartbeat | `Promise.all` per batch | the same batching, one local task per worker |
| `.termbridge.json` validation messages | zod issue text | `path: message` in the same spirit; codes are identical |
| HTTP readiness | `fetch` (http and https) | loopback `http://` GET with no redirects; `https://` never becomes ready |
| `ping.cache` with `TERMBRIDGE_CACHE_STATS` | per-cache counters | an empty object |
| `runtime` | Node version in `node` | `node: "rust-daemon <version>"`, plus `daemon_impl` |
| Client socket send buffer | the system default (8 KB on macOS) | 256 KB, so one burst of relayed output frames does not trip the 16 KiB high-water mark |
