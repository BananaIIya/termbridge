[中文](zh-CN/FEATURES.md)

# Commands, task groups, events and history

TermBridge runs on macOS with zsh or bash. Use plain `send` or attach for interactive input. Only commands submitted with `run` get a run record.

## Command results and retries

Get the terminal's `id` and current `generation` from `inspect`. Then, at an idle shell prompt:

```sh
termbridge run --project . --id ID --generation 1 \
  --command 'npm run build' --operation-id build-20260909-01 --wait
termbridge wait-run --project . --run-id RUN_ID --timeout 30000
termbridge run-status --project . --run-id RUN_ID
termbridge runs --project . --id ID
```

`run` also accepts `--name NAME` instead of `--id`. Without `--generation`, it uses the terminal's current generation.

A run record holds `run_id`, `operation_id`, the terminal and generation, the command, the status, start and end times, the actual working directory at start and at end (`cwd_start`, `cwd_end`), and the exit code. The working directory comes from shell integration, so a `cd` affects later commands. The shell keeps running after the command finishes. A normal `COMPLETED` waits until the end marker printed in the PTY has reached the log on disk. `end_seq` points at the log record that holds that marker, so the range covers all earlier foreground output. `start_seq` to `end_seq` can still include the prompt or background output written at the same time. It is not an exact slice of the command's own text.

The managed shell prints a dim `$ command` line on screen so a person who is attached can see what runs. The line the worker types to start the run (`. "$__tb_root"/'<id>.run.sh'`), and the one it types once to load the shell integration, are left out of `inspect`'s `screen`; a person who is attached still sees them. That line sits between two OSC markers. Plain output, `search`, `wait` and the `log` readiness check of tasks skip it, so they only match what the command itself prints. Input typed with plain `send` has no such markers, so `wait` refuses a pattern that also matches text sent after its cursor: the echo of that text would match before anything ran. The `output` field returned by `wait_run` is the text between the start marker (after the echoed line) and the end marker. It is the command's own output, keeping the last 8 KiB; `output_truncated` says whether anything was cut. `output_cursor` points at `start_seq`, so you can page through the output from the start.

The `send` reply says whether input was written to the PTY or queued to be written. Neither means the command finished. If the request went out but the reply was lost, you get `INPUT_UNCONFIRMED`. Check the output, or query with the original `operation_id`, before you retry. Pending input is capped at 1 MiB in total. A request over the cap returns `RESOURCE_EXHAUSTED` before anything is written, as does input the daemon or client cannot queue because the worker or daemon has stopped reading. Such input was not sent, unlike `INPUT_UNCONFIRMED`. In live diagnostics, each terminal's `worker.pending_input_bytes` and `worker.input_error` show what happened to queued input later.

Statuses: `QUEUED`, `RUNNING`, `COMPLETED`, `INTERRUPTED`, `REJECTED`, `UNCERTAIN`. For `COMPLETED`, also check `exit_code === 0`. A forced stop or a lost worker can give `INTERRUPTED` with an unknown (`null`) exit code. `UNCERTAIN` means delivery was not confirmed. Keep querying the same record; do not assume the command did not run. A wait timeout only ends the wait. The command keeps running.

- `operation_id` is unique within a project. It is 1 to 128 characters from letters, digits, `.`, `_`, `:` and `-`. Repeating the same arguments returns the existing record and does not send the command again. Reusing it with a different command, terminal or generation returns `OPERATION_CONFLICT`. A `REJECTED` run keeps its ID, so an intentional retry needs a new ID. A `RUN_BUSY` refusal does not keep a record.
- The CLI generates an ID if you omit `--operation-id`, and prints it. Automation should supply its own ID and save it. MCP `terminal_run` requires one. After a disconnect, query with the original ID instead of sending again. This prevents duplicate input. It does not undo side effects the command already caused.
- Each terminal accepts one tracked run at a time. If a run is active, you get `RUN_BUSY`. If the worker cannot confirm an idle prompt (an interactive program is running, there is unsubmitted input, or custom shell setup overrode the integration), you get `RUN_NOT_READY`.
- The daemon saves the run record before it hands the command to the worker. After a daemon restart, the result is recovered from the worker's result file. Nothing is replayed.
- CLI exit status for `run --wait` and `wait-run`: **0** when the command finished with `COMPLETED` and exit code 0, **1** when it failed, was interrupted, or the request failed, **2** when the wait timed out. The command's own exit code is in `run.exit_code` in the JSON. One wait lasts at most 30 seconds. For long jobs, wait again on the same run ID. `run-status` returns at once without waiting.
- If the command puts a child process in the background, the record tracks when the shell command returns, not when the background service ends.

The command text and cwd stay in the local run records until the terminal is deleted without keeping logs. They are never included in the redacted diagnostics bundle. Deleting the records also ends the deduplication of their operation IDs. Run records are not removed by log rotation. Command previews in `runs` and on the diagnostics page are cut at 4,096 characters and marked `command_truncated: true`. Use `run-status` to get the full record.

## Project task groups

Put a `.termbridge.json` file in the project root. The repository ships `.termbridge.example.json`, which never runs by itself. Copy it and change the commands to fit your project.

```json
{
  "version": 1,
  "tasks": {
    "build": { "command": "npm run build", "timeout_ms": 300000 },
    "api": {
      "type": "service",
      "command": "npm run dev",
      "depends_on": ["build"],
      "cwd": ".",
      "env": { "PORT": "3000", "API_TOKEN": { "from_env": "DEV_API_TOKEN" } },
      "ready": { "type": "http", "url": "http://127.0.0.1:3000/health", "timeout_ms": 30000 }
    }
  },
  "groups": { "dev": ["api"] }
}
```

```sh
termbridge tasks plan --project . --group dev
termbridge tasks trust --project .   # review the whole file yourself; any edit needs a new review
termbridge tasks start --project . --group dev --operation-id dev-001 --wait
termbridge tasks status --project . --group-id GROUP_ID
termbridge tasks stop --project . --group-id GROUP_ID
```

`plan` and `start` take either `--group NAME` or `--tasks a,b`, not both. With neither, every task in the file is selected.

Commands in `.termbridge.json` run as you, outside the Codex sandbox. `install` sets `terminal_tasks` to ask for approval on every call, and that Codex prompt shows the group name, not the commands. So `tasks start` refuses a file that has not been reviewed, or that changed after review, with `AUTH_SCOPE_DENIED` and a `trust_command`. Only you can record the review, in an interactive terminal. MCP cannot do it for you. When you run `tasks start` from your own terminal, it shows the review prompt directly.

`plan` validates the file and returns the run order without running anything. Before anything starts, TermBridge checks dependencies, cycles, directories and every environment reference. Dependencies start one at a time in topological order. A shared dependency runs once. Limits:

- At most 30 tasks; at most 30 names per group and per `depends_on` list.
- The file is at most 1 MiB. One command is at most 64 KiB.
- A task or group name is at most 24 characters: letters, digits, `_` and `-`, starting with a letter or digit.
- `cwd` defaults to `.` and must be a directory inside the project. Escaping through a symlink is also refused.
- Tasks cannot set reserved `TERMBRIDGE_*` variables.
- Allowed task keys are `command`, `cwd`, `type`, `depends_on`, `env`, `ready`, `timeout_ms` and `keep_awake`. Unknown keys are rejected.

`env` takes literal strings and `{ "from_env": "NAME" }`. A reference is read from the **daemon's environment when it started**, not from the environment of a later CLI call. If one is missing, the whole group fails before any process starts. The LaunchAgent that `install` writes passes only a short list of variables to the daemon (see [CONFIGURATION.md](CONFIGURATION.md)), so variables from your shell profile are not visible to a daemon started at login. Environment values are not written to the task group record or to the diagnostics bundle. The command itself can still print them. `plan` masks literal values as `<literal>`.

Each task runs in its own new managed terminal named `tg-<first 8 characters of the group ID>-<task>`. A task defaults to `type: "command"`. Tasks that depend on it start after it exits with code 0. `timeout_ms` defaults to 5 minutes and can be at most 1 hour. `ready` is only allowed on `type: "service"`, which supports one readiness check:

| ready.type | Condition | Example |
|---|---|---|
| `log` | The log of that generation contains the literal string | `{"type":"log","pattern":"Listening","timeout_ms":30000}` |
| `port` | A TCP connection to the port on 127.0.0.1 succeeds | `{"type":"port","port":3000}` |
| `http` | A loopback HTTP URL (`localhost`, `127.0.0.1` or `[::1]`, no credentials) returns a full 2xx status line. Redirects are not followed. Each probe has 1 second in total | `{"type":"http","url":"http://127.0.0.1:3000/health"}` |

The service check timeout defaults to 30 seconds and can be at most 5 minutes. Without `ready`, TermBridge only confirms that the command reached `RUNNING`; set a condition for real checks. A port or HTTP check cannot prove the responder is the process just started, so use a dev port nothing else uses. A log match also counts retained terminal output. It is not a long-term health guarantee.

HTTPS readiness is not supported. Plan validation rejects it. Use an HTTP, port or log check instead. The scheduler starts only after the group's first record has been saved. If a later state save fails, the group stops advancing. Status queries keep its control identifiers and show `NEEDS_ATTENTION`. When storage recovers, that state is saved. Tasks are not replayed.

A group of only short commands ends as `COMPLETED`. A group with services ends as `READY` once they are ready; if a service exits later, the group becomes `FAILED`. On a timeout or startup failure, the terminals already created are kept for diagnosis, and tasks that did not start are not run. `tasks stop` force-stops, in reverse order, the original generations this group created. It never stops other terminals. If a generation was replaced, it is not stopped and the group shows `NEEDS_ATTENTION`. A command timeout does not kill the process; stop the group explicitly.

`tasks start --wait` polls until the group leaves `STARTING`, up to `--timeout` (default 30000 ms). It exits **1** for `FAILED` or `NEEDS_ATTENTION` and **2** if the group is still `STARTING`.

Starting a group uses its own group operation ID for deduplication. Reusing an old ID after the selected tasks or the file content changed returns `OPERATION_CONFLICT`. If the daemon restarts while a group is starting or stopping, the group shows `NEEDS_ATTENTION`. Workers already started keep running, and pending commands are not replayed. Check the records, stop the old group, then start a new group with a new ID.

## Resumable events and local notifications

```sh
termbridge events --project .
termbridge events --project . --watch --cursor-file ./events.cursor.json
termbridge events --project . --watch --cursor-file ./events.cursor.json --notify
```

Events include `run.running`, `run.completed`, `run.interrupted`, `run.rejected` and `run.uncertain`; `terminal.*` status changes; `output.ready` (at most once per second per terminal); `storage.degraded` and `storage.healthy`; and `tasks.*` status changes. Events carry metadata only. Read output with the log APIs.

Each project keeps the latest **5,000** events. `next_cursor` resumes across daemon restarts. A cursor only works for the project it came from. If it is too old, the reply has `gap: true` and continues with the events still kept. Consumers should deduplicate by `event_id`. One page holds at most 500 events (default 100); check `has_more` to see if there is more. `--watch` prints JSONL. On first use it starts from now; `--from-start` reads the kept events first. Without `--watch`, a read starts from the beginning or from `--cursor`. The cursor file is updated after output is written, so after a crash the last batch can appear again.

`--notify` (with `--watch`) turns on local macOS notifications for: command completed or interrupted, terminal lost, storage degraded, task group ready or failed. A notification shows the event kind, the terminal or group ID and the exit code. It never includes the command or output. System settings can block notifications. Event records do not depend on delivery. The diagnostics page keeps its own event cursor per project.

## Diagnostics page and export

```sh
termbridge ui --project . --port 17890
termbridge diagnostics --live --project .
termbridge diagnostics --bundle --project .
termbridge diagnostics --output ./termbridge-diagnostics.json --project .
```

`termbridge ui` prints a link of the form `http://127.0.0.1:17890/?k=KEY`. Open that link; the page refuses requests without the key. Do not share it. The port defaults to 17890. The page refreshes every 5 seconds. It shows the build identities the daemon and workers loaded at start, build compatibility, storage state, bytes pending and dropped, reconnect counts, the last reconnect error, command results, task groups, events and past generations.

The build identity is the code each process loaded when it started. If old and new processes are mixed, the page shows `Mixed builds detected`. If a running worker did not report a build, it shows `Some builds unavailable`. Reading old logs does not restart old processes. The page serves read-only local endpoints: loopback only, GET only.

`--output` and the page's **Export diagnostics** button always use the redacted bundle, built from an allowlist of fields. It leaves out commands, terminal output, environment values, personal paths, terminal names, auth data and raw error text. `--output` writes the file with mode 0600 and will not overwrite an existing file unless you pass `--force`. `diagnostics --bundle` prints the same bundle to stdout. `diagnostics` without `--bundle` or `--output` (for example `--live`) shows the full live data, which can include sensitive runtime details.

The local diagnostics log is separate: `termbridge diagnostics log [--summary] [--kind KIND] [--limit N]` reads it from disk and does not need the daemon to be running.

## Past generations and export

```sh
termbridge history list --project . --id ID
termbridge history read --project . --id ID --generation 1
termbridge history search --project . --id ID --generation 1 --query ERROR
termbridge history export --project . --id ID --generation 1 --output run.txt
termbridge history export --project . --id ID --generation 1 --format html --output run.html
```

History reads use their own `tbh1:` cursor and can read old generations. Normal live `tb1:` cursors refuse to cross generations. A read result includes `gap`, `truncated`, `next_cursor` and `done`. Output already removed by log retention cannot be recovered. After `delete --keep-logs`, history stays readable with the original terminal ID. `history read` also takes `--cursor`, `--format plain|ansi|events` and `--max-bytes` (default 32768). `history search` takes `--regex`; a query is at most 4,096 characters.

A delete that does not keep logs clears the initial command and the run records of every generation, and removes the log, screen and command files. Cleanup never follows symlinks inside the state tree to touch outside content. If a parent directory is unsafe or a directory cannot be opened, those files are kept and the reply has `logs_retained: true`. Callers should check that field.

History reads, offline search and log readiness checks share one background disk queue with a concurrency limit. Queue time, index rebuilds and scans all count toward a 5-second request budget. A timeout fails clearly, and the daemon keeps answering other requests.

Live and history paging carry the parser state of an unfinished control sequence into the next page. Plain output does not show OSC title or link payloads. Store `next_cursor` as is and pass it back unchanged. Do not trim its fields.

The CLI export walks the kept log of that generation. Plain text drops ANSI styling; HTML escapes terminal content. The export limit defaults to 50 MiB. Going over it removes the temporary file and fails; raise it with `--max-bytes`. Gaps in the log get a visible marker. An existing file is not overwritten unless you pass `--force`. The page's **Save displayed text** saves only the page or search results shown. Use the CLI for a full export.

## MCP and upgrades

The MCP tools for these features are `terminal_run`, `terminal_wait_run`, `terminal_runs`, `terminal_events`, `terminal_diagnostics`, `terminal_history`, `terminal_history_read`, `terminal_history_search` and `terminal_tasks`. `terminal_tasks` manages task groups with `action: plan/start/status/stop`.

Build with `npm run typecheck && npm run build`. After an update, the daemon and MCP processes must reload to pick up the new build. Running workers are not replaced in place, so existing sessions keep the features of the build they started with. Create a new terminal to use the new build in it. The diagnostics page shows which build each process loaded. On macOS, `install` reloads the LaunchAgent, which restarts the daemon; running terminals and their jobs keep running, and the new daemon re-adopts them.

Check notifications on your own machine. For shell hook behavior, see the [zsh hook documentation](https://zsh.sourceforge.io/Doc/Release/Functions.html).
