# Changelog

All notable changes to TermBridge are recorded here. Versions follow
[Semantic Versioning](https://semver.org/). `scripts/check-version.mjs` requires
a section for the version in `package.json` before a release can be packaged.

## 0.1.0 - Unreleased

First public release. macOS only, zsh and bash only.

- Codex can read and type into managed terminals over MCP, including terminals
  running other agent CLIs such as Claude Code or Grok: rendered-screen
  `terminal_inspect`, cursor-based `terminal_read`, `terminal_wait` on a
  pattern, and `terminal_send`.
- `claim-prepare` turns a terminal you already have open into a managed one
  with a one-time, five-minute token.
- Each terminal is a PTY owned by a Rust worker process. Workers survive the
  chat, the MCP server, `daemon stop`, a daemon crash and `kill -9` of the
  daemon. Without a daemon a worker waits up to 24 hours for one to re-adopt it.
- Write leases with a TTL, so Codex and you do not type over each other.
- `terminal_run` records a command's real exit code, cwd and output, and is
  idempotent by `operation_id`.
- Project task groups from `.termbridge.json` with dependencies and readiness
  checks.
- Resumable per-project events, searchable history of past generations, a
  read-only local status page, and a redacted diagnostics export.
- `keep_awake` holds an idle-sleep assertion for the lifetime of a terminal.
- `codex_thread_list` and `codex_thread_read` read this project's Codex
  conversation through `codex app-server`.
- `install` registers a LaunchAgent and the Codex and Grok MCP entries and
  skills; `uninstall` restores what it changed and keeps your later edits.

### Security

- A project's `.termbridge.json` task group starts only after you review that
  exact file with `termbridge tasks trust`; any edit needs a new review, and a
  model cannot approve it through MCP.
- A claim that starts a command shows the command and its cwd, and asks before
  running it.
- The local status page (`termbridge ui`) needs the per-run key in the URL it
  prints.
- A daemon started on demand passes only a short allowlist of environment
  variables to managed shells, the same as the LaunchAgent, so a key exported
  in one shell does not reach every terminal.
- The Codex binary for the thread tools is looked up only in absolute `PATH`
  entries.
- Deleting a terminal never follows symlinks out of the state directory.
- A `config.json` symlink whose target is missing fails closed like any other
  invalid config instead of selecting the defaults.

### Reliability

- Workers wait up to 24 hours for a daemon to re-adopt them, so terminals
  survive a daemon crash or crash loop until the next `daemon start`.
- Background re-adoption backs off up to 5 minutes and stops retrying a
  terminal whose worker is gone, instead of retrying every 3 seconds forever.
- History reads, offline search and log readiness checks run off the daemon's
  main loop.
- A forced stop also ends jobs that left the shell's process tree.
- Every IPC reply shares one backlog cap, and a client that stops reading is
  cut off after 1 MiB of unread replies.
- On an orderly shutdown, the shell's hangup exit is recorded as exit 0 (the
  raw status stays in `raw_exit_code` / `raw_exit_signal`).
- `daemon stop`, SIGTERM and SIGINT work while a freshly started daemon is
  still reconnecting to workers, and keep or end the workers as asked.
- Input for a terminal whose program has stopped reading is bounded at every
  hop: 1 MiB in the client, 1 MiB or 1024 messages per worker in the daemon,
  1 MiB in the worker. Input that does not fit returns `RESOURCE_EXHAUSTED`
  and was not sent; only `INPUT_UNCONFIRMED` means it may have been typed.
  `attach` reports refused keystrokes instead of dropping them silently.
- A worker stopped on a slow disk still writes its last output and exit file.
- One terminal held up by a forced stop no longer delays the heartbeat of the
  others.
- `inspect`'s screen leaves out the lines the worker types into the shell to
  load its integration and start tracked runs.
- `diagnostics.jsonl` records failed and slow requests, rejected connections
  and worker spawns, rotates at 4 MiB and keeps three older files;
  `termbridge diagnostics verbose on` records every request.

### Install and packaging

- Prebuilt arm64 and x64 tarballs with `SHA256SUMS`, build provenance
  attestations and a `THIRD_PARTY_LICENSES` file, plus
  `scripts/install-release.sh` to install them without Rust.
- `daemon.autostart: false` and `daemon.start_mode: "manual"` stop the CLI and
  MCP server from starting a daemon on their own.
- `install` keeps an explicit `security.allowed_shells: []`, backs up the
  binaries as files instead of inlining them, and keeps the newest two
  backups. `uninstall --purge` refuses `/`, a home directory, the current
  directory and anything that is not a TermBridge state directory.
- Documentation in English with a full Chinese README and shorter Chinese
  summaries of the guides in `docs/zh-CN/`, a configuration reference in
  `docs/CONFIGURATION.md`, and an error-code table in
  `docs/TROUBLESHOOTING.md`.

### Known issues

- Retrying `terminal_send` after `INPUT_UNCONFIRMED` without checking first can
  type the text twice; sends have no idempotency key yet (`terminal_run` does,
  through `operation_id`).
- The journal is written through the OS page cache and is not fsynced on a
  timer, so output from the last moments before a power loss or kernel panic
  can be missing. A worker or daemon crash loses nothing.
- Release binaries are ad-hoc signed, not notarized. macOS treats each build as
  a new app, so a privacy prompt for `~/Desktop`, `~/Documents` or
  `~/Downloads` can come back after an upgrade.
- Intel builds pass a smoke test in CI but have seen little real use.
- Reboot or logout ends managed terminals; their logs stay on disk.
