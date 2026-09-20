# 架构评审（修订稿，2026-09-14）

本稿取代此前两份调研（daemon 层、双 worker 与共享包）合并出的报告。每一条都对照代码核实过；原报告里说错或说重的地方先列在第 0 节，后面各节只写核实后的问题、决定和验收标准。

基线（开始修改前，工作区快照）：TS worker 集成测试 106 通过 / 2 跳过，Rust worker 集成测试 108 通过，Rust 单测 21 通过，TS 单测 222 个中 2 个失败（`install.test.ts` 缺 `dist`、`worker-socket.test.ts` 偶发，重跑均通过）。

## 0. 对原报告的更正

| 原报告的说法 | 核实结果 |
|---|---|
| daemon 在 index 落后时回写 `index.json`，“活 worker 正常写入时很常见” | 常见情况（只有末尾 segment 变大）走 `refreshStaleIndex`，只在内存里更新。回写只发生在 segment 集合不一致或非末尾 segment 大小变化时；两个 worker 切 segment 时都立即落盘 index，窗口很小。方向对（daemon 不该写 worker 目录），严重程度被高估 |
| `createdAt: stat.mtimeMs` 浮点只是 daemon 的问题 | Rust 自己的 rebuild 也一样（`created_at: f64`、`mtime_ms`），而且 rebuild 会丢掉 `positions`。如果直接把 `WorkerSchemas.disk` 接进读路径，两边重建出的 index 都会校验失败，所以要先修写入方 |
| `sweepOrphans` 把 boot 文件当 meta，会误删 meta | `sweepOrphans` 只在启动时运行，`listWorkerMetas()` 在第一个 `await` 之前同步完成，此时还没处理任何 IPC 请求，不会和进行中的 create 竞争。真正的问题是：spawn 失败路径不删 boot 文件，文件里有初始命令和额外环境变量，会一直留在磁盘上，doctor 还会把它算成孤儿 meta |
| 常量“没有测试对齐” | `WORKER_PROTOCOL_VERSION` 已由 `worker-contract.test.ts` 对齐；`PRODUCT_VERSION`、`IPC_PROTOCOL_VERSION`、各类 `MAX_*`、`SNAPSHOT_SCROLLBACK_LINES` 没有 |
| `markExited` 靠无 CAS 的补写，有竞态 | 补写与 CAS 在同一个同步 `registry.transaction` 里，不会被打断。之所以分两步，是为了让活动事件带上 `exit_code` 和原因；属于写法问题，不是竞态 |
| 启动时 `recover()` 之后再 `reconcile()`，可能杀两次进程 | `recover()` 对每个活跃行只有三种结局（重连、标 DETACHED、清理成 LOST），`reconcile()` 之后只会看到 worker 仍存活的行并跳过，kill 也有启动时间校验。它是多余的一遍，不会重复杀。“`processExists` 不校验启动时间、PID 复用会误判存活”这一点成立 |
| `terminal.resize`、`terminal.delete` 不在 `WRITE_METHODS` | 两个都在。真正的问题是缺 `generation` 时 `Number(undefined)` 得到 `NaN`，最后报成误导性的 `GENERATION_MISMATCH` |
| `npm test` 不跑 Rust，集成测试只能打一边 | 已有 `npm run test:integration:rust` 可以整套对 Rust 跑。缺的是它不先编译（可能测到旧二进制），也没有一次跑两边的入口 |
| 启动时哈希整棵源码树算 `build_id` 会阻塞 | 实测每个进程 8–19 ms，只做一次。不值得改，本稿不再列为问题 |
| `integration.sh` 生成权应移到 daemon | `docs/WORKER_PROTOCOL.md` 明确把 `integration.sh` 和标记文件定义为 worker 与自己 shell 之间的私有约定，daemon 从不读它们。移到 daemon 会给 boot 和 `run` 增加协议面，却不修正任何行为。真正的问题是 `runs.rs` 声称与 TS 逐字节一致却没有测试，改为用共享 golden 文件锁住两边 |
| 立即做 v3 线上协议（二进制帧、snake_case） | 生产环境跑的是 dist 加 TS worker。先做 v3 等于两个 worker 都要实现二进制帧，daemon 还要同时支持 v1/v2 的 JSON；原报告自己也承认不会立刻变慢，且没有测量数据。推迟，见第 5 节 |

## 1. 基线整理

- **A1** `review-artifacts/`（20 MB、800+ 文件）加入 `.gitignore`。
- **A2** 提交：`native/worker/`、`packages/worker-protocol/` 已被 31 个已修改的 tracked 文件依赖，必须和整个工作区作为一个整体提交，不能只提交这两个目录。提交由仓库所有者在验证通过后决定。

## 2. 契约收口

**B1 daemon 对 worker 目录只读**
- `loadOrRebuildIndex` 增加 `persist` 选项：只有 worker 自己的可写 store，以及 retention 清理已确认无主（无存活 worker）的目录才落盘；daemon 的只读打开、`refreshIndex`、`diskUsageBytes` 只在内存里重建。
- 只读 `OutputStore` 不再对日志目录做 `ensurePrivateDir`（那是 mkdir + chmod）。
- 验收：单测覆盖“只读打开一个 index 落后的目录，`index.json` 字节不变”。

**B2 index 时间戳为整数**
- TS 的 rebuild / refresh 取整；Rust `created_at`、`last_write_at` 改为 `u64`，反序列化兼容旧文件里的浮点。
- schema 增加 `timestamp()`：strict 模式要求非负整数（写入方契约），loose 模式接受非负有限数（读取旧文件）。

**B3 读路径统一经 schema 校验**
- `readWorkerMeta` / `listWorkerMetas`、`readTerminalExit`、checkpoint 读取、`readSavedRun`、`index.json` 解析全部改用 `WorkerSchemas.disk.*`，删除各自手写的校验。
- 校验失败的 meta 不参与接管和孤儿清理。

**B4 boot 文件**
- boot 文件移到 `state/workers/boot/<id>.json`，不再与 meta 同目录同后缀。
- 先解析 worker 可执行文件再写 boot；spawn 抛错、握手失败（create 与 respawn 两条路径）都删除 boot 文件。
- daemon 启动时清理超过 5 分钟的 boot 文件和旧版遗留的 `workers/*.boot.json`。
- 验收：集成测试让 worker 启动失败，断言 boot 文件不在磁盘上。

**B5 同一概念只定义一次**
- `packages/protocol` 的 `ScreenSnapshot`、`TerminalExit`、`CommandRun`、`RunStatus`、`TerminationReason` 全部由 `packages/worker-protocol` 的 schema 推导。
- 删除 `RUN_STATUSES`（保留 `RUN_STATUS_VALUES`）、`exit.ts` 手写的原因数组，以及 `sessions.ts` 里的 `dropped_bytes` 强转。

**B6 常量单一来源**
- 新增 `packages/protocol/constants.ts`（它同时覆盖客户端 IPC 协议版本，所以放在 protocol 包），只含字面量常量：产品版本、IPC 协议版本、worker 协议版本上下限、boot 版本、输入/读/搜索/帧/正则上限、快照滚动行数、屏幕历史上限。
- TS 各处从这里引用；Rust `build.rs` 解析该文件生成 `contract.rs`，缺任何一个常量就编译失败，常量文件也计入 `worker_build_id`。
- 单测断言 `package.json` 的 `version` 等于 `PRODUCT_VERSION`；契约测试断言两个 worker 报出的 `product_version` 和 `protocol_version` 等于 TS 常量。

**B7 worker 结果码枚举化**
- `send`、`run`、`search` 结果里的 `code` 取值集中定义为 `WORKER_RESULT_CODES`：strict schema 用枚举，loose 仍为字符串（兼容更新的 worker），daemon 侧去掉 `as` 强转。
- 不改线上值，不升协议版本。

**B8 shell 集成脚本锁定**
- `tests/fixtures/shell-integration/` 放 zsh/bash 的 `integration.sh` 和执行脚本 golden 文件，TS 单测和 Rust 单测（`include_str!`）分别与之比对。
- 修正 `runs.rs` 里“逐字节一致”的注释，说明由测试保证。

**B9 已知实现差异：能消除的消除，不能消除的加守门测试**

| 差异 | 决定 |
|---|---|
| 长行搜索切窗（Rust 按字节，TS 按 UTF-16） | Rust 改为按 UTF-16 单元切窗，结果完全一致；契约测试用超过 64 KiB、含非 BMP 字符的长行比对两边命中 |
| 屏幕历史上限（Rust 2000，TS 最多 20000） | `resolveWorkerConfig` 统一把 `scrollback_lines` 限制在 `MAX_SCREEN_HISTORY_LINES = 2000`。快照最多只显示 500 行，两边对外不可见的差别随之消失 |
| `wait_for_screen`（Rust 接收但忽略） | Rust 的屏幕模型在输出落盘时同步更新，语义本来就满足。补文档说明，并加契约测试：输出落盘后带 `wait_for_screen` 的 inspect 在两边都能看到该输出 |
| `soft_stop.child_states` 格式 | TS 改为与 Rust 相同的 `"<pgid> <状态字母>"` |
| 正则引擎（Rust `regex` 不支持环视/反向引用） | 保留为文档化差异（统一需要单一引擎，属于产品决定），加按实现分流的守门测试 |
| 会话级清理范围 | 保留为文档化差异（TS 读不到会话 id），现有测试改用统一的实现判定 helper |

**B10 测试基建**
- 新增 `tests/helpers/worker-impl.ts`（`workerImpl()`、`onlyWorker()`）。
- `test:integration:rust` 先编译 Rust；新增 `test:integration:both`。

## 3. Daemon 结构

**C1 拆出 `WorkerSupervisor`**（`apps/daemon/worker-supervisor.ts`）
- 持有 live map、spawn 与握手（含 boot 清理）、接管、重连、连接丢失、清理、shutdown、心跳、配置推送、重新接管、孤儿清理。
- `SessionManager` 只保留终端语义、权限、租约和读写。

**C2 原生标签独立**：`apps/daemon/native-sessions.ts` 承担 Windows 原生标签的 inspect/read/wait/search/只读拒绝，`SessionManager` 每个公开方法只剩一行分派。

**C3 读格式化独立**：`formatRead`、屏幕裁剪等纯函数移到 `apps/daemon/read-format.ts`。

**C4 状态机成为唯一状态写者**
- `Registry.update` 的参数类型去掉 `status`；新建（`markCreated`）、重生（`markRespawned`，CAS 自 RUNNING/DETACHED/EXITED/LOST）、退出、丢失、删除全部经状态机。
- 删除从未写入数据库的 `CREATING`。
- `markExited` 一次 CAS 写完状态和退出字段，活动事件内容不变。

**C5 统一进程身份判定**
- 存活判断统一用 pid + 启动时间（`processMatchesStart`）：worker 健康、`syncRun`、`workerPidExists`、重新接管都改用它。
- 删除 `registry.reconcile()` 及其在 `main.ts` 的调用，`recover()` 已覆盖全部活跃行；registry 不再做进程判断。

**C6 拆分 `packages/security`**（删除原包，不留转发 barrel）

| 新包 | 内容 |
|---|---|
| `state-paths` | 状态根、各类文件路径、socket 目录、LaunchAgent 标签（纯路径计算） |
| `config` | 配置类型、默认值、加载、保存、告警 |
| `auth` | token 生成、比较、读取 |
| `worker-meta` | meta 读写列举（经 schema 校验） |
| `fs-safe` | 原子写、私有目录、状态树符号链接防护、权限收紧、state 目录初始化与备份排除、daemon pid 文件（这些都要写状态树，放在 `state-paths` 会形成循环依赖） |
| `project-scope` | 路径规范化、allowed_roots、git 根探测 |

执行子进程的 helper 移入 `platform`，`processExists` 移入 `process-control`。

**C7 TS worker 只用 boot 里的路径**
- 启动时把状态根钉在 `boot.paths.state_root`，meta、日志、退出、checkpoint、run 目录、token、socket 全部使用 boot 给出的路径。
- 删除重算路径再比对的 `assertBootPaths`，同步更新协议文档第 1 节。

**C8 客户端 IPC 建 schema**
- 新增 `packages/client-protocol`：每个方法的参数用 zod 描述，逐项保持现有的类型转换语义；`ipc.ts` 的 240 行 `switch` 改为表驱动。
- 写操作缺少或非法的 `generation` 返回 `INVALID_ARGUMENT`，不再报成 `GENERATION_MISMATCH`。

**C9 分层**
- 新增 `packages/entrypoints`（仓库根定位、入口文件、`launchArgs`、claim 粘贴命令）。daemon 不再依赖 `ipc-client` 的这些函数，`workerEntry` / `daemonEntry` 的重复实现合并。
- daemon 用 `DaemonClient` 与对等 daemon 通信（启动接管）属于正当的客户端用法，保留。

**C10 事件循环阻塞**
- registry 打开时的忙等改为 `Atomics.wait`，不再空转 CPU。
- `health` / `doctor` 的进程祖先检查改为异步 `ps`。
- 每次状态变更同步写 sqlite 不改：`node:sqlite` 只有同步 API，写入很小且在 WAL 下。

**C11 数据库迁移**
- 按 `PRAGMA user_version` 逐步迁移，每一步幂等（旧 daemon 可能把版本号写回 2）。
- 新一步删除从未写入的 `log_path`、`screen_checkpoint_path` 两列；activity 表的建表并入迁移。

**C12 死代码**：`apps/worker/exclusive-run.ts` 及其单测、`LiveSession.workerImpl`、`apps/daemon/process-tree.ts`（并入 `process-control`，只保留一套 `ps` 解析入口）。

## 4. 执行顺序

1. A1，B1–B4（契约文件与读写边界），B5–B7（类型、常量、结果码）。
2. C6（拆包，机械改动，先做以免后续每步都改 import），C9。
3. C4、C5、C1–C3（daemon 结构）。
4. C7、C8、C10–C12。
5. B8–B10（守门测试与差异消除），更新 `docs/WORKER_PROTOCOL.md` 与 `native/worker/README.md`。

每步结束跑 `tsc`、TS 单测、Rust 单测；每个大阶段结束两边各跑一遍集成测试。

## 5. 明确推迟，附前置条件

| 事项 | 为什么不现在做 | 前置条件 |
|---|---|---|
| v3 线上协议：`terminal.output` / `read` 二进制帧、去 base64、`read`/meta/index 改 snake_case | 两个 worker 都要实现，daemon 要同时支持 JSON 与二进制；没有证据表明它是瓶颈；落盘字段改名还要求 daemon 长期双读 | 压测证明 JSON/base64 是大输出场景的主要开销；并决定先退役 TS worker，只改一份实现 |
| 统一正则引擎 | 需要选定唯一引擎（daemon 侧 JS 或 worker 侧 Rust），会改变其中一边用户可见的正则能力 | 产品决定 |
| 退役 TS worker、Windows 上的 Rust worker、daemon 换语言 | 产品与平台决定 | 本稿第 2–3 节完成 |
