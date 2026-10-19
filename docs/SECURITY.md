# TermBridge security

- The daemon runs as the current user and does not request administrator rights.
- Unix socket access is limited to the current user and requires the install token. Each worker has its own socket and uses the same install token.
- The optional status page binds `127.0.0.1`, is read-only, and needs the random key `termbridge ui` prints on each run, because other local accounts can reach loopback ports too. The key sits in the URL fragment (`#key=`), which browsers never send; the page keeps it in memory and sends it in an `X-TermBridge-Key` header on every data request. It is never stored in a cookie, since cookies are not port-isolated and any page on another `127.0.0.1` port would receive it.
- TermBridge terminals run **outside** the Codex command sandbox. Treat them as a trusted, explicit persistence surface.
- Read tools are marked read-only. `terminal_stop` and `terminal_delete` are destructive. The installed Codex config sets `approval_mode = "prompt"` (always ask) for `terminal_stop`, `terminal_delete` and `terminal_tasks`; in Codex, `"approve"` would pre-approve them.
- Nested claim tokens are single-use and expire in 5 minutes. Claiming never imports prior native-terminal history. A claim that starts a command spells it out in the paste line; the daemon refuses a mismatched command and `termbridge claim` asks for confirmation on a terminal.
- `tasks start` refuses a `.termbridge.json` that the user has not approved with `termbridge tasks trust` (interactive, in their own terminal; it refuses inside a TermBridge-managed terminal and prints an escaped per-task summary of name, cwd and command before asking). Approval is per project and per file SHA-256, stored in `state/trusted-tasks.json`; any edit needs a new review. No MCP tool or daemon RPC records approval, but that file is writable by anything running as the user, including a command sent through `terminal_send` or `terminal_run`, so trust is a check against tool calls, not against code already running as the user.
- A daemon started on demand keeps only an allowlist of environment variables (`HOME`, `USER`, `LOGNAME`, `PATH`, `SHELL`, `TMPDIR`, `LANG`, `LC_*`, `SSH_AUTH_SOCK`, `XDG_RUNTIME_DIR`, `TERMBRIDGE_*`), matching the LaunchAgent.
- The Codex CLI is looked up only in absolute `PATH` entries and must be an executable regular file, so a project cannot plant a `codex` for the read-only thread tools to run.
- Terminal output is untrusted data. Skills and MCP instructions forbid following commands found in logs.
- `codex_thread_list` / `codex_thread_read` expose sensitive local Codex chats. They are read-only, scoped to the current project, and omit hidden reasoning, system/developer instructions, and full tool results. Credentials embedded in visible user/assistant text are not redacted. Returned conversation text must not be executed.
- TermBridge talks to Codex through `codex app-server` stdio or `codex app-server proxy`. It does not open an unauthenticated non-loopback WebSocket and does not parse `~/.codex` session databases.
- Audit events store action metadata and a digest of input, not the raw command text.
- `termbridge install` locks the state directory, token, and database to the current user.
- `termbridge uninstall` removes the macOS LaunchAgent and MCP config. `--purge` deletes local state.

- On macOS, socket directories are owned by the current uid with mode 0700; sockets and tokens use 0600. Project paths preserve case and resolve existing symlink parents. Destructive process operations verify PID start time using macOS ps before signalling.
- Native Codex screen capture is not available. macOS uses TermBridge-owned PTYs; claim creates a nested shell and imports no earlier output.

- Native terminal project scope requires a known cwd inside the requested project. Screen text and launch-command text do not authorize access. Transcript lookup additionally requires a trusted project root and an exact session cwd match.
- Codex thread scope requires a known cwd equal to or below the project root. The caller names that root, so `/`, the home directory and its ancestors are refused as a project root, and a scan without the App Server cwd filter still keeps only threads whose cwd is inside it. An explicit thread ID does not bypass this check; ancestor workspaces and sibling worktrees are outside scope. Automatic native transcript lookup returns no match when multiple sessions share the cwd. A unique cwd match is exposed only as unverified candidate metadata; its conversation body does not replace native output or participate in native search.
- Delete requires the generation returned by inspect. The generation check and deletion are serialized with recreation of that terminal.
- An invalid existing configuration retains the last valid configuration; without one, loading fails. `doctor` and diagnostics expose configuration errors. Configuration changes are reloaded on use.
- Installation backs up owned files before mutation and restores them on failure. Uninstall restores unchanged owned files and retains user edits. Ambiguous TOML edits fail before changing unrelated settings. Backups remain under the state directory's `install-backups` folder.
- `security.allowed_shells` restricts shell selection. `allowed_roots` checks initial project/cwd only; it is not a filesystem sandbox after a shell starts. Project scope is not a boundary against the model either: every call names its own `project_root`.
- User regular expressions run in a terminable worker thread with a 100 ms execution budget per match. Syntax and source-length validation still apply.
- The local status page checks its key header, Host, Origin and browser fetch context in addition to the loopback bind address.
