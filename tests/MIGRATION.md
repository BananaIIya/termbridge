# S2 测试迁移记录

日期：2026-09-16。S2 结束后 `apps/daemon` / `apps/worker` 及其专属包已删除，daemon 与 worker 只剩 Rust 实现（`native/`）。本文记录每个测试文件的去向，以及哪些用例因为只能白盒复现而被放弃。

分类：

- **A** 行为测试 → 黑盒。通过 `tests/helpers/daemon-process.ts` 起独立 daemon 进程只走 IPC socket；直接测 worker 的用 `tests/helpers/worker-process.ts` + `worker-client.ts` 走 worker socket；磁盘产物用 `tests/helpers/reference/`（只读参考实现）校验。
- **B** 纯逻辑 → Rust `#[test]`。TS 版删除。
- **C** 只对 TS / Windows / Node 特有行为有意义 → 删除，Windows 包和测试移 `attic/`。
- **Keep** 不依赖被删代码，S2 不动。

## tests/integration

| 文件 | 类 | 结果 |
|---|---|---|
| `daemon.test.ts`、`m2-persistence`、`m3-visibility`、`m4-attach`、`m5-stability`、`claim`、`command-runs`、`scope-and-auth`、`terminal-limit-keep-logs`、`mcp`、`uninstall-cleanup`、`daemon-singleton`、`worker-sigterm-flush`、`worker-orphan` | A | 改 `startDaemon` / 参考读取器，全部保留 |
| `extensions.test.ts` | A | 黑盒化；**放弃 2 例**："unsupported and mixed worker builds are visible"、"an uncertain acknowledgement"（需伪造 worker 内部应答，不可黑盒复现） |
| `review-fixes.test.ts` | A | `buildDoctor` 直调改 `terminal.doctor` |
| `report-regressions.test.ts` | A / C | F01 / F22（缺失与过期 generation）/ F17 / F05 / F18 事件分页 黑盒化；**放弃 1 例** F22 "a delayed force-stop ACK"（要在 worker ACK 路径插入延迟）；F18 native 快照与 F12 kimi 转录随 Windows 进 attic |
| `stability-recovery.test.ts` | A | 13 例全部黑盒化：`terminal.list/inspect/diagnostics` + `readWorkerMeta` + `readTerminalExit`；CLI attach 用托管终端跑 `termbridge attach` |
| `worker-loss-invariant.test.ts` | A | 改直接杀 rust worker / 断 socket |
| `worker-config-push.test.ts` | A | 依赖新加的 worker `diagnostics.config_updates` / `retention` 字段（daemon 侧 `terminal.diagnostics` 透出） |
| `worker-flush.test.ts`、`posix-terminal.test.ts`、`worker-contract.test.ts` | A | 直接起 rust worker；`posix-terminal` 的软停止用例改为让 shell 自己 `kill -STOP $$` 消除时序抖动 |
| `worker-socket.test.ts`（原 unit） | A | 移入 integration，黑盒 |
| `native-send-contract.test.ts` | C | → `attic/tests/integration/` |

## tests/conformance

| 文件 | 结果 |
|---|---|
| `daemon.conformance.test.ts`、`clients.conformance.test.ts` | 去掉 `daemonImpl()` 分支，只对 rust daemon 断言 |
| `handover.test.ts` | **删除**：TS ↔ Rust 双向接管测试，TS daemon 不存在后没有被测对象；同 daemon 重启接管由 `m2-persistence` 覆盖 |
| `parity.ts` + `golden/ts-daemon.json` | 保留。golden 是 S1 冻结的 TS daemon API 形状，`npm run test:parity` 继续校验 rust 输出；`ALLOWED_EXTRA` 记录 rust 新增字段（`daemon_impl`、`worker_impl`、`config_updates`、`retention`、`attach_clients`） |

## tests/unit

| TS 文件 | 类 | Rust 对应测试 |
|---|---|---|
| `terminal-state.test.ts`、`exit-persistence.test.ts`、`create-admission.test.ts` | B | `daemon/src/state.rs`（含"只有状态机能写 status"的结构性测试）、`sessions.rs::try_reserve_create_slot` |
| `registry.test.ts` | B | `daemon/src/registry.rs`（schema 1→3 迁移、旧 daemon 回写版本号、事务回滚、audit 重试） |
| `scope.test.ts` | B | `daemon/src/scope.rs` |
| `activity-store.test.ts` | B | `daemon/src/activity.rs`（cursor 恢复/越界、重复 operation、长命令预览截断） |
| `output-pump.test.ts` | B | `worker/src/pump.rs`（合并、失败重试同字节、慢盘背压、硬上限丢弃、退避封顶）。未镜像：`flushWithin` 计时与 `Promise.all` 并发去重（属 Node 事件循环层，Rust 对应逻辑在 `worker.rs::drain` / `lifecycle.rs::flush_until_idle`，由集成测试 `worker-flush` 覆盖） |
| `project-tasks.test.ts` | B | `daemon/src/tasks.rs`（依赖去重、10 组非法计划、schema 严格性、默认值与 masked_json） |
| `managed-env.test.ts` | B | `worker/src/pty.rs::host_session_variables_are_dropped_and_only_termbridge_zdotdir_survives` |
| `macos-platform.test.ts` 的 `resolveShell` 段 | B | `common/src/shell.rs` |
| `worker-protocol.test.ts` 的 `mixedWorkerBuild` / `WorkerClient` 段 | B | `daemon/src/features.rs`（mixed build 判定）、`daemon/src/worker_client.rs`（违反契约的应答报字段名、非法通知被丢弃）。schema 测试留在 TS |
| `review-report.test.ts` 的 F26 段 | B | `registry.rs`；F09/F27（native console）→ `attic/tests/unit/review-report-native-console.test.ts` |
| `screen.test.ts`、`output-store.test.ts`、`storage-recovery.test.ts`、`session-transcript.test.ts`、`client-protocol.test.ts` | B（已有） | `worker/src/screen.rs`、`common/src/store.rs`、`daemon/src/params.rs` 在 S0 已带测试，直接删 TS |
| `ipc-client.test.ts` 的 worker IPC 段、`hidden-exec.test.ts` 的 `resolvePowerShell` 段 | C | 删段 |
| `instance-lock.test.ts`、`registry-lock.test.ts` | C | 删（`daemon-singleton` 黑盒覆盖；`Registry::open` 自带 busy 等待测试） |
| `protocol.test.ts` 的 "source-mode entries" / "TERMBRIDGE_DAEMON_IMPL=typescript" | C | 改为断言 `daemonLaunch()` 永远是 native 二进制，坏的 `TERMBRIDGE_DAEMON_BIN` 报错而非回落 Node |
| `install.test.ts` 的 "logon task launches compiled daemon" | C | 删（Windows 计划任务启动的是 TS daemon） |
| `native-console.test.ts`、`windows-process.test.ts`、`proxy-env.test.ts` | C | → `attic/tests/unit/` |
| 其余 | Keep | 不动 |

## 数量对照

静态计数（`test(` 声明数 / 文件数；tag `pre-s2` vs S2 结束）：

| 套件 | pre-s2 | S2 后 | 说明 |
|---|---|---|---|
| Rust `#[test]` | 49（8 + 21 + 20） | 85（10 + 45 + 30） | B 类迁入 |
| `tests/unit` | 229 / 35 文件 | 114 / 15 文件 | 删 B 类 + 移 C 类；运行时 117（含循环生成） |
| `tests/integration` | 93 / 24 文件 | 89 / 24 文件 | 放弃 3 例白盒用例，`worker-socket` 迁入，`native-send-contract` 迁出 |
| `tests/conformance` | 15 | 14 | 删 `handover` |
| TS 产品代码行数（`apps/` + `packages/`） | 18 671 | 8 089 | 剩 CLI、MCP 与客户端库 |

S2 结束时的运行结果与 TS vs Rust 对照见 [docs/TS_VS_RUST.md](../docs/TS_VS_RUST.md)；Phase 1 的报告在 `docs/archive/RUST_REWRITE_REPORT.md`。

## 验收（S2 结束时）

- `npm test` + `npm run test:integration` + `npm run test:conformance` + `npm run test:parity` + `cargo test --workspace` + `npm run lint:native` 全绿
- `rg "apps/daemon|apps/worker|node-pty|@xterm/headless|TERMBRIDGE_DAEMON_IMPL" --type ts` 只剩 `scripts/bench-*.ts`（对照基准脚本，指向外部 `pre-s2` 检出）
- `package.json` 不再依赖 `node-pty` / `@xterm/headless`，没有 `postinstall`
- Windows 专用包在 `attic/`，`tsconfig.json` 排除
