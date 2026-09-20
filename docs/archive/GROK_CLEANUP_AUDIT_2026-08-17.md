# Grok cleanup audit log — 2026-08-17

## Summary

Codex dispatched three repository-cleanup audits to Grok through TermBridge, collected two structured audit results, made the final cleanup decisions locally, and verified the resulting workspace.

The temporary TermBridge terminals used for the audit were deleted after the results were extracted. Their TermBridge scrollback logs are therefore no longer available. Grok's own session files remain under the local Grok session directory and are listed below.

## Grok session records

Local session root:

`%USERPROFILE%\.grok\sessions\<encoded project path>`

Known sessions:

- Dead-code audit: `01a00bb0-0800-7352-9d3d-130addf204ac`
- Duplication/documentation audit: `01a00bb0-18fc-70c1-9a99-d27f4bca2d75`
- Final cleanup review: `01a00bb9-91ce-70f1-9f89-1489928aeac4`

Each directory contains Grok-owned records such as `chat_history.jsonl`, `events.jsonl`, and `updates.jsonl`.

Example PowerShell inspection command:

```powershell
$session = '01a00bb9-91ce-70f1-9f89-1489928aeac4'
$root = "$env:USERPROFILE\.grok\sessions\D%3A%5Ccodex_terminal_plugin"
Get-Content -LiteralPath (Join-Path $root "$session\chat_history.jsonl")
```

## Dispatch failures observed

1. The first `--permission-mode plan` attempts could not read repository files. Grok emitted progress messages and then cancelled because read-tool use was blocked.
2. Re-dispatched audits using built-in `Read`, `Grep`, and `Glob` did inspect the repository, but Grok also discovered TermBridge MCP tools and created nested terminals. The audits reached the maximum-turn limit before producing final structured output.
3. Resuming the dead-code and duplication sessions with `--max-turns 1` and an explicit no-tool synthesis prompt produced structured findings successfully.
4. The hygiene synthesis timed out and did not produce a usable structured result.
5. The fresh final reviewer inspected the cleanup but reached its six-turn limit. Its structured output was `null` with `structuredOutputError: "model did not produce structured output"`.
6. A one-turn resume of the final reviewer remained running without a final response and was terminated during cleanup.

Approximate resource use recorded during the main audits was more than 1.6 million total tokens and about USD 0.30. This makes the current raw Grok dispatch path functional but too expensive and insufficiently bounded.

## Test failures observed

### Sandbox-only process failure

Three test attempts inside the restricted sandbox failed before executing test code:

```text
Error: spawn EPERM
code: EPERM
syscall: spawn
```

The same command worked outside the sandbox. This was an execution-environment limitation, not a repository test failure.

### Live wait/search consistency failure

The integration test `tests/integration/m5-stability.test.ts` exposed two load-sensitive symptoms:

```text
AssertionError: Timed out waiting for terminal event
tests/integration/m5-stability.test.ts:62
```

and:

```text
AssertionError: false == true
tests/integration/m5-stability.test.ts:72
```

Line 72 expected `terminal.search` to find output immediately after `terminal.wait` had already observed it. The daemon's search path reopened the delayed disk index even when a live worker was available, creating a short visibility window.

The production fix changed live-terminal search to query the worker's current in-memory output first and use retained disk output only as a fallback.

## Cleanup decisions

Accepted:

- Delete byte-identical root Markdown copies of the PRD and technical design.
- Delete the unused shell-integration placeholder.
- Remove unused `tokenDigest`, `invalidateNativeCache`, `quote`, `indexDirty`, `LEASE_REQUIRED`, `INVALID_PARAMS`, and `RpcMethod` declarations.
- Enable `noUnusedLocals` and `noUnusedParameters`.
- Update current documentation to state that Codex-native terminal tabs are read-only.
- Mark the old PRD and technical design as historical baselines.

Rejected or deferred:

- Keep `TerminalStatus.CREATING` for compatibility with persisted registry rows and recovery logic.
- Do not merge `WorkerClient` and `IpcSession` during a cleanup pass.
- Do not remove the `.docx` documents.
- Preserve concurrent workspace changes whose ownership could not be safely attributed.

## Final verification

- `npm run test:all`: 71 passed, 0 failed
- Targeted stability test after the search fix: 3 consecutive passes
- `npm run typecheck`: passed
- `npm run build`: passed
- `git diff --check`: passed (line-ending warnings only)

## Reinstall verification after the next repair

The repaired version was rebuilt and reinstalled without `--purge` on 2026-08-17. The install refreshed the Codex/Grok MCP configuration, user skills, plugin files, wrappers, and the `TermBridgeDaemon` logon task while retaining state and logs.

Pre-install verification:

- `npm run typecheck`: passed
- `npm run build`: passed
- `npm run test:all`: 75 passed, 0 failed
- `doctor`: daemon alive and independent, IPC listening, token present, UTF-8 startup protocol

Two Grok dispatch probes were retained as managed terminals:

- `grok-reinstall-e2e`, terminal `d8008811-d94b-4261-be27-b053641671e2`, Grok session `01a00bd8-f171-7d52-be83-70c279c1327f`
- `grok-reinstall-e2e-read`, terminal `a81c481f-0e78-4dd0-b4d5-85d6445f97a5`, Grok session `01a00bda-0f07-74b2-8dae-397bab83111c`

The first probe returned valid structured JSON in one turn but did not call a file-reading tool. It fabricated `package_name: "codex-terminal-plugin"`; the actual `package.json` contains `name: "termbridge"`. Its Grok `signals.json` records `toolCallCount: 0`.

The second probe used an opaque temporary file whose token and operands were absent from the prompt. It called `read_file` once, returned the exact token, and correctly calculated `173 + 289 = 462`. Grok's event log records `tool_started`, permission approval, and `tool_completed` with outcome `success`; `signals.json` records `toolCallCount: 1` and `toolsUsed: ["read_file"]`. The probe file was removed after verification.

No nested TermBridge terminals were created by either Grok probe. The two managed terminals and their retained output were intentionally left in place for manual inspection.

### Exact failed-task retry

The original package/TypeScript inspection prompt was dispatched again unchanged in terminal `e1c0f181-726c-4020-ac31-e0017a2a34c1` (`grok-retry-package-read`), Grok session `01a00bdc-f7bb-7010-9959-f0a4b6feb148`.

It reproduced the same failure: Grok returned `package_name: "codex-terminal-plugin"` although the file contains `name: "termbridge"`. It supplied only file names as evidence and made no tool call. A corrective follow-up in the same session explicitly required `read_file`, but Grok again returned the fabricated value and fabricated line evidence. The session's `signals.json` records two turns with `toolCallCount: 0` and `toolsUsed: []`.

This distinguishes two states: TermBridge reliably dispatches, waits for, and captures the Grok process; Grok does not reliably obey a user-level instruction to read files. The successful opaque-token probe required a system-prompt override that made the `read_file` call mandatory.
