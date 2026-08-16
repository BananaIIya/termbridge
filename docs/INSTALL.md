# Install TermBridge

TermBridge is a local persistent-terminal service for Codex. After install, chats can come and go; the daemon keeps PowerShell sessions.

## Requirements

- Windows 10 1809+ or Windows 11
- Node.js 22.13 or later
- PowerShell 5.1 or pwsh 7+
- Codex Desktop, CLI, or IDE extension

## Install

From the repo:

```powershell
cd D:\codex_terminal_plugin
npm install
npm run build
npx tsx apps/cli/main.ts install
```

`install` does all of the following:

1. Creates `%LOCALAPPDATA%\TermBridge\` (override with `TERMBRIDGE_HOME`)
2. Generates an install token and locks the state directory to the current user
3. Writes `termbridge.cmd`, `termbridge-mcp.cmd`, and `termbridged.cmd`
4. Registers the `TermBridgeDaemon` logon task
5. Starts the daemon detached
6. Writes `~/.codex/config.toml` with `default_tools_approval_mode = "writes"`
7. Writes `~/.codex/skills/termbridge/SKILL.md`
8. Refreshes `.codex-plugin/plugin.json`, `.mcp.json`, and `.agents/plugins/marketplace.json`

Add `%LOCALAPPDATA%\TermBridge\bin` to PATH if you want the shims.

## Local plugin

This repo is a Codex plugin root:

- Manifest: `.codex-plugin/plugin.json`
- Bundled MCP: `.mcp.json`
- Skill: `skills/termbridge/SKILL.md`
- Repo marketplace: `.agents/plugins/marketplace.json`

Restart the ChatGPT / Codex desktop app, open the Plugins directory, and install **TermBridge** from the **TermBridge local** marketplace. User config can still tune:

```toml
[plugins."termbridge".mcp_servers.termbridge]
enabled = true
default_tools_approval_mode = "writes"
```

`termbridge install` already writes the same MCP server into `~/.codex/config.toml`, so the plugin is optional packaging. You do not need both, but they can coexist.

## First check

```powershell
npx tsx apps/cli/main.ts doctor
npx tsx apps/cli/main.ts create --name simulation --command "Write-Output 'hello'"
npx tsx apps/cli/main.ts inspect --name simulation
npx tsx apps/cli/main.ts wait --name simulation --pattern hello --timeout 8000
```

`terminal_inspect` can read visible Codex native tabs in this project (`source: "codex_native"`), but those tabs are read-only because Codex owns their ConPTY input pipe. Use `terminal_create` for a writable TermBridge-managed session. If a tab still cannot be matched, call `terminal_claim_prepare` and paste the returned command. That starts a nested managed shell from now on; it does not import earlier output.

## Trust boundary

Managed terminals run as the current user **outside** the Codex sandbox. That is required so they survive chat close. Do not start untrusted commands there.
