# Rust 第二阶段计划：从"多一个实现"到"唯一实现"

日期：2026-09-15。范围：macOS。Windows 明确不在本阶段（见第 7 节）。

进度：S0 / S1 / S2 已完成（2026-09-16）。`apps/daemon`、`apps/worker`、`node-pty` 已删除，Rust 是唯一实现；TS 端最后版本在 tag `pre-s2`。S2 的执行清单见 [S2_PLAN.md](S2_PLAN.md)，测试迁移明细见 [tests/MIGRATION.md](../tests/MIGRATION.md)，**TS vs Rust 的最终对照见 [TS_VS_RUST.md](TS_VS_RUST.md)**。下文各节保留为当时的计划；其中提到的 `TERMBRIDGE_DAEMON_IMPL=typescript` 回退在 S2 后已不存在。

上一阶段（[RUST_REWRITE_REPORT.md](archive/RUST_REWRITE_REPORT.md)）交付了 `termbridged` 和 `termbridge-worker`，但它们是**可选**实现：`TERMBRIDGE_DAEMON_BIN` 不设就还是 Node。现在仓库里有两套 daemon、两套 worker、两套测试路径。2026-09-15 修的 6 个问题里有 3 个（祖先目录 chmod、adopt 竞态、sweep_orphans）是"TS 对了、Rust 抄漏了"这一类，说明双实现本身就是缺陷来源。

本阶段的目标只有一个：**让 Rust 成为 macOS 上唯一的 daemon / worker / MCP 实现，把 TS 的对应代码删掉。** 不新增功能。

## 1. 现状

| 部分 | 行数 | 状态 |
|---|---|---|
| `native/` | 15.6k Rust | daemon + worker + common，macOS only |
| `apps/daemon` + `apps/worker` | 7.3k TS | 已被替代，作为参考实现保留 |
| `apps/mcp-server` + `packages/ipc-client` + `client-protocol` | ~0.9k TS | Codex 每个会话拉起一个常驻 Node（~70 MB） |
| `apps/cli` | 2.1k TS | install / uninstall / launchd / attach / ui / codex，一次性执行 |
| `packages/codex-app-server` | 1.2k TS | 对接 `codex app-server` 的两个 MCP 工具 |
| 其余 `packages/*` | ~4k TS | 大半只被 TS daemon/worker 使用 |
| `tests/integration` | 24 个文件 | **23 个**直接 import `apps/daemon` 或 `apps/worker` |
| `tests/unit` | 35 个文件 | **12 个**直接 import `apps/daemon` 或 `apps/worker` |

最后两行是本阶段真正的工作量所在：删 7.3k 行 TS 本身是一个 `git rm`，但 35 个测试文件绑在它们的内部 API 上。

## 2. 阶段划分

```
S0 加固           S1 切默认 + dogfood        S2 删 TS daemon/worker       S3 MCP → Rust
(1 周)            (1 周开发 + ≥1 周观察)      (2 周，主要是测试迁移)         (2 周)
   │                     │                          │                          │
   └── 只改 Rust         └── 改 install/entrypoints  └── 删代码 + 迁测试         └── termbridged mcp
```

S0 → S1 → S2 严格串行；S3 可以在 S1 的观察期内并行开始。

## 3. S0：加固（先把已知的结构性问题解决）

目的：S1 之后 Rust 就是生产代码，之前发现的"两份真相"类问题要在这之前清掉。

| # | 任务 | 文件 | 验收 |
|---|---|---|---|
| S0.1 | state root 只保留一份。`native/daemon/src/layout.rs::state_root()` 改为从 `termbridge_common::paths` 读；`init_state_root` 只在 `main()` 调一次，`layout::init_paths()` 删掉 | `layout.rs`、`common/paths.rs` | `rg "state_root" native/daemon` 只剩对 common 的调用 |
| S0.2 | `paths::state_root()` 在未初始化时 panic 而不是返回空路径（今天的 chmod bug 会直接在测试里炸而不是在用户机器上炸） | `common/paths.rs` | store.rs 的 `with_home` 等测试仍通过 |
| S0.3 | 固化 API 形状：`tsx tests/conformance/parity.ts > tests/conformance/golden/ts-daemon.json` 提交进仓库；`parity.ts --compare` 支持对 golden 比较 | `tests/conformance/` | `npm run test:parity` 对 Rust daemon 通过，与 TS 的 2 处已知差异（`daemon_impl`、启动中 zsh 的 exit_code/exit_signal）写进 allowlist |
| S0.4 | 把 2026-09-15 复现 chmod 的实验写成一致性测试：嵌套 `TERMBRIDGE_HOME`，父目录 755，启动 daemon 后父目录仍是 755 | `tests/conformance/daemon.conformance.test.ts` | TS 与 Rust 都通过 |
| S0.5 | `cargo clippy --workspace -- -D warnings` 进 CI / `npm run lint:native` | `package.json` | 零警告 |
| S0.6 | daemon 单元测试补齐：目前 `termbridged` 只有 5 个 `#[test]`。至少给 `state.rs` 状态机（CAS 转移矩阵）、`registry.rs` 迁移（schema 2 → 3）、`read_format.rs`、`scope.rs` 加纯逻辑测试 | `native/daemon/src/*.rs` | 这些模块的 TS 单元测试（`terminal-state.test.ts`、`registry.test.ts`、`scope.test.ts`）在 S2 删除时有 Rust 对应 |

S0.6 是为 S2 铺路：S2 要删的 12 个 TS 单元测试里，纯逻辑的那部分在这里先在 Rust 里重写一遍。

## 4. S1：Rust 成为默认 + dogfood

### 4.1 改动

| # | 任务 | 文件 |
|---|---|---|
| S1.1 | `daemonLaunch()` 改选择顺序：`TERMBRIDGE_DAEMON_BIN` → `native/target/release/termbridged`（或 `dist/native/termbridged`）存在则用它 → Node。加 `TERMBRIDGE_DAEMON_IMPL=typescript` 作为回退开关 | `packages/entrypoints/index.ts` |
| S1.2 | `npm run build` 同时执行 `build:native`；产物复制到 `dist/native/`，install 从那里取 | `package.json`、`apps/cli/install-files.ts` |
| S1.3 | `install.ts` 默认写 native wrapper（现在只有 `TERMBRIDGE_DAEMON_BIN` 设了才写），`termbridge-mcp` / `termbridge` wrapper 不再需要导出 `TERMBRIDGE_DAEMON_BIN` | `apps/cli/install.ts` |
| S1.4 | `termbridge doctor` 报告 `daemon_impl` / `worker_impl`，方便观察期确认跑的是哪一套 | `apps/cli`、`native/daemon/src/doctor.rs` |
| S1.5 | 文档：INSTALL.md / HANDOFF.md 更新默认实现说明和回退方法 | `docs/` |

### 4.2 观察期（≥ 1 周，真实 LaunchAgent，默认 `TERMBRIDGE_HOME`）

这是本阶段唯一不能压缩的时间。chmod `~` 那个 bug 只有在默认路径下真跑才会暴露，一致性测试全绿也没拦住。

每天看一次：

- `diagnostics.jsonl` 里 `daemon_error`、`worker_lost`、`worker_watchdog`、`orphan_watch` 的 outcome 为 `orphan_timeout` 的记录数，目标全为 0
- `daemon.log` 有无 `uncaught panic`
- `ls -ld ~ ~/Library "~/Library/Application Support"` 权限不变
- `ps -o rss= -p $(pgrep termbridged)` 不随天数单调增长（S0.1 之前 `state.rs` 的锁泄漏就是这一类）

退出条件：连续 7 天上述全部达标，且日常 Codex 使用没有需要 `TERMBRIDGE_DAEMON_IMPL=typescript` 回退的情况。

### 4.3 回退

`TERMBRIDGE_DAEMON_IMPL=typescript termbridge install` 重写 wrapper 即回到 Node。两套共享同一状态树，运行中的 worker 会被重新接管（handover 测试已覆盖双向切换）。

## 5. S2：删除 TS daemon / worker

### 5.1 删什么

| 删除 | 行数 | 说明 |
|---|---|---|
| `apps/daemon/`、`apps/worker/` | 7.3k | |
| `packages/output-store/`（写入端）、`screen-model/`、`worker-protocol/`、`worker-meta/`、`session-transcript/`、`terminal-core/`、`project-scope/`、`project-tasks/`、`auth/`、`native-console/`、`security/`、`windows-process/` | ~3.5k | 用途盘点见第 1 节表格；`native-console` / `windows-process` 是 Windows 的，随 Windows 决策一并处理，本阶段先移到 `attic/` 而不是删 |
| `node-pty`、`@xterm/headless` 依赖及 `scripts/prepare-pty.mjs` | | `npm ci` 不再需要原生编译，Node 版本约束可以放宽 |

保留（CLI / MCP 仍在用）：`protocol`、`state-paths`、`ipc-client`、`client-protocol`、`entrypoints`、`platform`、`config`（CLI 读配置）、`command-runs`（CLI `runs` 子命令）、`diagnostics`（CLI 写诊断）、`process-control`（CLI 用 `processExists` / `startDetachedProcess`，其余 `ps` 解析可以删）、`fs-safe`（CLI 用 `atomicWriteFileSync` / `readPidFile`，symlink guard 那部分可以删）、`codex-app-server`。

`packages/protocol/constants.ts` 是 `native/common/build.rs` 的生成源，**必须保留**，它是两边 wire 常量的单一真相。

### 5.2 测试迁移（本阶段主要工作量）

35 个测试文件按内容分三类处理：

**A. 行为测试 → 黑盒一致性测试。** 这是大多数 `tests/integration/*.test.ts`：它们 import `apps/daemon` 只是为了在进程内起 daemon 和读内部状态。改为通过 `tests/helpers/daemon-process.ts` 起独立进程，只走 socket；需要读的内部状态（如 `recent_transitions`、`connection_diagnostics`）已经在 `terminal.diagnostics` 里有。预计 23 个文件里 18 个左右属于这类。

**B. 纯逻辑单元测试 → Rust `#[test]`。** `terminal-state.test.ts`、`registry.test.ts`、`scope.test.ts`、`output-pump.test.ts`、`worker-protocol.test.ts`、`exit-persistence.test.ts` 等。S0.6 已经先写了一部分，这里补齐后删除 TS 版。

**C. 只对 TS 实现有意义的 → 直接删。** `instance-lock.test.ts`（Rust 用 SQLite `BEGIN IMMEDIATE`，行为不同且已由 `daemon-singleton` 黑盒覆盖）、`worker-socket.test.ts`（TS 偶发失败的那个）、以及测 Node 特有行为（`Atomics.wait`、`node-pty` 参数）的用例。

先做盘点表：每个文件一行，标 A/B/C 和目标位置，提交进 `tests/MIGRATION.md`，再动手。不要边删边判断。

### 5.3 验收

- `npm test` + `npm run test:integration`（此时全部对 Rust binary）+ `npm run test:conformance` + `cargo test --workspace` 全绿
- `rg "apps/daemon|apps/worker|node-pty|xterm" --type ts` 零匹配
- `npm ci` 在没有 C 工具链的机器上成功
- `tests/conformance/golden/ts-daemon.json` 仍在，且 Rust daemon 的 parity 对它通过

### 5.4 回退

S2 是纯删除，回退等于 `git revert`。观察期已经在 S1 完成，这里不需要额外观察。

## 6. S3：MCP server → Rust

### 6.1 为什么是它

S2 之后，运行时唯一剩下的 Node 进程就是 `termbridge-mcp`：Codex 每开一个会话拉一个，常驻，~70 MB。daemon 和 worker 此时各 5 MB 左右。把它换掉后，用户机器上运行时**没有 Node**，Node 只在 `termbridge install` 时用一次。

### 6.2 形态

不新建 crate，做成 `termbridged mcp` 子命令：

- 它是 daemon 的 socket 客户端，与 daemon 共用 `params.rs`、`results.rs`、`obj!`、`termbridge_common::protocol` 的帧编解码，工具的入参形状和 `ToolResult` 编码不用再写一遍
- MCP 协议层用 `rmcp`（官方 Rust SDK），stdio transport
- `packages/ipc-client` 的 `ensureDaemonRunning`（找 pid 文件、launchd 拉起、等 ping）移植成 `native/daemon/src/client.rs`，CLI 也可以将来复用

### 6.3 工具清单与拆分

`apps/mcp-server/main.ts` + `extensions.ts` 共 21 个工具，分两类：

| 类别 | 工具 | 去向 |
|---|---|---|
| 纯 daemon 转发（19 个） | `terminal_inspect/list/create/read/send/stop/doctor/delete/wait/search/claim_prepare/lease/run/wait_run/runs/events/diagnostics/history/history_read/history_search/tasks` | S3.1：Rust |
| Codex app-server（2 个） | `codex_thread_list`、`codex_thread_read` | S3.2：见下 |

`codex_thread_*` 依赖 `packages/codex-app-server`（1.2k 行，JSON-RPC over stdio 到 `codex app-server`，含 cwd 过滤、cursor 编码、消息预算）。两个选项：

- **S3.2a（推荐先做）**：拆成独立的 `termbridge-codex-mcp` Node 进程，Codex 配置里注册两个 MCP server。19 个终端工具立刻无 Node；codex 两个工具的 Node 只在用户真的注册了它时才常驻。
- **S3.2b**：移植到 Rust。等 S3.1 跑稳、且 `codex app-server` 的协议不再频繁变动时再做。

### 6.4 验收

- `tests/integration/mcp.test.ts` 和 `tests/conformance/clients.conformance.test.ts` 的 MCP 部分对 Rust MCP 通过（用 `@modelcontextprotocol/client` 当测试客户端，测试本身仍是 TS）
- 21 个工具的 `inputSchema` JSON 与 TS 版逐字节相同（工具描述是 Codex 的 prompt 的一部分，不能漂移）：把 TS 版 `tools/list` 的输出存成 golden，Rust 版对比
- `MCP_INSTRUCTIONS` 预算检查（`assertInstructionsBudget`）在 Rust 里保留
- 空闲内存 < 10 MB，`tools/call` p50 延迟不高于 TS 版

## 7. 明确不做

- **Windows**。Rust 侧是纯 macOS（kqueue、libproc、`posix_spawn`、`TIOCPTYGNAME`）。本阶段不移植，也不为 Windows 保留 TS daemon/worker 的可运行状态：S2 把 `native-console`、`windows-process` 移到 `attic/`，`docs/WINDOWS.md` 标注"当前版本不支持，见 attic"。如果之后决定做 Windows，是独立的一个阶段。
- **CLI 重写**。`install` / `uninstall` / `launch-agent` / `ui` 是一次性平台脚本，Node 启动 80 ms 无关紧要。`attach` 是唯一交互式子命令，S3 之后如果想做可以复用 `client.rs`，不在本阶段。
- **新功能、协议变更、性能优化**。本阶段所有改动都必须让 `golden/ts-daemon.json` 继续通过。

## 8. 风险

| 风险 | 缓解 |
|---|---|
| 观察期发现 Rust daemon 在真实环境有 conformance 测不到的问题（如本次 chmod） | 这正是观察期的目的；每发现一个，先在 `daemon.conformance.test.ts` 加黑盒用例再修 |
| S2 测试迁移时，某些 TS 内部断言在黑盒下无法表达 | 优先扩展 `terminal.diagnostics` 的返回而不是保留白盒测试；实在不行的记入 MIGRATION.md 的 C 类并说明原因 |
| 删掉 TS daemon 后失去"参照实现" | `golden/ts-daemon.json` 就是参照（从未生成 `mcp-tools.json`）；行为疑问查 git history |
| `rmcp` API 不稳定 | 只用 stdio transport 和 `tools/list`、`tools/call` 两个基本能力，锁定小版本 |
| Node 依赖移除后 `codex-app-server` 仍需要 Node | S3.2a 把它隔离成独立进程，不阻塞主线 |

## 9. 完成的定义

1. `termbridge install` 在一台没有装过 TermBridge 的 Mac 上执行后，`pgrep -fl node` 中没有 termbridge 相关进程；`pgrep -fl termbridge` 只有 `termbridged`、`termbridge-worker`、`termbridged mcp`。
2. 仓库中 `apps/` 只剩 `cli` 和（如果走 S3.2a）`codex-mcp`；`native/` 是 daemon、worker、MCP 的唯一实现。
3. 四套测试（`cargo test`、`npm test`、`test:integration`、`test:conformance`）全绿，且不再有 `:rust` / `:both` 变体，因为只有一种实现。
4. `docs/archive/RUST_REWRITE_REPORT.md` 第 3 节的基准用新的默认安装重跑一遍，数字写进本文件的附录。
