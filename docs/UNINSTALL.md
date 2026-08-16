# Uninstall TermBridge

```powershell
npx tsx apps/cli/main.ts uninstall
```

This removes:

- the `TermBridgeDaemon` logon task
- the `[mcp_servers.termbridge]` block from `~/.codex/config.toml` and `~/.grok/config.toml`
- `~/.codex/skills/termbridge` and `~/.grok/skills/termbridge`
- `%LOCALAPPDATA%\TermBridge\bin` shims

It keeps logs, the SQLite registry, and the auth token so you can reinstall without losing session history.

To also delete local state:

```powershell
npx tsx apps/cli/main.ts uninstall --purge
```

`--purge` deletes `%LOCALAPPDATA%\TermBridge` (or `$env:TERMBRIDGE_HOME`).

Disable the plugin in the Codex Plugins directory if you installed it from the local marketplace. Restart the desktop app after uninstall.
