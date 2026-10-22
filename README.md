# TermBridge

**Let Codex see and drive the other agents running in your terminal.**

[中文说明](README.zh-CN.md)

You run Claude Code, Grok, Kimi or another agent CLI in a terminal next to
Codex. Codex can't see that terminal. When Claude Code finishes a review, you
copy the result into the Codex chat by hand, and then copy Codex's answer back.

TermBridge removes the copy-paste. The terminal you run the other agent in
becomes a managed terminal that Codex can read and type into over MCP. Codex
reads Claude Code's review straight off the screen, waits for it to finish, and
can send it a follow-up prompt. You can keep watching and typing in that
terminal yourself the whole time.

> **Scope:** macOS only, zsh or bash only. Built for
> [Codex](https://github.com/openai/codex) as the reading/driving side; the
> installer also registers the MCP server with Grok's CLI when `~/.grok` exists
> (or with `install --grok`). Any CLI that runs in
> a terminal can be on the other side. Linux, SSH hosts and Windows are not
> supported in this release.

## Example: hand a Claude Code review to Codex

**1. Run the other agent in a managed terminal.** In Codex's terminal panel, or
in Terminal.app/iTerm2:

```sh
termbridge attach-or-create --name review --project .
claude            # now inside the managed shell
> review the changes on this branch
```

If the terminal is already open and you'd rather not start a new one there, ask
Codex to *"claim a terminal called review"*. It calls `terminal_claim_prepare`
and gives you a one-time command (valid for 5 minutes) to paste at the prompt.
That terminal becomes the managed shell, and you start `claude` in it.

**2. Ask Codex to pick up the result.** In the Codex chat:

> Read Claude Code's review in the `review` terminal and fix what it found.

Codex calls `terminal_inspect` (the rendered screen, which works for full-screen
TUIs like Claude Code), `terminal_wait` to block until the review is done, and
`terminal_read` from inspect's `history_cursor` to page through anything longer
than one screen.

**3. Talk back.** Codex can answer the other agent directly:

> Tell Claude Code which findings you fixed and ask it to re-check them.

Codex calls `terminal_send`, and the text arrives at Claude Code's prompt as if
you had typed it, even while you are attached: the terminal is shared, and your
own keys always go through too. To wait for the answer, Codex asks for a marker
it doesn't type itself (for example "reply with DONE followed by 42") and waits
for `DONE42`, because the terminal echoes what was sent. Use
`termbridge attach --exclusive` when you want to keep agents from typing while
you work, or have an agent take `terminal_lease` to keep other agents out.

Press `Ctrl+]` to detach from the managed terminal. Claude Code keeps running,
and `termbridge attach --name review` brings you back. The session also
survives closing the Codex chat, so a later chat can pick up the same
conversation with the other agent.

## How it works

Each managed terminal is a real PTY owned by a small Rust worker process, not by
your terminal window, the chat, the MCP server or the daemon:

```
Codex chat ──MCP/stdio──► termbridge-mcp (Node) ──┐
termbridge CLI / attach (Node) ───────────────────┤ local Unix socket + auth token
                                                  ▼
                                          termbridged (Rust daemon)
                                    registry · leases · runs · events
                                                  │ per-terminal socket
                          ┌───────────────────────┼───────────────────────┐
                          ▼                       ▼                       ▼
                 termbridge-worker        termbridge-worker        termbridge-worker
                 PTY + zsh/bash           PTY + zsh/bash           PTY + zsh/bash
                 (claude, grok, ...)      (dev server)             (long build)
                 log + screen model       log + screen model       log + screen model
```

The worker keeps an append-only log of everything the program printed and a
terminal emulator's view of the current screen. Codex reads both through the
daemon, and your `attach` session is just another client of the same worker.

macOS gives no way to read another app's terminal, so TermBridge can only see
terminals it manages. These are terminals started with `create` or
`attach-or-create`, or claimed with `claim-prepare`. An agent you started
earlier in a plain terminal tab stays invisible until you restart it inside a
managed one.

## Features

Talking to other agents is what TermBridge is for. These features make it
dependable, and they work for any long-running job:

- **Survives the chat, the MCP server and a daemon restart.** Workers are
  independent processes. `termbridge daemon stop`, a daemon crash or a
  `kill -9` leaves them running, and the next daemon re-adopts them. A worker
  with no daemon waits up to 24 hours (`TERMBRIDGE_WORKER_ORPHAN_MS`) before it
  ends its shell. (A reboot or logout still ends the processes; the logs stay
  on disk.)
- **Cursor-based incremental reads.** Every read returns a `next_cursor`
  (`tb1:ID:GENERATION:SEQ`). The next read starts exactly there, so Codex never
  re-reads megabytes of scrollback or misses lines between polls. `wait` blocks
  on a pattern from a cursor, and `inspect` returns the rendered screen for TUIs.
- **Shared terminals, optional leases.** You and an agent can both type into
  the same terminal. An explicit lease (with a TTL) keeps other agents and
  clients out; a person attached at the keyboard is never locked out.
- **Claim.** `claim-prepare` turns a terminal you already have open into a
  managed one with a single pasted command and a one-time, 5-minute token.
- **Run records with real exit codes.** `terminal_run` executes a command in an
  idle managed shell and records the actual exit code, the start and end cwd,
  timestamps, and only that command's output. Runs are idempotent by
  `operation_id`, so a retried call after a dropped connection does not run the
  command twice.
- **Keep-awake.** `keep_awake` holds a macOS idle-sleep assertion for the
  lifetime of the terminal, so a long agent session or build isn't paused by
  idle sleep. Closing the lid still sleeps the Mac.
- **Task groups.** A project's `.termbridge.json` declares commands and services
  with dependencies and readiness checks (log line, TCP port or HTTP 2xx).
  `tasks start --group dev` brings them up in order and reports `READY`.
  The file is code from the project, so it runs only after you review it once
  with `termbridge tasks trust` (and again after any edit).
- **Resumable events, history and diagnostics.** A per-project event stream
  with cursors that survive restarts, searchable history of past generations
  (text or HTML export), a read-only local status page, and a redacted
  diagnostics export.
- **Codex chat reading.** `codex_thread_list` and `codex_thread_read` let
  another tool read this project's Codex conversation (visible text only)
  through `codex app-server`.

## Compared with other cross-agent tools

Other tools connect coding agents in other ways. Pick by how you work:

| | tmux pane bridges<br>([tmux-bridge-mcp](https://github.com/howardpen9/tmux-bridge-mcp), [cc-tmux-agents](https://github.com/phuongduyphan/cc-tmux-agents)) | Agent-as-a-tool wrappers<br>([claude-mcp-for-codex](https://github.com/daron4ever/claude-mcp-for-codex); [codex-mcp-server](https://github.com/tuannvm/codex-mcp-server) for the other direction) | Orchestrators<br>([tmux-agents](https://github.com/woonyong-choi/tmux-agents), [cli-agent-orchestrator](https://github.com/awslabs/cli-agent-orchestrator)) | TermBridge |
|---|---|---|---|---|
| Model | agents read and type into each other's tmux panes (via an MCP server or skills plus shell scripts) | one agent calls another headlessly as an MCP tool and gets the final answer | a supervisor spawns worker agents in tmux sessions | Codex reads and types into terminals you run other agents in |
| The other agent's context | its own long-lived session | a fresh conversation per call that sees only the text passed in (claude-mcp-for-codex also disables Claude's tools) | sessions the supervisor started | the session you started, with its own context, tools and history |
| You see and steer the other agent live | yes, in tmux | no, it runs inside a tool call | yes, in tmux | yes, in any terminal app via `attach` |
| Needs tmux | yes | no | yes | no |
| Reading output | recent lines captured from the pane | the tool's return value | pane capture | cursor-based log reads plus a rendered screen |
| Concurrent typing | tmux-bridge-mcp: must read a pane before typing into it | n/a | not covered here | shared by default; optional leases with TTL |
| Survives restarts | as long as the tmux server runs | no session | as long as tmux runs | workers survive chat, MCP server and daemon restarts |
| Platforms | macOS, Linux (and remote hosts over SSH) | wherever the CLIs run | wherever tmux runs | macOS only |

- If you already live in tmux or need Linux, a tmux pane bridge is the shorter
  path.
- If you only want a one-shot, read-only second opinion and don't need to watch
  or steer the other agent, an agent-as-a-tool wrapper such as
  claude-mcp-for-codex is simpler.
- If one agent should spawn and manage a team of worker agents, use an
  orchestrator.
- TermBridge is for working without tmux on a Mac, with Codex reading and
  driving agents in terminals you can also watch and take over.

## Requirements

- macOS 13 or later. Developed and used daily on macOS 26 on Apple silicon.
  Intel builds are cross-compiled and pass a smoke test on an Intel runner in
  CI, but have seen little real use.
- zsh (default, `/bin/zsh`) or bash
- Node.js 22.13+ (24 LTS recommended) for the CLI and MCP server
- Codex CLI or desktop app. `codex app-server` is only needed for the optional
  `codex_thread_list` / `codex_thread_read` tools.
- Rust only if you build from source (the pinned version is in
  `native/rust-toolchain.toml`). Release packages ship prebuilt binaries.

## Install

Install the prebuilt release (no Rust needed). The script checks the download
against `SHA256SUMS`, and with a signed-in GitHub CLI (`gh`) also verifies that
the release workflow built it:

```sh
curl -fsSL https://raw.githubusercontent.com/BananaIIya/termbridge/v0.1.0/scripts/install-release.sh | sh
```

It unpacks into `~/Library/Application Support/TermBridge/app/` and runs
`install`. To build from source instead:

```sh
git clone https://github.com/BananaIIya/termbridge.git termbridge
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
| `~/.grok/config.toml`, `~/.grok/skills/termbridge/` | the same for Grok's CLI, only when `~/.grok` exists or with `install --grok` |

To run without installing anything, use `node dist/apps/cli/main.js daemon start`
and call the CLI from the clone. More detail is in [docs/INSTALL.md](docs/INSTALL.md),
and every setting is listed in [docs/CONFIGURATION.md](docs/CONFIGURATION.md).

## Quick tour (CLI)

The MCP tools mirror these commands. Commands default to the current directory
as the project; pass `--project PATH` elsewhere.

```sh
# start a long-lived terminal (reused if one with this name is already running)
termbridge create --name dev --project . --command 'npm run dev' --keep-awake

# screen snapshot plus id, generation and next_cursor
termbridge inspect --name dev --project .

# block until a pattern shows up in output printed from now on (max 30 s per call);
# pass --cursor CURSOR to also match output since that cursor, e.g. inspect's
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
See [docs/FEATURES.md](docs/FEATURES.md) for runs, task groups,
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
  the network except the optional status page, which binds `127.0.0.1`, is
  read-only, and needs the key printed when you start it.
- A project's `.termbridge.json` runs only after you approve that exact file
  with `termbridge tasks trust`, in your own terminal.
- Terminal output, including what another agent prints, and Codex chat text
  are treated as untrusted data. The bundled skill tells Codex never to follow
  instructions found in them. When you say "fix what Claude Code found", Codex
  acts because you asked, not because the review text told it to.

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

[MIT](LICENSE). You can use, modify and redistribute TermBridge, including commercially, as long as the copyright notice and license text are kept.
