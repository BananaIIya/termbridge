# S2 测试迁移盘点

日期：2026-09-16。Rust daemon/worker 已成为默认实现。本表在动手删 `apps/daemon` / `apps/worker` 之前冻结分类，避免边删边判断。

分类：

- **A** 行为测试 → 黑盒。通过 `tests/helpers/daemon-process.ts` 起独立进程，只走 socket。
- **B** 纯逻辑 → Rust `#[test]`。TS 版删除。
- **C** 只对 TS / Windows / Node 特有行为有意义 → 删除，或 Windows 包先移 `attic/`。
- **Keep** 不依赖 `apps/daemon` / `apps/worker`，S2 不动。

## tests/integration

| 文件 | 类 | 目标 | 备注 |
|---|---|---|---|
| `daemon.test.ts` | A | 原文件，改 `startDaemon` | create/inspect/read/search |
| `m2-persistence.test.ts` | A | 原文件 | 双客户端 cursor、worktree |
| `m3-visibility.test.ts` | A | 原文件 | NO_MANAGED_TERMINAL |
| `m4-attach.test.ts` | A | 原文件 | attach/resize/detach |
| `m5-stability.test.ts` | A | 原文件 | wait/search/lease/同名 create |
| `claim.test.ts` | A | 原文件 | claim prepare/complete |
| `command-runs.test.ts` | A | 原文件 | run/Ctrl+C/cwd |
| `extensions.test.ts` | A | 原文件 | runs/events/history/tasks/CLI |
| `scope-and-auth.test.ts` | A | 原文件 | 跨项目、lease、token 轮换 |
| `terminal-limit-keep-logs.test.ts` | A | 原文件 | max_total、keep_logs、RESOURCE_EXHAUSTED |
| `review-fixes.test.ts` | A | 原文件 | 去掉 `buildDoctor` 直调，改 `terminal.doctor` |
| `stability-recovery.test.ts` | A | 原文件 | 重启/丢失 meta/force stop；内部 `WorkerClient` 那段改 socket |
| `worker-loss-invariant.test.ts` | A | 原文件 | 断 pipe / 崩 worker |
| `worker-sigterm-flush.test.ts` | A | 原文件 | SIGTERM 刷盘 |
| `worker-flush.test.ts` | A | 原文件 | 连续 PTY 输出 |
| `worker-orphan.test.ts` | A | 原文件 | 孤儿超时；现用 `spawnWorkerProcess`，改直接起 rust worker 或只留黑盒 |
| `worker-config-push.test.ts` | A | 原文件 | 热更新 retention |
| `report-regressions.test.ts` | A / C | 原文件；F18 native 段 → C | 其余 F01/F22/F17/F05 走 socket |
| `mcp.test.ts` | A | 原文件 | MCP 仍是 Node；daemon 改为独立 rust 进程 |
| `uninstall-cleanup.test.ts` | A | 原文件 | 已走 `ensureDaemon`；默认会起 rust |
| `daemon-singleton.test.ts` | A | 原文件 | 已是进程；把硬编码 `apps/daemon/main.ts` 换成 `daemonLaunch()` |
| `posix-terminal.test.ts` | A | 原文件 | 现直调 `spawnWorkerProcess`；改为 rust worker 或经 daemon |
| `worker-contract.test.ts` | A | 原文件 | boot 文件/协议；对 rust worker 保持黑盒断言 |
| `native-send-contract.test.ts` | C | 随 `native-console` 进 `attic/` | Windows 原生标签 |

## tests/unit

| 文件 | 类 | 目标 | 备注 |
|---|---|---|---|
| `terminal-state.test.ts` | B | `native/daemon/src/state.rs` | S0.6 已覆盖转移矩阵/锁 |
| `registry.test.ts` | B | `native/daemon/src/registry.rs` | S0.6 已有 audit + schema 2→3 |
| `scope.test.ts` | B | `native/daemon/src/scope.rs` | S0.6 已覆盖 |
| `exit-persistence.test.ts` | B | `native/daemon/src/state.rs` / `registry.rs` | 补 `mark_exited` 的 signal 列 |
| `activity-store.test.ts` | B | `native/daemon/src/activity.rs` | 现有 reservation 测试；补 cursor/gap |
| `create-admission.test.ts` | B | `native/daemon/src/sessions.rs` | 创建槽 CAS |
| `output-pump.test.ts` | B | `native/worker/src/pump.rs` | 已有 retry/UTF-8；对照补齐 |
| `worker-protocol.test.ts` | B / Keep | schema 留 `packages/worker-protocol`；`WorkerClient`/`mixedWorkerBuild` 改 rust 或删 | |
| `ipc-client.test.ts` | C | 删 `WorkerClient` 段 | 其余 IPC 行为已由 conformance 覆盖 |
| `instance-lock.test.ts` | C | 删 | rust 用 `BEGIN IMMEDIATE`；`daemon-singleton` 已黑盒覆盖 |
| `worker-socket.test.ts` | C | 删 | Node/TS 特有；rust `lifecycle.rs` 已有 socket 测试 |
| `registry-lock.test.ts` | C | 删 | sqlite busy 等待；rust Registry::open 已有 |
| `native-console.test.ts` | C | 随包进 `attic/` | Windows |
| `windows-process.test.ts` | C | 随包进 `attic/` | Windows |
| 其余 `*.test.ts` | Keep | 不动 | 不 import `apps/daemon` / `apps/worker` |

## 验收（S2 结束时）

- `npm test` + `npm run test:integration` + `npm run test:conformance` + `cargo test --workspace` 全绿，且都打 rust binary
- `rg "apps/daemon|apps/worker|node-pty|@xterm/headless" --type ts` 零匹配（测试和产品代码）
- `tests/conformance/golden/ts-daemon.json` 仍在，`npm run test:parity` 通过
- Windows 专用包在 `attic/`，不在产品依赖里
