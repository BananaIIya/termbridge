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
