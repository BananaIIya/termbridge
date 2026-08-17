# TermBridge troubleshooting

## Doctor

```powershell
npx tsx apps/cli/main.ts doctor --project .
```

Read `findings[]`. Common codes:

| Code | Meaning |
|---|---|
| `NO_MANAGED_TERMINAL` | No TermBridge session and no matching Codex native tab for this project. Keep using built-in exec/shell. Recreate with `terminal_create`, or claim a tab with `terminal_claim_prepare`. |
| `NATIVE_TERMINAL_READ_ONLY` | A visible Codex native tab can be inspected, but Codex owns its ConPTY input pipe. Create a writable managed session with `terminal_create`. |
| `DAEMON_NOT_INDEPENDENT` | Daemon is still under Codex or `termbridge-mcp`. Reinstall so the logon task owns it. |
| `STALE_REGISTRY` | Registry row exists, PTY is gone. Logs may still be readable. Recreate to continue. |
| `GENERATION_MISMATCH` | Cursor or write targeted a restarted process. Inspect again. |
| `OUTPUT_GAP` | Cursor is older than retained logs. Use `oldest_available_cursor`. |
| `WORKER_UNREACHABLE` | The worker process is gone. Recreate the terminal. |
| `WAIT_TIMEOUT` | `terminal_wait` did not see matching output or exit in time. |
| `CONTROL_CONFLICT` | Another client holds the write lease. Wait or ask that client to release. |
| `CLAIM_INVALID` / `CLAIM_EXPIRED` / `CLAIM_CONSUMED` | Nested claim token is bad, expired, or already used. Call `terminal_claim_prepare` again. |

## Daemon will not start

```powershell
npx tsx apps/cli/main.ts daemon start
Get-Content $env:LOCALAPPDATA\TermBridge\daemon.log -Tail 40
```

Confirm nothing else is holding the named pipe. `uninstall` then `install` if the logon task is stale.

## Attach

`termbridge attach` needs a real TTY. Detach with `Ctrl+]`. `Ctrl+C` is sent to the shell, not to the CLI.

`daemon stop` (or a crash) leaves workers running. A new daemon should reconnect and keep the same generation. If attach says the worker is not live, the worker itself exited; logs may still be readable. Recreate to continue.

## Visible native tab, agent cannot read it

`terminal_inspect` should now return matching Codex tabs in this project as `source: "codex_native"` (names like `grok` / `kimi`). If it still misses:

1. Confirm the tab is an interactive PowerShell started by Codex Desktop, not a one-shot exec.
2. Confirm the project path appears in that tab's cwd or on-screen text.
3. Recreate with `terminal_create`, or `terminal_claim_prepare` and paste the command. Claim starts a nested managed shell; earlier scrollback is not imported.

Native tabs are intentionally read-only. `terminal_send` and `terminal_lease` return `NATIVE_TERMINAL_READ_ONLY` instead of reporting a write that Codex's ConPTY never received.

## Cannot read a Codex chat from the terminal

```powershell
npx tsx apps/cli/main.ts codex list --project .
codex --version
codex app-server --help
```

| Code | Meaning |
|---|---|
| `CODEX_BIN_NOT_FOUND` | `codex` is not on PATH. Install `@openai/codex` or set `TERMBRIDGE_CODEX_BIN`. |
| `CODEX_APP_SERVER_UNAVAILABLE` | `codex app-server` did not start or exited. Check `codex --version` (0.147.0+). |
| `CODEX_APP_SERVER_TIMEOUT` | Handshake or `thread/list`/`thread/read` timed out. Retry; do not point TermBridge at a remote WebSocket. |
| `CODEX_THREAD_NOT_FOUND` | No in-project thread, or the id does not exist. |
| `CODEX_THREAD_OUT_OF_SCOPE` | That thread's `cwd` is another project. Pass the matching `--project` or pick an id from `codex list`. |
| `CODEX_THREAD_METADATA_INSUFFICIENT` | App Server did not return a `cwd`. List omits it; read needs an explicit `--thread`. |

This path does not use the TermBridge daemon. Do not `daemon stop` to debug it.

## Local status page

```powershell
npx tsx apps/cli/main.ts ui --port 17890
```

Opens a read-only page on `127.0.0.1` only. It does not accept writes.

## Plugin does not appear

1. Confirm `.agents/plugins/marketplace.json` exists in the repo.
2. Restart the ChatGPT / Codex desktop app.
3. Look under the **TermBridge local** marketplace source.
4. Run `npx tsx apps/cli/main.ts plugin validate`.

## Chinese or path issues

Only Windows PowerShell is supported. Doctor should report `startup_protocol: utf-8`. Create the terminal with the project path that contains the worktree you care about.
