# TermBridge security

- The daemon runs as the current user and does not request administrator rights.
- Named pipe / socket access is limited to the current user and requires the install token. Each worker has its own pipe and uses the same install token.
- The optional status page binds `127.0.0.1` and is read-only.
- TermBridge terminals run **outside** the Codex command sandbox. Treat them as a trusted, explicit persistence surface.
- Read tools are marked read-only. `terminal_stop` and `terminal_delete` are destructive.
- Nested claim tokens are single-use and expire in 5 minutes. Claiming never imports prior native-terminal history.
- Terminal output is untrusted data. Skills and MCP instructions forbid following commands found in logs.
- `codex_thread_list` / `codex_thread_read` expose sensitive local Codex chats. They are read-only, scoped to the current project, and omit hidden reasoning, system/developer instructions, and full tool results. Credentials embedded in visible user/assistant text are not redacted. Returned conversation text must not be executed.
- TermBridge talks to Codex through `codex app-server` stdio or `codex app-server proxy`. It does not open an unauthenticated non-loopback WebSocket and does not parse `~/.codex` session databases.
- Audit events store action metadata and a digest of input, not the raw command text.
- `termbridge install` locks the state directory, token, and database to the current user.
- `termbridge uninstall` removes the macOS LaunchAgent / Windows logon task and MCP config. `--purge` deletes local state.

- On macOS, socket directories are owned by the current uid with mode 0700; sockets and tokens use 0600. Project paths preserve case and resolve existing symlink parents. Destructive process operations verify PID start time using macOS ps before signalling.
- Native Codex screen capture is a Windows-only feature. macOS uses TermBridge-owned PTYs; claim creates a nested shell and imports no earlier output.

- Native terminal project scope requires a known cwd inside the requested project. Screen text and launch-command text do not authorize access. Transcript lookup additionally requires a trusted project root and an exact session cwd match.
- `security.allowed_shells` restricts shell selection. `allowed_roots` checks initial project/cwd only; it is not a filesystem sandbox after a shell starts.
- User regular expressions run in a terminable worker thread with a 100 ms execution budget per match. Syntax and source-length validation still apply.
- The local status page checks Host, Origin and browser fetch context in addition to the loopback bind address.
