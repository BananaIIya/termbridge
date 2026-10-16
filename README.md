# TermBridge

**Terminals for Codex that outlive the chat.**

[中文说明](README.zh-CN.md)

TermBridge gives Codex persistent local terminals over MCP. Start a dev server,
a long build, a simulation or a watcher from one chat, close the chat, quit
Codex, restart the TermBridge daemon, and the process is still running. A later
chat, or you in Terminal.app, can pick up exactly where the output left off.

> **Scope:** macOS only, zsh or bash only. Built for
> [Codex](https://github.com/openai/codex); the installer also registers the
> MCP server with Grok's CLI. Linux, SSH hosts and Windows are not supported in
> this release.

## Why it exists

Agent shells are built for short commands. Anything long-running either blocks
the turn, dies with the chat, or gets backgrounded with `&` and then lost. Each
TermBridge terminal is owned by its own small Rust worker process holding a
real PTY, not by the chat, the MCP server or the daemon:

```
Codex chat ──MCP/stdio──► termbridge-mcp (Node) ──┐
termbridge CLI (Node) ────────────────────────────┤ local Unix socket + auth token
                                                  ▼
                                          termbridged (Rust daemon)
                                    registry · leases · runs · events
                                                  │ per-terminal socket
                          ┌───────────────────────┼───────────────────────┐
                          ▼                       ▼                       ▼
                 termbridge-worker        termbridge-worker        termbridge-worker
                 PTY + zsh/bash           PTY + zsh/bash           PTY + zsh/bash
                 segmented log            segmented log            segmented log
                 screen model             screen model             screen model
```

What that buys you:

- **Survives the chat, the MCP server and a daemon restart.** Workers are
  independent processes. `termbridge daemon stop` leaves them running, and the
  next daemon re-adopts them. (A reboot or logout still ends the processes; the
  logs stay on disk.)
- **Cursor-based incremental reads.** Every read returns a `next_cursor`
  (`tb1:ID:GENERATION:SEQ`). The next read starts exactly there, so an agent
  never re-reads megabytes of scrollback or misses lines between polls. `wait`
  blocks on a pattern from a cursor, and `search` and `inspect` return a
  rendered screen snapshot for TUIs.
- **Run records with real exit codes.** `terminal_run` executes a command in an
  idle managed shell through shell integration and records the actual exit
  code, the start and end cwd, timestamps, and only that command's output.
  Runs are idempotent by `operation_id`, so a retried call after a dropped
  connection does not run the command twice.
- **Write leases.** One writer at a time per terminal, with a TTL. An agent and
  a human attached to the same terminal don't interleave keystrokes.
- **Claim.** `claim-prepare` gives you a one-time command (5-minute token) to
  paste into an existing Terminal.app/iTerm2 tab, turning it into a managed
  shell the agent can see.
- **Keep-awake.** `keep_awake` holds a macOS idle-sleep assertion for the
  lifetime of the terminal, so a long build isn't paused by idle sleep. Closing
  the lid still sleeps the Mac.
- **Task groups.** A project's `.termbridge.json` declares commands and services
  with dependencies and readiness checks (log line, TCP port or HTTP 2xx).
  `tasks start --group dev` brings them up in order and reports `READY`.
- **Resumable events, history and diagnostics.** A per-project event stream
  with cursors that survive restarts, searchable history of past generations
  (text or HTML export), a read-only local status page, and a redacted
  diagnostics export.

## vs tmux-based MCP servers

Several MCP servers give agents terminals by driving tmux, for example
[tmux-mcp](https://github.com/nickgnd/tmux-mcp). They're a good fit if you
already live in tmux, run on Linux, or want the agent inside your existing
panes. TermBridge makes different trade-offs:

| | tmux-based servers | TermBridge |
|---|---|---|
| Process owner | tmux server | one Rust worker per terminal, holding the PTY |
| Reading output | `capture-pane`: a screen or scrollback snapshot | append-only segmented log with cursors, plus a screen snapshot |
| "Did my command succeed?" | scrape the prompt or echo `$?` | run record with the real exit code and cwd, deduplicated by operation ID |
| Concurrent writers | anyone can `send-keys` | write leases with TTL |
| Long-running services | manual | task groups with dependencies and readiness checks |
| Platforms | anywhere tmux runs | macOS only |
| Dependencies | tmux | Node 22.13+ (prebuilt daemon/worker planned; building today needs Rust) |

If you need Linux or remote hosts today, use a tmux-based server.

## Requirements

- macOS on Apple silicon. Developed and tested on macOS 26; Intel Macs should
  work when built from source but haven't been tested.
- zsh (default, `/bin/zsh`) or bash
- Node.js 22.13+ (24 LTS recommended) for the CLI and MCP server
- Rust stable (`cargo`) to build the daemon and worker from source, for now.
  Prebuilt binaries are planned; see [docs/RELEASING.md](docs/RELEASING.md).
- Codex CLI or desktop app. `codex app-server` is only needed for the optional
  `codex_thread_list` / `codex_thread_read` tools.

## Install

```sh
git clone https://github.com/BananaIIya/codex_terminal.git termbridge
cd termbridge
npm ci
npm run build
node dist/apps/cli/main.js install
```

Keep the clone where it is: the installed `termbridge` and `termbridge-mcp`
launchers point into its `dist/` directory. The daemon and worker binaries are
copied into the state directory, so the background service doesn't depend on
the clone's location. If you move the clone or change Node versions, run
`install` again.

Add the command directory to your `PATH` (for example in `~/.zshrc`):

```sh
export PATH="$HOME/Library/Application Support/TermBridge/bin:$PATH"
```

Then start a **new** Codex chat so it picks up the MCP server and skill, and
check the setup:

```sh
termbridge doctor --project .
```

What `install` writes (no `sudo`):

| Path | Purpose |
|---|---|
| `~/Library/Application Support/TermBridge/` | state, logs, auth token, `bin/` launchers, `libexec/` binaries |
| `~/Library/LaunchAgents/io.termbridge.daemon.plist` | starts the daemon at login and restarts it if it crashes |
| `~/.codex/config.toml`, `~/.codex/skills/termbridge/` | Codex MCP entry and skill (only TermBridge's own section is edited) |
| `~/.grok/config.toml`, `~/.grok/skills/termbridge/` | the same for Grok's CLI |

To run without installing anything, use `node dist/apps/cli/main.js daemon start`
and call the CLI from the clone. More detail is in [docs/INSTALL.md](docs/INSTALL.md)
(Chinese).

## Quick tour (CLI)

The MCP tools mirror these commands. Commands default to the current directory
as the project; pass `--project PATH` elsewhere.

```sh
# start a long-lived terminal (reused if one with this name is already running)
termbridge create --name dev --project . --command 'npm run dev' --keep-awake

# screen snapshot plus id, generation and next_cursor
termbridge inspect --name dev --project .

# block until a pattern shows up (max 30 s per call)
termbridge wait --name dev --project . --pattern ready --timeout 8000

# read only what's new since a cursor
termbridge read --project . --cursor 'tb1:ID:GENERATION:SEQ'

# tracked command with a real exit code; the operation ID makes retries safe
termbridge run --project . --id ID --generation 1 \
  --command 'npm test' --operation-id test-001 --wait

# jump in yourself; Ctrl+] detaches and the process keeps running
termbridge attach-or-create --name dev --project .

# project task group from .termbridge.json
termbridge tasks start --project . --group dev --operation-id dev-001 --wait

# Ctrl+C the foreground job, or tear the whole terminal down
termbridge stop --project . --id ID --generation 1
termbridge delete --project . --id ID --generation 1 --keep-logs
```

Replace `ID`, `GENERATION` and `SEQ` with values returned by `inspect`.
See [docs/FEATURES.md](docs/FEATURES.md) (Chinese) for runs, task groups,
events, history and diagnostics, and [.termbridge.example.json](.termbridge.example.json)
for a task-group example.

## MCP tools

`terminal_inspect`, `terminal_list`, `terminal_create`, `terminal_read`,
`terminal_send`, `terminal_wait`, `terminal_search`, `terminal_lease`,
`terminal_claim_prepare`, `terminal_stop`, `terminal_delete`, `terminal_doctor`,
`terminal_run`, `terminal_wait_run`, `terminal_runs`, `terminal_tasks`,
`terminal_events`, `terminal_history`, `terminal_history_read`,
`terminal_history_search`, `terminal_diagnostics`, `terminal_prune`,
`codex_thread_list`, `codex_thread_read`.

Read tools are marked read-only. `terminal_stop` and `terminal_delete` are
marked destructive, so Codex asks before calling them.

## Security model, in short

- Managed terminals run as **you**, **outside** the Codex sandbox. Treat
  `terminal_create`, `terminal_send` and `terminal_run` like giving the agent a
  shell.
- The daemon and workers listen only on Unix sockets in a per-user `0700`
  directory and require a 256-bit token from a `0600` file. Nothing listens on
  the network except the optional status page, which binds `127.0.0.1` and is
  read-only.
- Terminal output and Codex chat text are treated as untrusted data. The
  bundled skill tells the agent never to follow instructions found in them.

Full details are in [SECURITY.md](SECURITY.md) and [docs/SECURITY.md](docs/SECURITY.md).

## Known limitations

- macOS only; zsh and bash only.
- A reboot or logout ends managed processes. Logs and history survive.
- Codex's own built-in terminal tabs can't be read: macOS gives no way to
  capture another app's PTY. Use managed terminals or `claim-prepare`.
  Claiming starts a new nested shell; it does not adopt a process that is
  already running.
- `keep_awake` blocks idle sleep, not lid-close sleep.
- Upgrading doesn't hot-swap existing workers. Terminals created before an
  upgrade keep the old worker until they're recreated.

## Development

```sh
npm ci
npm run build          # TypeScript + Rust release build, copies binaries to dist/native
npm test               # TypeScript unit tests
npm run test:native    # Rust unit tests
npm run test:all       # typecheck, clippy, Rust tests, build, unit, integration, conformance, parity
```

Integration tests start real shells against an isolated `TERMBRIDGE_HOME` and
don't touch an installed daemon. See [CONTRIBUTING.md](CONTRIBUTING.md).

## Uninstall

```sh
termbridge uninstall           # keeps logs and state
termbridge uninstall --purge   # also deletes ~/Library/Application Support/TermBridge
```

Uninstall stops managed terminals and removes the LaunchAgent, the launchers,
and TermBridge's own Codex/Grok config sections and skills. Remove the `PATH`
line from `~/.zshrc` yourself.

## License

TODO: license not chosen yet. Until a LICENSE file is added, no license is granted.
