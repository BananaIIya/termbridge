# macOS review fixes (06b5b7c)

This change addresses F01–F09 and the R01/R02 risks in the September 19 review.

| Finding | Result | Regression coverage |
| --- | --- | --- |
| F01 | A client transport failure after attempting `terminal.send`, `terminal.run`, or `tasks.start` returns `INPUT_UNCONFIRMED`, preserves `operation_id` when supplied, and never replays. Connection failures retain `DAEMON_UNAVAILABLE`; real peer rejections retain their codes. | Real `IpcSession` with fake sockets dropping or withholding replies; connection failure and explicit refusal. |
| F02 | PTY errors preserve the failure and written-byte count. Partial writes are unconfirmed; zero writes fail. Queued input is described as queued, and daemon replies preserve the worker's code/message. Deferred write failures retain the unwritten queue and appear in diagnostics. | Injected EIO, EBADF, EINTR, zero writes, partial delivery and WouldBlock. |
| F03 | Exit completeness requires reader EOF, no reader failure, and no pending/dropped output. Exit files/notifications include `output_unread`; when true, `unpersisted_bytes` is only a lower bound. | Reader-completion invariants plus the existing native exit/flush suites. |
| F04 | Task-group writes return errors and verify readback. Initial failures authorize no background job or accepted event. Later failures halt forward scheduling and retain control identifiers in a visible `NEEDS_ATTENTION` group while storage recovers. Stopping remains available. | SQLite ABORT/IGNORE triggers; no job, terminal, run or event on failed reservation; visible later write failures and recovery. |
| F05 | Local HTTPS readiness is rejected during plan validation with an explicit unsupported message. HTTP, port and log probes remain available. | Valid loopback HTTPS rejected before launch. |
| F06 | Combined pending input is capped at 1 MiB. Startup also limits message count and reserves bootstrap space. Excess requests fail before writing with `RESOURCE_EXHAUSTED`. | Repeated WouldBlock, combined pre-start/PTY accounting, refusal before writing, preserved queue order. |
| F07 | Environment variable prefixes are checked separately from exact names. ZDOTDIR ownership compares path components, resolving existing paths first. Explicit TERMBRIDGE_ZDOTDIR overrides remain supported. | Full variable names, similar non-matching names, child/sibling paths and parent traversal. |
| F08 | Plain output uses a streaming control-sequence parser. OSC/DCS payloads are discarded without buffering. Live/history cursors carry bounded parser state across pages; search and readiness ignore control payloads. | Every split boundary of CSI, OSC titles, OSC hyperlinks, BEL/ST terminators and other string controls; read-page reconstruction and search across journal records. |
| F09 | HTTP readiness uses asynchronous sockets under one 1-second deadline. Cancellation drops the socket, including slow incomplete status lines. Only a complete HTTP 2xx status line succeeds. | Repeated slow responses with observed socket closure; success, failure and truncated status lines. |
| R01 | Shell completion emits a nonce-bearing OSC fence to the PTY before the file marker. A marked run completes only once that fence is durable; `end_seq` is the sequence containing the fence. | File marker ahead of the reader, fence split into individual bytes, later unrelated output; native zsh/bash short and multi-batch commands checked immediately after completion. |
| R02 | A reopened writer starts a fresh segment. It never appends after a possibly torn tail or truncates an existing segment; read-only access remains read-only. | Complete record plus torn record, read-only open, writer reopen/append, and subsequent disk read of both valid records. |

## Compatibility

- Existing four/five-part live cursors and five-part history cursors remain valid. A cursor ending inside a control sequence gains a final numeric parser-state component; callers should pass returned cursors through unchanged.
- New worker diagnostics fields (`pending_input_bytes`, `input_error`) and the exit field (`output_unread`) are optional in the shared schema so older workers/files remain readable.
- Already-running workers retain their existing implementation until replaced. These changes do not restart installed sessions.
- A run's fence covers foreground output preceding completion. Background processes may continue writing after their parent command returns.

## Validation

Run `npm run test:all` on macOS with Rust and Node available. It includes type checking, Clippy, native tests, production builds, TypeScript unit tests, isolated daemon/worker integration tests, conformance, and the frozen API-shape parity check.

Validated on macOS on 2026-09-20:

- `npm run test:all`: passed (106 Rust tests, 128 TypeScript unit tests, 106 integration tests, 14 conformance tests, and 81 parity steps with zero differences).
- After the final EOF-draining and refusal-before-side-effects refinements: type checking, Clippy, all 106 Rust tests, and 28 affected integration tests passed. These include two additional native backpressure/plain-pagination regressions added during validation, bringing distinct integration coverage to 108 tests.
- The production native binaries were rebuilt and copied into `dist/native`. The review-fix validation did not restart installed workers or existing user sessions.

## Reinstallation verification

The user installation was updated on 2026-09-20. Reinstallation exposed a macOS executable replacement issue: overwriting the installed worker in place left the old code-signature cache attached to its inode, and macOS killed the new worker with `SIGKILL (Code Signature Invalid)`. The installer now copies each executable to a fresh sibling, sets its permissions, and renames it into place. A regression test checks that existing executable file descriptors retain the old image while new launches execute the replacement; all nine installer unit tests and the TypeScript build passed.

The LaunchAgent is running the rebuilt daemon (`6e79c80f720d3ec6`). A temporary managed terminal used the rebuilt worker (`b457fc286e8ffd91`), completed a tracked command with exit code 0, and exposed its final output within the durable run boundary. The temporary terminal was deleted after validation. Both installed executable hashes match `dist/native`.

Existing worker and shell processes were preserved. Two managed workers reconnected, with zero unreachable workers. The registry also contains three older `LOST` entries (`demo`, `grok-worker`, and `loop-monitor`), so the aggregate health result remains false; these records were not removed during reinstall.
