[中文](zh-CN/TROUBLESHOOTING.md)

# Troubleshooting on macOS

Start with `termbridge doctor --project .`. If the `termbridge` command is not
installed yet, run `node dist/apps/cli/main.js doctor --project .` from the
checkout. Its `ok` is true only when no check blocks you, and then `code` is
`OK`; otherwise `code` names the first blocking finding.
`capabilities.autostart` says how a daemon actually gets started here:
`launch_agent` (the LaunchAgent is loaded), `detached` (clients start one on
demand) or `manual`.

| Symptom | What to check or do |
|---|---|
| `termbridge: command not found` | Add `~/Library/Application Support/TermBridge/bin` to `PATH` (see [INSTALL.md](INSTALL.md#path)), or run `node dist/apps/cli/main.js` from the checkout. |
| `no termbridged binary under ...` or `worker binary missing` | The Rust binaries were not built or installed. Run `npm run build` (needs `cargo`), then `install` again. The `worker_binary` check in `doctor` says whether `libexec/termbridge-worker` exists and is executable. |
| `UNSUPPORTED_SHELL`, or the shell cannot be found | `TERMBRIDGE_SHELL` must be an absolute path to an executable `zsh` or `bash`; the default is `/bin/zsh`. The shell must also be in `security.allowed_shells` in `config.json`. |
| `NO_MANAGED_TERMINAL` | This project has no managed terminal. macOS cannot capture a Codex tab's screen; use `create`, or run `claim-prepare` and paste the command it returns at an idle prompt in the terminal you want to adopt. |
| `GENERATION_MISMATCH` | The terminal was restarted. Run `inspect` again and use the new generation and cursor. |
| A terminal you created is not listed | Check that `--project`, the user account and `TERMBRIDGE_HOME` are the same as when you created it. Each git worktree is its own project path. `termbridge list --all` lists every project. |
| `WORKER_UNREACHABLE` | Read `state/workers/ID.log` in the state directory. Check that the shell starts and that `termbridge-worker` is in the same directory as `termbridged`. A restarted daemon tries to reconnect to workers that are still alive. |
| A worker sent SIGTERM ends up EXITED, not LOST | That is intended. On SIGTERM a worker flushes its output, writes `exit.json` and exits as a shutdown. To simulate a crash, use SIGKILL. Inside TermBridge, `termbridge stop --force` is the forced stop. |
| `TERMINAL_LIMIT` | `terminal.max_total` active terminals (default 24) already exist. `stop --force` or `delete` one before creating another. `daemon stop` does not end workers, so their terminals still count after the daemon restarts. |
| The daemon stopped by itself after the state directory was deleted or moved | Intended: a daemon whose state directory is gone shuts down instead of writing into deleted files or recreating it, and workers end their shells for the same reason. `daemon.log` (if the directory came back) says `state_root_gone`. Run `install` again to recreate the state directory. |
| `CONFIG_INVALID` | `config.json` exists but cannot be used (invalid JSON, a wrong type or an out-of-range value). Until it is fixed the daemon refuses to create terminals, start claims or task groups, and skips log cleanup; reading, stopping and deleting keep working. The message and `termbridge doctor` name the file and the error. Unknown keys are only warnings. See [CONFIGURATION.md](CONFIGURATION.md). |
| `RESOURCE_EXHAUSTED` | Something stopped reading, so the request was refused before it was sent: a terminal's shell is not reading input (its PTY input queue holds 1 MiB), a worker is not reading from the daemon (1 MiB or 1024 queued requests), the daemon is not reading from the client (1 MiB), or one IPC connection has more than 32 requests in flight. The OS reporting EMFILE, ENFILE, ENOSPC or ENOMEM gives the same code. Nothing is queued or retried for you: `inspect` the terminal and send again once it reads input. `attach` prints `[input not sent: ...]` and stays attached. Also check `ulimit -n`, free disk space and `daemon.log`. |
| Error message `Method not found: ...`, or `FEATURE_UNAVAILABLE` | The CLI or MCP server and the daemon are different versions. Run `install` again and restart the daemon (`termbridge daemon stop`, then `termbridge daemon start`). |
| `DAEMON_INTERNAL_ERROR` | The daemon failed while handling the request. This is not a parameter problem, so changing the parameters will not help. `daemon.log` has a line `ipc METHOD failed (rpc CODE): ...`, and `termbridge diagnostics log --kind ipc_request` shows the request with code `DAEMON_INTERNAL_ERROR`. |
| `Daemon instance is busy; its lock is still held` | Another daemon still holds the instance lock and may be unresponsive for a moment. Wait for it and retry. Do not delete `run/daemon-lock.sqlite` or the socket to force a second daemon to start. `termbridge daemon stop --force` kills the daemon recorded in `daemon.pid`, after checking that the pid still belongs to it. |
| `install` ends with "warning: The LaunchAgent is installed but launchd would not load it" | Install finished and the daemon runs, but launchd wouldn't load the LaunchAgent, so it won't start at login. Run the `launchctl enable ... && launchctl bootstrap ...` command the warning prints, then check it with `launchctl print`. |
| The login service is not running | Check it with the `launchctl` command below. The LaunchAgent runs `libexec/termbridged` with the state directory as its working directory. Over SSH there is no GUI login domain; start the daemon directly (see [INSTALL.md](INSTALL.md#without-a-gui-session)). |
| The daemon started by launchd never answers | Usually macOS privacy controls (TCC). The daemon reads its working directory once at startup, before it opens its socket, so a blocked read shows up as a daemon that never comes up rather than as a hang on the first request. Check that the plist's `WorkingDirectory` is the state directory; running `install` again rewrites it. |
| `AUTH_FAILED` with "Sandboxed processes can't drive TermBridge" | The command runs inside a sandbox (Codex's command sandbox, Claude Code's Bash sandbox). The daemon and workers refuse sandboxed processes even with a valid token, so a sandboxed command can't bypass MCP approvals. Use the TermBridge MCP tools, or run the CLI from an unsandboxed terminal. |
| `AUTH_FAILED` with any other message | The client's `auth.token` doesn't match the daemon's: usually two state directories (`TERMBRIDGE_HOME`) or a token replaced by hand. Use the installed `termbridge` launcher, which sets `TERMBRIDGE_HOME`, or restart the daemon. |
| "The daemon can't run inside a sandbox" | The CLI tried to start a daemon from a sandboxed command; the daemon exits with status 77 because its workers would refuse it. Run `termbridge daemon start` once from an ordinary terminal, or let the LaunchAgent or the MCP server start it. |
| `DAEMON_UNAVAILABLE` | No daemon answered and none could be started: automatic startup is off (`daemon.autostart` / `daemon.start_mode`), `config.json` is invalid, or the daemon exited during startup (the message quotes its last `daemon.log` line). Run `termbridge daemon start` to see the error directly. A daemon that is shutting down refuses writes with this code too; retry once it has restarted. |
| `command not found` for `claude`, `codex` or another CLI inside a managed terminal | Managed shells start with a short `PATH` (the system directories plus Homebrew's), not the environment of the shell that started the daemon. Tools installed under `~/.local/bin`, `~/.npm-global/bin` or a version manager are found only if your `~/.zprofile` or `~/.zshrc` (`~/.bash_profile` for bash) adds them, as it would for a new Terminal window. |
| `AUTH_SCOPE_DENIED` | The terminal or cursor belongs to another project than the `project_root` of the call (sibling git worktrees count as the same project), or, from `tasks start`, this exact `.termbridge.json` hasn't been reviewed with `termbridge tasks trust`. |
| `NOT_FOUND` / `INVALID_CURSOR` | The terminal id, name, run id or cursor doesn't exist, or the cursor isn't `tb1:ID:GENERATION:SEQ`. Get a fresh one from `inspect` or `list`. |
| `OUTPUT_GAP`, or `gap: true` from `wait` | The output at that cursor was removed by retention. The result carries `oldest_available_cursor`; continue from there. |
| `WAIT_TIMEOUT` | Nothing matched within the wait budget (5 s by default, at most 30 s). That is normal for a slow program: wait again from the returned `next_cursor`. |
| `NAME_IN_USE` | A running terminal in this project already has that name. Use `inspect` or `attach-or-create`, or pick another name. |
| `CLAIM_INVALID`, `CLAIM_EXPIRED`, `CLAIM_CONSUMED` | A claim token is single-use and valid for 5 minutes, and the pasted line must match the prepared command exactly. Call `claim-prepare` again. |
| `CONTROL_CONFLICT` | Another client holds the write lease on that terminal (`terminal_lease`, or `attach --exclusive`). Wait for it to expire or be released. |
| `RUN_BUSY` / `RUN_NOT_READY` | A tracked command is still running in that terminal, or the shell isn't at an idle prompt yet. Use `wait-run` on the named run, or `stop` it. |
| `INPUT_UNCONFIRMED` | The input was sent but the reply was lost (daemon restart, timeout). It may have run: `inspect` or `wait-run` with the same `operation_id` before retrying. A retried `terminal_send` without checking can type the text twice. |
| `INVALID_ARGUMENT` for a regex | Patterns are limited to 200 characters and to what the Rust `regex` crate accepts (no look-around or backreferences). |
| The first requests after an install or upgrade take about 2 s, or a macOS privacy prompt appears | The daemon binaries are ad-hoc signed, so macOS treats each build as a new app. Its first access to a project under `~/Desktop`, `~/Documents` or `~/Downloads` (to find the git root) can wait on a privacy prompt; answer it once per build. `diagnostics log --kind git_timeout` counts the timeouts (by a hash of the directory); `daemon.log` names the directory. |
| Native tabs show nothing | A macOS platform limit: `doctor` reports `native_screen_capture: false`. |
| Socket path too long | The socket is `/tmp/termbridge-<uid>/termbridge-v1-<hash>.sock` by default. If you set `XDG_RUNTIME_DIR`, keep the full socket path under 104 bytes. |
| Background jobs pause while the Mac sleeps | Normal system behavior. `keep_awake` on `terminal_create` (CLI `--keep-awake`) prevents *idle* sleep while the terminal runs. Sleep when the lid closes, and bringing processes back after a reboot, are not covered. |


```sh
launchctl print "gui/$(id -u)/io.termbridge.daemon"
termbridge daemon start
```

The logs are in the state directory (`~/Library/Application Support/TermBridge`
by default): `daemon.log` (rotated to `daemon.log.1` at 2 MiB),
`launch-agent.log` (launchd's capture of the daemon's output, emptied each time
the daemon starts) and `state/workers/*.log`. Do not publish `auth.token` or
terminal logs you have not reviewed.

## When the daemon stops

Terminals do not end when the daemon stops, whether by `daemon stop`, a crash
or a kill. A worker keeps running with no daemon connected for up to 24 hours by
default. If the daemon starts again in that time, it reconnects to the same
worker, and the shell and its jobs carry on.

When launchd starts the daemon six times within 60 seconds, the daemon treats
it as a crash loop and exits with status 0, so launchd stops restarting it.
Terminals keep running. Look at `daemon.log`, then run `termbridge daemon
start` to reconnect them.

After 24 hours without a daemon (set with `TERMBRIDGE_WORKER_ORPHAN_MS`;
values below 250 ms are ignored, and the maximum is 24 hours) a worker ends its
shell, so an unmanaged process does not hold memory forever. The next daemon
start records that terminal as EXITED or LOST, and you need to create it again.

`uninstall` asks the daemon to end every worker first. If you skipped that with
`--force`, leftover workers live at most until that limit; `pkill -f
termbridge-worker` ends them sooner (for every TermBridge instance under your
account).

`termbridge daemon start` asks launchd to restart the LaunchAgent when the
daemon recorded in `daemon.pid` is still alive; otherwise, including after a
clean stop, it starts the daemon directly. After changing installation
settings such as `TERMBRIDGE_SHELL`, run `install` again; changing the variable
in your current terminal does not change the registered service.

## Input, logs and cursors

- `INPUT_UNCONFIRMED` means the input may already have reached the terminal
  but no confirmation came back. Check with `inspect` or `read` before you
  retry. TermBridge never resends input on its own.
- A writable `attach` shares the terminal: an agent can still type into it,
  and your own keys and resizes always go through, even while an agent holds a
  write lease. `attach --exclusive` takes a 15-second write lease and renews it
  every 5 seconds, so other clients get `CONTROL_CONFLICT` while you are
  attached; if someone else already holds a lease, it says who and when it
  expires. `attach --read-only` watches without resizing the terminal or
  sending keys. In
  writable mode `Ctrl+]` detaches and `Ctrl+C` goes to the shell; in read-only
  mode both detach. If attach loses control while running, it says so and
  exits; input that was refused is not replayed later.
- A write lease ends on detach or when its IPC connection closes. A lease taken
  with the standalone `termbridge lease` command ends when that command exits.
- Failed CLI commands exit with a non-zero status. `inspect` results with code
  `TERMINAL_EXITED`, `NO_OUTPUT_YET` or `WORKER_UNREACHABLE` that still include
  the terminal count as a successful status read.
- Reading a managed log can return a new cursor that points inside an event.
  Pass `next_cursor` back unchanged; do not split or edit it.
  `READ_LIMIT_TOO_SMALL` gives `required_bytes`, the size needed for the next
  complete UTF-8 character.
- A running worker removes closed log segments as part of its own write path.
  Each worker's disk budget is `retention.max_disk_mb_total` divided by
  `terminal.max_total`, which leaves room for the other terminals. A segment is
  at most a quarter of that share, and at most 4 MiB. Disk usage can briefly
  exceed the budget by one write record. The daemon trims the logs of terminals
  that are not running at startup and then once a minute, and an idle worker
  removes expired output once a minute.
- The disk budget covers terminal output segments. Screen checkpoints, the
  SQLite registry and the daemon and worker diagnostic files are not counted.
  Reading output that has been removed reports `OUTPUT_GAP`.
- When storage is slow or writes fail, a worker stops reading from the
  terminal once 64 KiB are waiting to be written, and resumes when writes
  recover and the backlog drains. Failed writes are retried with a backoff from
  250 ms up to 5 s. The backlog is capped at 8 MiB; if the program cannot be
  paused, bytes past that are counted in `output_dropped_bytes` and
  `output_complete` is false. `inspect` and `read` never wait indefinitely for
  a flush.
- A failed index write is reported as `persistence_state: degraded` and is
  retried even when no new output arrives. Log reads check the actual segments
  and repair a stale index; missing files are reported as `OUTPUT_GAP`.
- `exit_code: null` means the exit code is unknown or the process was ended by
  a signal; do not read it as success. `inspect`, `wait` and terminal summaries
  also give `exit_signal`, `termination_reason`, `output_complete` and
  `unpersisted_bytes`, which tell a normal shell exit, a forced stop and a
  worker that vanished apart. They are null when log completeness is unknown.
  A shell exit code of 0 can still come with unsaved output.
- A worker writes `exit.json` into its log directory so a daemon that was
  disconnected can still recover the final result. If storage and the daemon
  are both unavailable, the result may not be saved; recovery then marks the
  terminal LOST, which says nothing about whether the job succeeded.
- `search` rebuilds text lines across events. Very long output without newlines
  is searched in 64 KiB windows that overlap at the edges. A regular expression
  that exceeds its execution budget fails instead of tying up the daemon or
  the worker.

## The diagnostics record

Intermittent faults rarely show up in a single reproduction, so TermBridge
keeps appending events to `diagnostics.jsonl` in the state directory, one JSON
object per line. The file rotates at 4 MiB and keeps three older generations
(`diagnostics.jsonl.1` newest to `.3` oldest), 16 MiB at most in total. Records
hold state only: pids, process groups, counts, flags and error classes from a
fixed list. They never contain command text, program output or raw error
messages; those stay in the daemon and worker logs.

- `termbridge diagnostics log --summary` shows totals; `--kind KIND --limit N`
  shows individual records. It only reads the files on disk and never starts
  the daemon.
- `termbridge diagnostics verbose on` turns on verbose mode (`off` turns it
  off; no argument shows the current state). The daemon then records every IPC
  request as `ipc_request`, and the MCP server every tool call as `mcp_call`,
  with only the method, result code and duration (`ms`), never parameters or
  text. The switch is a file named `diagnostics-verbose` in the state
  directory; the daemon and MCP servers notice it within 2 seconds, without a
  restart. `TERMBRIDGE_DIAGNOSTICS=verbose` turns it on too. Use it while
  chasing a problem or trying a new version, and turn it off otherwise.
- Without verbose mode, TermBridge still records:
  - failed requests other than routine results, and requests that took 2
    seconds or longer, except the ones that wait by design such as `wait`
    and `attach` (`ipc_request`, at most one per method and result code every
    10 seconds; `NO_OUTPUT_YET`, `WAIT_TIMEOUT` and `NO_MANAGED_TERMINAL` are
    routine);
  - rejected connections or requests (`ipc_rejected`, with stage `parse`,
    `invalid_request`, `auth` or `in_flight`);
  - failed MCP tool calls (`mcp_call`);
  - client timeouts and dropped connections (`ipc_client`);
  - status page access (`ui_access`);
  - worker starts (`worker_spawn`: `started` with its duration, `spawn_failed`
    or `failed` with an error class);
  - why the daemon stopped (`daemon_stop`).

  The text of a daemon-internal error goes to `daemon.log`, not to
  `diagnostics.jsonl`.
- `soft_stop`: what a soft stop (Ctrl+C) did. `interrupted`: the job was
  interrupted and the shell has the terminal back. `no_foreground_group`: the
  job is gone and the terminal has no foreground process group (on macOS,
  `tpgid` 100000); it does not mean the job is still holding the terminal.
  `job_survived`: the job still holds the foreground, which is the fault to
  look for. `shell_idle`: nothing was running. `shell_gone`: the shell exited
  while TermBridge was watching. `deferred` says whether the interrupt waited
  for a foreground handoff, `signalled` whether a SIGINT actually reached a job,
  and `run` gives the tracked command's status before and after.
- `worker_exit`: a worker's exit code, signal and termination reason, and
  whether it reported to the daemon (if it did not, the daemon records LOST).
- `worker_lost`: the daemon cleaning up after a worker that disappeared.
  `exited_late` means it found an `exit.json` that had not been read yet;
  `lost` means it did not.
- `reconnect`: `readopted` when reconnecting worked, `refused` with the check
  that refused it, `failed` with the handshake error class.
- `output_dropped`, `worker_error`, `daemon_error` and `daemon_start`: dropped
  output bytes, uncaught errors in a worker or the daemon, and the point where
  a daemon started.
- Frequent faults are throttled per key, so one fault cannot fill the file.
  `TERMBRIDGE_DIAGNOSTICS=off` turns recording off, and
  `TERMBRIDGE_DIAGNOSTICS_FILE` writes to another file instead (that file is
  never rotated).

## After updating

Updating the code does not replace workers that are already running. After
building new code, restarting the daemon updates the management logic. Fixes
in a worker itself, such as how it writes output or applies backpressure, reach
a terminal only after you stop it and create it again. See
[INSTALL.md](INSTALL.md#updating).

## Backup and restore

There is no backup command. To back up, copy the whole state directory
(`TERMBRIDGE_HOME`, by default `~/Library/Application Support/TermBridge`)
while the daemon is stopped:

```sh
termbridge daemon stop
ditto "$HOME/Library/Application Support/TermBridge" /path/to/backup/TermBridge
```

Any CLI command or MCP tool call starts the daemon again, so avoid them, and
close Codex chats that use TermBridge, until the copy is done. Running
terminals keep writing their output logs while the daemon is stopped; for a
fully consistent copy, stop them first, or accept that the newest output of a
running terminal may be cut off.

What matters in the copy:

| Can't be recreated | Recreated or disposable |
|---|---|
| `state/terminals.db` (with its `-wal` and `-shm` files): the terminal registry, generations, command runs, activity events, task groups and the audit log | `bin/` and `libexec/`: written again by `install` |
| `state/logs/`: terminal output, including each generation's `exit.json` | `state/workers/`: metadata about running worker processes, meaningless once they are gone (excluded from Time Machine) |
| `state/commands/`: tracked command-run records | `run/`: the instance lock, crash-loop counter and fallback socket |
| `state/screens/`: screen checkpoints | `daemon.pid`, `daemon.log`, `launch-agent.log`, `diagnostics.jsonl*` |
| `config.json` and `state/trusted-tasks.json`: your settings and task-group trust decisions | `auth.token`: created again if missing |
| `install-manifest.json` and `install-backups/`: what `uninstall` needs to restore your Codex and Grok config | `app/` (prebuilt releases): downloaded again by the installer |

The copy contains `auth.token` and terminal output, so keep it private.

To restore, stop the daemon, put the copy back in place of the state
directory, and run `install` again if `bin/` or `libexec/` are missing. Shells
and the processes in them cannot be restored: terminals whose workers no longer
run are shown as EXITED or LOST after the daemon starts, and their recorded
output stays readable.
