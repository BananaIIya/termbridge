# S2 执行计划：删除 TypeScript daemon / worker

日期：2026-09-16。上位计划见 [RUST_PHASE2_PLAN.md](RUST_PHASE2_PLAN.md) 第 5 节，测试分类见 [tests/MIGRATION.md](../tests/MIGRATION.md)。本文只回答"按什么顺序、动哪些文件、每步怎么验证"。

## 0. 前提与结论

2026-09-16 的逐层核对（IPC 31 方法、worker RPC 15 方法、4 种客户端通知、9 种诊断事件、全部 `TERMBRIDGE_*` 环境变量、config 四段、main 循环、shell integration / checkpoint / caffeinate）结果是 **Rust 与 TS 功能面 1:1，没有需要再迁的功能**。S2 是纯删除 + 测试改造，不写新功能。

三个决策，本文按此执行：

| 决策 | 选择 | 理由 |
|---|---|---|
| `TERMBRIDGE_DAEMON_IMPL=typescript` 回退 | **删除** | 保留它就不能删 `apps/daemon`；S1 观察期已过，本机 LaunchAgent 跑 Rust 无异常。回退手段改为 `git revert` |
| Windows 专用包 (`native-console`、`windows-process`) | 移 `attic/`，不删 | 上位计划第 7 节 |
| 参照实现 | `tests/conformance/golden/ts-daemon.json` | 行为疑问查 git history，不留可运行 TS |

## 1. 现状清单（动手前冻结）

### 1.1 还绑着 TS 内部 API 的测试

**集成测试 10 个**（上一轮报告说"已全部迁完"是错的，这些用的是 `await import`，被漏数了）：

| 文件 | 依赖 | 去向 |
|---|---|---|
| `extensions.test.ts` | Registry / SessionManager / IpcServer | 黑盒 `startDaemon` |
| `review-fixes.test.ts` | 同上 + `buildDoctor` | 黑盒；`buildDoctor` → `terminal.doctor` |
| `report-regressions.test.ts` | 同上 + `formatRead` + F18 native 段 | 黑盒；`formatRead` → `terminal.read`；F18 随 Windows 进 attic |
| `worker-loss-invariant.test.ts` | Registry / SessionManager / IpcServer | 黑盒 |
| `worker-config-push.test.ts` | Registry / SessionManager | 黑盒；用 `config.json` 热更新 + `terminal.diagnostics` 断言 |
| `stability-recovery.test.ts` | 同上 + `WorkerClient` + **`node-pty` 驱动 `termbridge attach`** | 黑盒；attach 段改为"在 TermBridge 终端里跑 `termbridge attach`"（见 P2） |
| `native-send-contract.test.ts` | Registry / SessionManager + native-console | 随 Windows 进 `attic/tests/` |
| `worker-contract.test.ts` | `spawnWorkerProcess` / `waitForWorker` / `workerBoot` + `WorkerClient` | 新 helper `tests/helpers/worker-process.ts`（见 P2） |
| `posix-terminal.test.ts` | 同上 + `terminal-core` | 同上；`spawnManagedPty` 段删（Rust `pty.rs` 已有单测） |
| `worker-flush.test.ts` | 同上 | 同上 |

另有 `tests/macos-launch-agent.ts:31` 硬编码 `dist/apps/daemon/main.js`。

**单元测试 13 个**：

| 文件 | 类 | 处理 |
|---|---|---|
| `terminal-state.test.ts`、`registry.test.ts`、`scope.test.ts` | B | Rust 已覆盖（S0.6）→ 删 |
| `exit-persistence.test.ts` | B | 补 `state.rs` `mark_exited` 的 signal 列断言 → 删 |
| `activity-store.test.ts` | B | 补 `activity.rs` cursor / gap / `MAX_PROJECT_EVENTS` 截断 → 删 |
| `create-admission.test.ts` | B | 补 `sessions.rs` 创建槽 CAS → 删 |
| `output-pump.test.ts` | B | 对照补 `pump.rs` → 删 |
| `worker-protocol.test.ts` | B / Keep | schema 段留（`packages/worker-protocol` 保留）；`WorkerClient` / `mixedWorkerBuild` 段：前者删，后者补 `features.rs` 单测 |
| `review-report.test.ts` | 拆 | Registry / TerminalStateMachine 段删；native-console 段进 attic；其余（install-files / codex-app-server / process-control）留 |
| `ipc-client.test.ts` | 拆 | 删 `WorkerClient` 段 |
| `instance-lock.test.ts`、`registry-lock.test.ts`、`worker-socket.test.ts` | C | 删 |

### 1.2 包的去向（按 CLI + MCP 的传递依赖闭包算出）

保留（`apps/cli` + `apps/mcp-server` 可达）：`auth`、`codex-app-server`、`command-runs`、`config`、`diagnostics`、`entrypoints`、`fs-safe`、`ipc-client`、`platform`、`process-control`、`project-scope`、`protocol`、`state-paths`、`worker-meta`、`worker-protocol`。

| 包 | 处理 | 相关测试 |
|---|---|---|
| `client-protocol` | 删（只有 TS daemon 用；Rust `params.rs` 自带） | `client-protocol.test.ts` 删 |
| `output-store` | **只留读侧**：`exit.ts` 的 `readTerminalExit`、journal 读取。删 `OutputStore` 写入 / `sweepRetention` / `diskUsageBytes` | `output-store.test.ts`、`storage-recovery.test.ts` 删（Rust `store.rs` 1.1k 行含测试）；集成测试继续用读侧校验磁盘产物 |
| `screen-model` | 删 | `screen.test.ts` 删（Rust `screen.rs`）；`checkpoint.ts` 的读函数并入 output-store 读侧 |
| `terminal-core` | 删 | `managed-env.test.ts` 删（`pty.rs` 已有 env 脱敏测试）；`proxy-env.test.ts`、`hidden-exec.test.ts` 的 Windows 段随 attic |
| `session-transcript` | 删 | `session-transcript.test.ts` 删 |
| `project-tasks` | 删 | `project-tasks.test.ts` 对照 `tasks.rs` 补测后删 |
| `security` | 空目录，删 | 无 |
| `native-console`、`windows-process` | 移 `attic/packages/` | `native-console.test.ts`、`windows-process.test.ts` 移 `attic/tests/`；`tests/helpers/cleanup.ts` 的 `killProcessTree` 改用 `process-control` |

### 1.3 Rust 侧要改的三处

这是唯一涉及 Rust 代码的部分，改动都很小：

| 文件 | 现状 | 改法 |
|---|---|---|
| `native/daemon/src/spawn.rs:95-103` | worker 找不到时回落 `node dist/apps/worker/main.js` | 删 `WorkerProgram::Node` 分支，直接 `Err("no worker binary: set TERMBRIDGE_WORKER_BIN or install termbridge-worker next to termbridged")` |
| `native/daemon/src/daemon.rs:46` | `repo_root()` 用 `apps/daemon` 目录存在判断仓库根 | 改为 `package.json` + `native/Cargo.toml` |
| `native/daemon/src/doctor.rs:180` | `worker_impl` 根据 `worker_program()` 可能报 `typescript` | 只剩 `rust`；字段保留（golden 里有） |

各模块头注释里的 "(apps/daemon/xxx.ts)" 改为 "formerly apps/daemon/xxx.ts, removed in S2"，方便日后查 git history。

### 1.4 依赖与脚本

- `package.json`：删 `node-pty`、`@xterm/headless`、`postinstall`(prepare-pty)；删 `daemon`、`test:integration:typescript`、`test:conformance:typescript` 脚本；`test:integration` / `test:conformance` / `test:parity` 去掉 `env -u TERMBRIDGE_DAEMON_IMPL`
- `scripts/prepare-pty.mjs` 删；`scripts/bench-daemon.ts` / `bench-output.ts` 删 TS 分支
- `packages/entrypoints/index.ts`：删 `daemonEntry` / `workerEntry` / `preferTypescriptDaemon` / `launchedDaemonImpl`；`daemonLaunch()` 找不到二进制时**报错**而不是回落 Node
- `apps/cli/install.ts`：删 "TERMBRIDGE_DAEMON_IMPL=typescript keeps the Node daemon" 分支；`nativeDaemonSource()` 找不到就 install 失败并提示 `npm run build`
- `tests/helpers/daemon-process.ts` 的 `daemonImpl()`、`tests/helpers/worker-impl.ts` 的 `workerImpl()` / `onlyWorker()`：调用方全部改为无条件；helper 删掉

## 2. 步骤

严格按顺序，每步结束跑对应验证，绿了再进下一步。每步一个 commit，方便单步 revert。

### P0 基线（半天）

1. `git stash`/commit 当前工作区，打 tag `pre-s2`
2. 跑全套并记录耗时和用例数，作为 P6 对照：
   ```
   cargo test --workspace --manifest-path native/Cargo.toml
   npm run lint:native
   npm test
   npm run test:integration
   npm run test:conformance
   npm run test:parity
   ```
3. 重新生成一次 `golden/ts-daemon.json` 确认与提交版一致（TS daemon 最后一次机会）

### P1 Rust 去掉对 Node 的假设（半天）

改 1.3 的三处。验证：

```
cargo test --workspace --manifest-path native/Cargo.toml
npm run lint:native
npm run test:conformance        # doctor 的 worker_impl 仍为 "rust"
```

顺带把 `spawn.rs` 里 `.current_dir(repo_root())` 改为 `state_root()`：worker 的 cwd 不该依赖仓库位置。

### P2 集成测试收尾（2 天，工作量最大的一步）

**P2.1 新 helper `tests/helpers/worker-process.ts`**（测试专用，不进产品代码）：

- `writeWorkerBoot(dir, overrides)`：按 `packages/worker-protocol` 的 `WorkerBoot` schema 写 boot 文件
- `spawnNativeWorker(boot)`：起 `native/target/release/termbridge-worker`，返回 pid + socket 路径
- `WorkerTestClient`：长度前缀 JSON-RPC，只需 `request()` / `notify()` / `onNotification()`，约 80 行；从 `apps/daemon/worker-client.ts` 抽最小子集，不带重连逻辑

这个 helper 让 `worker-contract` / `posix-terminal` / `worker-flush` 保持"直接测 worker"的粒度，不用退化成经 daemon 的黑盒。

**P2.2 7 个 daemon 级测试改 `startDaemon`**：`extensions`、`review-fixes`、`report-regressions`、`worker-loss-invariant`、`worker-config-push`、`stability-recovery`。模式同已迁完的 `daemon.test.ts`：

- 内部状态断言 → `terminal.diagnostics`（`recent_transitions`、`connection_diagnostics` 已有）
- `buildDoctor` → `terminal.doctor`
- `formatRead` → `terminal.read` 各 format
- 需要"杀 worker / 断 pipe"的：读 `workers/<id>.json` 拿 pid，`process.kill`

**P2.3 `stability-recovery` 的 attach 段**：现在用 `node-pty` 起 `termbridge attach`。改法：`terminal.create` 一个 TermBridge 终端，`terminal.send` 执行 `termbridge attach --id <目标>`，再 `terminal.read` 这个外层终端的 screen 断言。既去掉 `node-pty`，又真实覆盖 CLI attach 路径。

**P2.4** `native-send-contract.test.ts` → `attic/tests/integration/`；`report-regressions` 的 F18 段同去。

**P2.5** `tests/macos-launch-agent.ts` 改用 `daemonLaunch()`。

验证：

```
npm run test:integration
rg "apps/(daemon|worker)" tests/integration tests/*.ts   # 零匹配
```

### P3 单元测试（1 天）

按 1.1 表处理 13 个文件。B 类先在 Rust 补测再删 TS，顺序：

1. `state.rs`：`mark_exited` 写 `exit_signal` 列（对照 `exit-persistence.test.ts`）
2. `activity.rs`：cursor 编解码、gap 标记、`MAX_PROJECT_EVENTS` 截断（对照 `activity-store.test.ts`）
3. `sessions.rs`：`try_reserve_create_slot` 并发 CAS（对照 `create-admission.test.ts`）
4. `pump.rs`：对照 `output-pump.test.ts` 逐条核对已有覆盖，缺的补
5. `features.rs`：`mixed_worker_build`（对照 `worker-protocol.test.ts`）
6. `tasks.rs`：对照 `project-tasks.test.ts`

每补完一个跑 `cargo test -p termbridge-daemon <module>`，然后删对应 TS 测试。

验证：

```
cargo test --workspace --manifest-path native/Cargo.toml
npm test
rg "apps/(daemon|worker)" tests   # 零匹配
```

### P4 删代码与依赖（半天）

到这一步 `rg "apps/(daemon|worker)" apps packages tests scripts` 应已零匹配（docs 除外），删除是机械操作：

1. `git rm -r apps/daemon apps/worker`
2. `git mv packages/native-console packages/windows-process attic/packages/`；`tests/unit/native-console.test.ts`、`windows-process.test.ts` → `attic/tests/unit/`
3. `git rm -r packages/client-protocol packages/screen-model packages/terminal-core packages/session-transcript packages/project-tasks packages/security`
4. `packages/output-store`：删 `index.ts` 写入侧，保留 `exit.ts` + 新 `read.ts`（journal / checkpoint 读取）
5. 1.4 的 `package.json` / `scripts` / `entrypoints` / `install.ts` / helpers 改动
6. `rm -rf node_modules && npm ci` 确认不再触发原生编译
7. `attic/README.md`：说明这些是 Windows 代码，随 Windows 决策处理，当前不编译不测试；`tsconfig.json` exclude `attic/`

验证：

```
npm run typecheck
npm run build
npm test && npm run test:integration && npm run test:conformance && npm run test:parity
rg "apps/daemon|apps/worker|node-pty|@xterm/headless|TERMBRIDGE_DAEMON_IMPL" --type ts --type js -g '!attic/**' -g '!docs/**'   # 零匹配
```

### P5 文档（半天）

- `INSTALL.md`、`HANDOFF.md`、`TROUBLESHOOTING.md`：删 `TERMBRIDGE_DAEMON_IMPL=typescript` 相关段落；"daemon_impl 显示 typescript" 的排障项改为"找不到 libexec/termbridged"
- `archive/ARCHITECTURE_REVIEW.md`、`WORKER_PROTOCOL.md`、`archive/RUST_REWRITE_REPORT.md`：`apps/daemon/*.ts` 引用改为 git history 指引
- `native/daemon/README.md`、`native/worker/README.md`：删 TS 对照段和 "Known differences"（已无另一实现可比）
- `docs/WINDOWS.md`：标注"当前版本不支持，代码在 attic/"
- `RUST_PHASE2_PLAN.md` 进度行更新；`tests/MIGRATION.md` 标记完成

### P6 验收（半天 + 真机）

1. 上位计划 5.3 的四条全部满足
2. 与 P0 对比：`cargo test` 用例数 ≥ P0 + P3 新增数；`npm test` 用例数减少的部分能在 MIGRATION.md 里逐条对上
3. 真机：`npm run build && termbridge install`，`termbridge doctor` 看 `daemon_impl`/`worker_impl` 均为 `rust`，`pgrep -fl node | grep -i termbridge` 为空（MCP 除外，S3 处理）
4. 干净目录 clone 后 `npm ci` 在无 Xcode CLT 的环境成功（可用 `PATH` 里去掉 `cc` 模拟）

## 3. 时间

| 步 | 估时 |
|---|---|
| P0 | 0.5 天 |
| P1 | 0.5 天 |
| P2 | 2 天 |
| P3 | 1 天 |
| P4 | 0.5 天 |
| P5 | 0.5 天 |
| P6 | 0.5 天 |
| 合计 | ~5.5 天 |

P2 是唯一有不确定性的：10 个测试里 `stability-recovery`（640 行、含 attach 交互）和 `report-regressions`（多个回归段）可能各多花半天。

## 4. 风险

| 风险 | 处理 |
|---|---|
| 某个 TS 白盒断言在黑盒下表达不了 | 优先扩 `terminal.diagnostics` 返回字段（golden 允许新增字段，`ALLOWED_EXTRA` 已有机制）；仍不行的写进 MIGRATION.md 说明为何删除 |
| 删 `output-store` 写入侧后读侧与 Rust `store.rs` 的 journal 格式漂移 | `worker-contract.test.ts` 用读侧校验 Rust 写的文件，本身就是格式契约测试；保留 |
| `attic/` 代码日后腐烂 | 明确不维护；Windows 若重启是独立阶段，届时按 git history 重建比修补更快 |
| `npm ci` 移除 `node-pty` 后某处仍 `require("node-pty")` | P4 的 `rg` 验收项覆盖；`typecheck` 也会报 |
| 删除后发现 Rust 行为缺口 | `git revert` 对应 commit 即可恢复 TS 可运行状态；`golden/ts-daemon.json` 不删 |

## 5. 需要你做的

只有两件：

1. P0 前确认上面第 0 节的三个决策
2. P6 后用几天日常 Codex，有异常看 `~/Library/Application Support/TermBridge/diagnostics.jsonl` 里 `daemon_error` / `worker_lost`

Rust 部分（P1 三处小改、P3 六个模块的单测）全部由我完成，每个都有对应的 TS 测试作对照，不需要你审 Rust 代码；审 `cargo test` 的输出行数和 MIGRATION.md 的对应关系就够。
