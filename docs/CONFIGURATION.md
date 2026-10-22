# Configuration

TermBridge has two places for settings:

- `config.json` in the state directory, for the daemon's limits and policies.
- Environment variables, mostly for choosing the state directory, the shell and
  the binaries.

A project's `.termbridge.json` (task groups) is described in
[FEATURES.md](FEATURES.md#project-task-groups).

## The state directory

Everything TermBridge stores lives under one directory:

- `~/Library/Application Support/TermBridge` by default.
- `$TERMBRIDGE_HOME` when that variable is set. Set it to the same value for
  every CLI call, the MCP server and the daemon, or they will not find each
  other.

`config.json`, `auth.token`, `daemon.log`, `diagnostics.jsonl`, the `state/`
tree (registry, logs, run records) and the installed `bin/` and `libexec/`
all live there.

## config.json

`termbridge install` writes `config.json` with every key set to its current
value (the defaults on a first install). Without the file, the built-in
defaults apply. Edit it with any text editor; it is plain JSON.

```json
{
  "daemon": { "autostart": true, "start_mode": "launch_agent", "ipc": "auto" },
  "retention": { "max_memory_mb_per_terminal": 4, "max_disk_mb_total": 200, "max_age_days": 2 },
  "security": { "allowed_roots": [], "allowed_shells": ["zsh", "bash"] },
  "terminal": { "default_cols": 120, "default_rows": 40, "max_total": 24, "scrollback_lines": 1000, "checkpoint_interval_ms": 2000 }
}
```

You can leave out any section or key; missing ones keep their defaults. Unknown
sections and keys (for example ones a newer version writes) are ignored with a
warning that `termbridge doctor` shows. Invalid JSON, values of the wrong type
and out-of-range values make the file invalid.

### Keys

Numbers outside the allowed range are clamped (or replaced by the default, where
noted) and `termbridge doctor` lists each adjustment under the `configuration`
finding.

| Key | Type | Default | Meaning |
|---|---|---|---|
| `daemon.autostart` | boolean | `true` | Whether the CLI and MCP server start the daemon on demand when it is not running. With `false` they still connect to a running daemon, `termbridge daemon start` still works, and `install` does not register the LaunchAgent (it removes an existing one). |
| `daemon.start_mode` | string | `"launch_agent"` | How an on-demand start happens. `launch_agent`: ask launchd to start the installed LaunchAgent for this state directory, or start a detached daemon if there is none. `detached`: always start a detached daemon process. `manual`: never start one automatically (same effect as `autostart: false`). Any value other than `launch_agent` also makes `install` skip the LaunchAgent. `logon_task` is accepted for compatibility and behaves like `detached` on macOS. |
| `daemon.ipc` | string | `"auto"` | One of `auto`, `pipe`, `socket`. Validated but currently unused: macOS always uses a Unix socket. |
| `retention.max_memory_mb_per_terminal` | number (MiB) | `4` | Size of each terminal's in-memory output tail. Older output is still read from disk. Values below 1 use the default; the maximum is 1024. |
| `retention.max_disk_mb_total` | number (MiB) | `200` | Disk budget for terminal output logs across all terminals. Each terminal gets `max_disk_mb_total / terminal.max_total`, and a log segment is at most a quarter of that share (and at most 4 MiB). Values of 0 or less use the default; the maximum is 1048576 (1 TiB). |
| `retention.max_age_days` | number (days) | `2` | Closed log segments older than this are deleted. Once a deleted terminal has no logs left and no activity for this long, its registry row, run records and worker log are removed too, as are finished task groups (stopped, completed or failed). Rounded down to whole days. Values below 1 use the default; the maximum is 3650. |
| `security.allowed_roots` | array of strings | `[]` | Directories a terminal's project root and working directory must be inside. An empty list allows any directory. A path outside the list fails with `PATH_NOT_ALLOWED`. |
| `security.allowed_shells` | array of strings | `["zsh", "bash"]` | Shell names (the file name of the shell executable, see `TERMBRIDGE_SHELL`) a terminal may run. An empty list refuses every create. Entries must be non-empty strings. |
| `terminal.default_cols` | number | `120` | Width of a new terminal when the caller does not give one. Clamped to 20–400. |
| `terminal.default_rows` | number | `40` | Height of a new terminal when the caller does not give one. Clamped to 5–120. |
| `terminal.max_total` | integer | `24` | Maximum number of active managed terminals. A create beyond it fails with `TERMINAL_LIMIT`. Terminals left running by `daemon stop` still count. A non-integer or a value of 0 or less uses the default; the range is 1–1024. |
| `terminal.scrollback_lines` | integer | `1000` | Scrollback kept by each terminal's screen model. Clamped to 500–20000, and the worker keeps at most 2000 lines. `inspect` returns the newest 50 of them. |
| `terminal.checkpoint_interval_ms` | integer (ms) | `2000` | Minimum time between screen checkpoints written to disk. A final checkpoint is still written when the terminal exits. Clamped to 250–60000. |

### When changes take effect

- The daemon re-reads `config.json` when its modification time changes, at most
  every 2 seconds. You do not need to restart it.
- `security.*`, `terminal.max_total` and `terminal.default_*` apply to the next
  request.
- `retention.max_disk_mb_total` and `retention.max_age_days` reach running
  terminals within a few seconds (the daemon pushes them on its 3-second
  heartbeat) and apply at the next cleanup. A worker with no daemon connected
  keeps the last values it received.
- `retention.max_memory_mb_per_terminal`, `terminal.scrollback_lines` and
  `terminal.checkpoint_interval_ms` apply to terminals created afterwards.
- `daemon.*` is read by the CLI and MCP server each time they need to start a
  daemon, and by `install`.

### An invalid file

If `config.json` cannot be parsed or fails validation, `termbridge doctor`
reports `Invalid TermBridge configuration: ...` under `configuration`, and its
overall result is not ok. A daemon that already loaded a valid file keeps using
that one until the file is fixed. A daemon that has not fails closed instead of
falling back to the defaults, which would drop your `allowed_roots`,
`allowed_shells` and retention settings: creating terminals, claims and task
groups fail with `CONFIG_INVALID`, and log cleanup is skipped, while reading,
stopping and deleting keep working. Only a `config.json` that does not exist
selects the defaults; a symlink whose target is missing counts as invalid. The
CLI and MCP server first connect to an existing daemon without parsing the
file. If no daemon is reachable, they read the file before startup and fail
with that error until it is fixed.

## Environment variables

### For users

| Variable | Default | Meaning |
|---|---|---|
| `TERMBRIDGE_HOME` | `~/Library/Application Support/TermBridge` | The state directory. A non-default value is an isolated instance: it gets its own socket, its own LaunchAgent label (`io.termbridge.daemon.home-<hash>`, with the plist inside the state directory) and, by default, `install` leaves the Codex and Grok config, the skills and the plugin files alone. |
| `TERMBRIDGE_SHELL` | `/bin/zsh` | The shell for new managed terminals. Must be an absolute path whose file name is `zsh` or `bash`, and executable. The shell runs as an interactive login shell. |
| `TERMBRIDGE_ZDOTDIR` | unset | A zsh config directory for managed shells (becomes `ZDOTDIR`). Without it, a `ZDOTDIR` from the environment is kept only when it is inside the state directory. |
| `TERMBRIDGE_WORKER_ORPHAN_MS` | `86400000` (24 h) | How long a worker keeps its shell running with no daemon connected. Values below 250 are ignored; the maximum is 24 hours. |
| `TERMBRIDGE_DIAGNOSTICS` | unset | `off` stops writing `diagnostics.jsonl`. `verbose` also records every IPC request and MCP call (method, result code and duration only), like `termbridge diagnostics verbose on`. |
| `TERMBRIDGE_DIAGNOSTICS_FILE` | `<state>/diagnostics.jsonl` | Write diagnostics records to this file instead. It is not rotated. |
| `TERMBRIDGE_CODEX_BIN` | `codex` on `PATH`, then the npm global install | The Codex CLI used by `codex_thread_list` / `codex_thread_read` and `termbridge codex`. Must be an existing path. |
| `TERMBRIDGE_CODEX_TRANSPORT` | `stdio` | `proxy` talks to Codex through `codex app-server proxy` instead of a private `codex app-server` over stdio. |
| `TERMBRIDGE_CODEX_LOG` | `error` | Log level passed to the Codex app server as `RUST_LOG`. |
| `TERMBRIDGE_NODE` | the first `node` found | The Node.js binary that the installed `termbridge` and `termbridge-mcp` launchers run, if it is executable. The daemon also uses it in the command `claim-prepare` prints when no launcher is installed. |
| `XDG_RUNTIME_DIR` | `/tmp` | Parent of the per-user socket directory `termbridge-<uid>`. Keep the full socket path under 104 bytes. If that directory is unusable (not owned by you, or a symlink), the socket goes in `<state>/run`. |

Variables are read by the process that uses them: shell settings and the orphan
timeout by the worker, which inherits them from the daemon. Set them before the
daemon starts. The LaunchAgent records `TERMBRIDGE_SHELL`, `TERMBRIDGE_ZDOTDIR`,
`TERMBRIDGE_CODEX_BIN`, `TERMBRIDGE_CODEX_TRANSPORT`, `LANG`, `LC_CTYPE` and
`LC_ALL` as they were when you ran `install`; run `install` again after
changing them. A daemon started on demand by the CLI or MCP server gets only a
short list of variables (`HOME`, `USER`, `LOGNAME`, `PATH`, `SHELL`, `TMPDIR`,
`LANG`, `LC_*`, `SSH_AUTH_SOCK`, `XDG_RUNTIME_DIR`, `__CF_USER_TEXT_ENCODING`
and `TERMBRIDGE_*`), so a secret exported in one shell does not reach every
managed terminal. Managed shells read the rest from your rc files.

There is no environment variable for keep-awake; it is the `keep_awake` option
of `create` and `terminal_create`.

### Release installer

`scripts/install-release.sh` reads these:

| Variable | Default | Meaning |
|---|---|---|
| `TERMBRIDGE_VERSION` | `latest` | Release to install, such as `0.1.0`. |
| `TERMBRIDGE_REPO` | `BananaIIya/termbridge` | GitHub repository to download from. |
| `TERMBRIDGE_APP_DIR` | `~/Library/Application Support/TermBridge/app` | Where releases are unpacked. Must be an absolute path, not `/`, `$HOME` or a parent of it, and empty or created by the installer. |

### For development and tests

| Variable | Meaning |
|---|---|
| `TERMBRIDGE_DAEMON_BIN` | Use this `termbridged` instead of the installed or built one. It must be an executable file; there is no fallback. |
| `TERMBRIDGE_WORKER_BIN` | Use this `termbridge-worker` instead of the one next to `termbridged`. |
| `TERMBRIDGE_INSTALL_USER_DOTFILES` | `1` makes `install` with a non-default `TERMBRIDGE_HOME` also write the Codex and Grok config, skills and plugin files. |
| `TERMBRIDGE_LAUNCH_AGENT_LABEL` | Override the LaunchAgent label. The production label `io.termbridge.daemon` is refused for a non-default `TERMBRIDGE_HOME`. |
| `TERMBRIDGE_REPO_ROOT` | The checkout the daemon uses to build the `claim-prepare` command when no launcher is installed. |
| `TERMBRIDGE_CACHE_STATS` | Any non-empty value adds cache counters to `ping`. |
| `TERMBRIDGE_RPC_TRACE` | A file path; the CLI and MCP server append an NDJSON trace of their daemon requests to it. |
| `TERMBRIDGE_SHUTDOWN_HOLD_MS` | Delay (capped at 30 s) between closing the socket and exiting during a daemon shutdown. |
| `TERMBRIDGE_TEST_FAIL_JOURNAL_OPEN` | Test hook that makes a worker fail to open its log. |

TermBridge sets a few variables for its own processes. Do not set them
yourself: `TERMBRIDGE_LAUNCHD`, `TERMBRIDGE_WORKER_BOOT`,
`TERMBRIDGE_WORKER_ID`, `TERMBRIDGE_GENERATION`, `TERMBRIDGE_INTEGRATION`,
`TERMBRIDGE_INITIAL_COMMAND`, `TERMBRIDGE_HISTFILE`, `TERMBRIDGE_ZSH_SHIM`,
`TERMBRIDGE_COMMAND` and `TERMBRIDGE_EXTRA_ENV`. Task groups cannot set
`TERMBRIDGE_*` variables either.
