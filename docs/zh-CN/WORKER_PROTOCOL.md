[English](../WORKER_PROTOCOL.md)

# Daemon ↔ Worker 协议

契约用 TypeScript（zod）写成，实现只有一套：Rust worker（`native/worker`）与 Rust daemon（`native/daemon`）。schema 是可执行的规格——契约测试拿它校验 Rust 进程在 socket 和磁盘上的每一个字节。

| 角色 | 位置 |
|---|---|
| 事实来源（zod schema） | `packages/worker-protocol/index.ts` |
| 版本与上限常量 | `packages/protocol/constants.ts`（Rust 由 `native/common/build.rs` 生成 `contract.rs`，缺一个就编译失败） |
| 测试侧 daemon 替身：校验每个回复和通知 | `tests/helpers/worker-client.ts`（`call()` / `notify()` / `onNotification`），`tests/helpers/worker-process.ts` 负责起进程 |
| Rust 镜像 | `native/worker/src/wire.rs`（方法、通知）；`native/common/src/wire.rs`（`Run` 等落盘结构）、`boot.rs`（boot 文件）、`store.rs`（日志段与 index），worker 和 Rust daemon 共用 |
| Rust daemon 侧 | `native/daemon/src/worker_client.rs`、`supervisor.rs`、`spawn.rs`（`TERMBRIDGE_WORKER_BIN` 或 daemon 同目录的 `termbridge-worker`，见 [native/daemon/README.md](../../native/daemon/README.md)） |
| 守门测试 | `tests/integration/worker-contract.test.ts`：结果按 **strict** schema 校验，落盘文件用 `tests/helpers/reference/`（只读的测试用参考读取器，按 schema 校验，用来交叉核对落盘格式）读回 |

daemon 用宽松（loose）schema，未知字段透传；契约测试用严格（strict）schema，任何没写进 schema 的字段都会让测试失败。

## 1. 启动：boot 文件

daemon 把 `state/workers/boot/<id>.json`（0600，与 meta 文件分目录）写好，再用环境变量 `TERMBRIDGE_WORKER_BOOT` 把路径传给 worker。worker 读完立即删除，被拒绝时也删除，因为文件里有初始命令和额外环境变量。worker 没能读到它时（spawn 抛错、握手失败），daemon 在失败路径上删除；daemon 启动时还会清理超过 5 分钟的残留 boot 文件，包括 `state/workers/boot/` 下的和直接放在 `state/workers/` 下的 `*.boot.json`。

worker **不从 `TERMBRIDGE_HOME` 推导任何状态路径，也不读 `config.json`**。状态树布局和配置只归 daemon 管，全部解析好放进 boot 文件：

| 字段 | 含义 |
|---|---|
| `boot_version` | 当前为 `2`。不一致时 worker 以退出码 2 退出，stderr 写明原因 |
| `id` / `generation` / `command` / `cwd` / `cols` / `rows` / `keep_awake` / `env` | 终端本身 |
| `daemon_build_id` | 拉起它的 daemon 构建，用于 `runtime.build_id` |
| `paths.state_root` | 状态根目录。启动完成后 worker 不会重建它 |
| `paths.watch_state_root` | 为 true 时，状态根被删除或替换，worker 立即退出（显式设置了 `TERMBRIDGE_HOME` 时为 true） |
| `paths.socket` / `token_file` / `diagnostics_file` / `workers_dir` / `meta_file` / `log_dir` / `exit_file` / `checkpoint_file` / `run_dir` | worker 读写的每一个位置 |
| `config.*` | 见 §6 |

worker 只使用 boot 里给出的路径：启动时把状态根和诊断文件钉在 boot 的值上（`native/worker/src/main.rs`），此后私有目录防护等仍然参考状态根的辅助函数也与 daemon 一致。

worker 读取的环境变量：`TERMBRIDGE_WORKER_BOOT`、`TERMBRIDGE_WORKER_ID`（只用于在 panic 诊断里标注终端；daemon 还会设置 `TERMBRIDGE_GENERATION`，worker 不读它）、`TERMBRIDGE_SHELL` / `TERMBRIDGE_ZDOTDIR`（选择 shell 及其 zsh 配置目录；没有 `TERMBRIDGE_ZDOTDIR` 时，宿主的 `ZDOTDIR` 只有位于 `TERMBRIDGE_HOME` 之下才保留，这是 worker 对 `TERMBRIDGE_HOME` 的唯一用途）、`TERMBRIDGE_WORKER_ORPHAN_MS`、`TERMBRIDGE_DIAGNOSTICS`（`off` 关闭，`verbose` 打开逐请求记录），以及测试开关 `TERMBRIDGE_TEST_FAIL_JOURNAL_OPEN`。`TERMBRIDGE_WORKER_BOOT` 不会传给 shell。

## 2. 传输

- 使用 Unix socket `paths.socket`，socket 文件 0600，目录 0700。帧格式为 4 字节大端长度加 UTF-8 JSON，单帧上限 16 MiB。
- 运行在沙箱配置下的对端（macOS 上对 socket 对端 pid 做 `sandbox_check`），或读不到 pid 的对端，在注册前就被拒绝：worker 不读任何帧、不发 JSON-RPC 回复，直接关闭连接，不论它持有什么 token。调用方只会看到连接被关闭。worker 会在自己的 stderr 日志（`workers/<id>.log`）写一行说明原因（每 5 秒最多一行），并记录 `ipc_rejected`（stage `peer_sandboxed`，带 worker id 和 generation）。自身处于沙箱的 daemon 会被所有 worker 拒绝，所以 `termbridged` 在沙箱里拒绝启动（退出码 77）。
- 消息是 JSON-RPC 2.0，每条都带 `auth`（`auth.token` 的内容，常量时间比较）。替换 token 文件即可轮换密钥。
- 没有 `id` 的消息是通知。worker 只处理 `send` 和 `unsubscribe` 两种通知，不合规的通知直接丢弃。`subscribe` 必须是请求：作为通知发来时同样丢弃，不会开始推送 `terminal.output`。daemon 转发终端输入一律用带 `id` 的 `send` 请求（包括客户端以通知发来的 attach 按键），worker 的拒绝会作为 `terminal.input_rejected` 回到该客户端；只有 `unsubscribe` 以通知发送。daemon 给单个 worker 最多排队 1 MiB 或 1024 条消息，放不下的不发送，客户端收到 `RESOURCE_EXHAUSTED`；队列满不计为心跳丢失。

| 错误码 | 含义 |
|---|---|
| `-32601` | 未知方法，消息为 `unknown method <name>`，`data.code` 为 `INVALID_ARGUMENT` |
| `-32602` | 参数不合规，`data.code` 为 `INVALID_ARGUMENT`。**不做类型转换**：数字字段传字符串、正整数字段传 0、params 不是对象，都会返回这个错误 |
| `-32603` | 处理失败。`data.code` 为 `RESOURCE_EXHAUSTED`（EMFILE/ENFILE/ENOSPC/ENOMEM）或 `INVALID_ARGUMENT`；软停止的 Ctrl+C 送不出去时为对应的输入错误码（输入队列满为 `RESOURCE_EXHAUSTED`，PTY 写入失败为 `WORKER_UNREACHABLE`） |
| `-32001` | 认证失败，没有 `data` |

`send`、`run`、`search` 结果里的 `code` 以及错误的 `data.code` 取自 `WORKER_RESULT_CODES`（`OK`、`INVALID_ARGUMENT`、`TERMINAL_EXITED`、`RUN_BUSY`、`RUN_NOT_READY`、`INPUT_UNCONFIRMED`、`RESOURCE_EXHAUSTED`、`SEARCH_FAILED`、`WORKER_UNREACHABLE`）。`WORKER_UNREACHABLE` 表示 PTY 输入不可用：写入失败且一个字节都没写进去，或之前的写入已经失败；部分写入是 `INPUT_UNCONFIRMED`。strict schema 把 worker 限制在这个集合里；daemon 的 loose schema 接受任意字符串，并用 `reasonCodeOr`（Rust 里是 `native/daemon/src/results.rs` 的 `code::or`）把不认识的值归为调用方给定的默认码。

## 3. 版本、能力与构建

- `WORKER_PROTOCOL_VERSION = 2`。`ping` 返回 `protocol_version`、`worker_impl`（当前恒为 `rust`）、`worker_build_id`、`capabilities`。
- `ping` 里没有 `protocol_version` 的 worker 视为版本 1。daemon 仍然接管它，只是不向它推送 `config.update`（它没有声明这个能力）。
- 版本超出 daemon 支持的范围（`MIN_WORKER_PROTOCOL_VERSION..WORKER_PROTOCOL_VERSION`）时，接管失败，错误为 `worker speaks protocol <n>; this daemon supports 1..2`；新拉起的 worker 直接判定启动失败，错误里附上 worker 日志。
- **兼容规则**：只新增可选字段时不升版本；改名、删除字段、改类型或改变方法语义，都必须升版本。
- 构建标识有两个：
  - `runtime.build_id`：拉起 worker 的 daemon 的构建（来自 boot 文件）。
  - `runtime.worker_build_id`：可执行文件自身的构建，`build.rs` 算出的源码哈希，可以用 `termbridge-worker --build-id` 查看。
  - daemon 的 `terminal.diagnostics` 在两种情况下报 `mixed_builds`：运行中 worker 的 `runtime.build_id` 与当前 daemon 的构建不同，或其 `runtime.worker_build_id` 与磁盘上 `termbridge-worker` 报告的值不同。所以只重新编译了 Rust 二进制时，已经在跑的旧 worker 也会被标记出来。

## 4. 方法

参数和结果的完整定义以 schema 为准，下表只列语义。

| 方法 | 参数 | 语义 |
|---|---|---|
| `ping` | — | 身份（pid、generation、ptyPid）、`durable_seq`、`exited`、版本与能力 |
| `inspect` | `scrollback_lines?`（null 或省略表示全部）、`include_recent_ansi?`（false 时省略 `recent_output`）、`wait_for_screen?` | 屏幕快照、持久化状态、最近输出、命令集成状态 |
| `read` | `from_seq?`、`from_offset?`、`max_bytes?`、`max_lines?` | 按 seq 读日志，事件 payload 为 base64。字段名沿用驼峰（`nextSeq` 等），属于版本 1 遗留，改名需要升版本 |
| `search` | `query`、`regex?`、`max_hits?`、`from_seq?` | 结果为 `{ok:true,hits}` 或 `{ok:false,code:"SEARCH_FAILED",message}` |
| `send` | `text`、`submit?` | 结果为 `{ok,code,message,next_seq}`。NUL、超长、空文本（未带 `submit`）等内容问题返回 `ok:false`，不是 RPC 错误 |
| `resize` | `cols`、`rows`（正整数，worker 会钳到 20–400 和 5–120） | 返回实际生效的尺寸 |
| `stop` | `force?` | 软停止发 Ctrl+C，Ctrl+C 送不出去时返回 `-32603` 错误而不是成功；强制停止先挂断 shell，再结束整个会话，先回复后执行 |
| `shutdown` | — | 先回复，再停止、落盘、广播退出后结束进程 |
| `subscribe` / `unsubscribe` | — | 是否接收 `terminal.output` |
| `run` | `run`（CommandRun） | 提交跟踪命令。参数结构不合规返回 -32602；内容不合规（id 或 generation 对不上）返回 `ok:false, INVALID_ARGUMENT` |
| `run.get` | `run_id` | 读取已保存的 run，没有时为 null |
| `diagnostics` | — | `runtime`、持久化状态、内存 |
| `set_keep_awake` | `keep_awake` | 持有或释放防睡眠断言 |
| `config.update` | `config` | 协议 2，能力 `config.update`，见 §6 |

## 5. 通知

| 通知 | 接收方 | 说明 |
|---|---|---|
| `terminal.output` | 已 subscribe 的客户端 | 一批已落盘的输出 |
| `terminal.seq` | 所有已认证客户端，节流 25 ms | 持久化水位 |
| `terminal.run` | 所有已认证客户端 | 跟踪命令状态变化 |
| `terminal.exit` | 所有已认证客户端 | shell 结束。worker 先写 `paths.exit_file`，再广播 |

daemon 丢弃不合规的通知并记录诊断 `worker_protocol`，丢弃不会丢状态：输出和水位在下一次 read/ping 时补上，run 已由 worker 落盘，没收到的退出会在 worker 进程消失后从退出文件恢复。所有有序退出都会广播；只有 worker 被 SIGKILL 或关键任务崩溃（没有走到 finalize）时，daemon 才记录 LOST。

退出排空期间 reader 和日志写入继续协作，直到 EOF 且队列为空，或排空预算耗尽。`output_complete` 只有在 reader 正常结束且无待写、丢弃输出时才为 true。`output_unread: true` 表示仍有数量未知的未读/未交接输出，此时 `unpersisted_bytes` 只是已知未持久化字节数的下界。旧退出文件可省略 `output_unread`。

输入写入失败不会返回成功；部分写入返回 `INPUT_UNCONFIRMED`。入队回执明确标为 queued。`diagnostics` 里可选的 `pending_input_bytes`、`input_error` 用于查询待写字节及异步写入失败。注意：一个字节都没写进 PTY 就失败，或之前已有写入失败时，`send` 返回的码是 `WORKER_UNREACHABLE`，它不在 `WORKER_RESULT_CODES` 里。

## 6. 配置下发

- boot 文件带完整的 `config`：`max_memory_bytes`、`max_segment_bytes`、`retention_max_disk_bytes`（`max_disk_mb_total / max_total`）、`retention_max_age_ms`、`scrollback_lines`、`checkpoint_interval_ms`、`allowed_shells`。换算由 daemon 完成（`native/daemon/src/config.rs` 的 `Config::worker_config`，与 schema 包里的 `resolveWorkerConfig()` 一致），worker 不再自己算。
- 运行中只有两个保留配额（`retention_max_disk_bytes` 和 `retention_max_age_ms`）会在下一次清理时生效（下一次写日志，或终端空闲时每分钟一次的清理），其余字段只在启动时读取。
- daemon 在接管 worker 时，以及每次心跳（3 s）时，把当前配置与上次推送给该 worker 的比较，有变化才发 `config.update`。修改 `config.json` 后，大约一个心跳内送达正在运行的终端。
- 没有 daemon 连着的孤儿 worker 收不到更新，继续使用最后一次拿到的配置。

## 7. 落盘格式

daemon 读这些文件的代码在 `native/common/src/store.rs`（日志）、`native/daemon/src/disk.rs`（meta、exit、checkpoint）、`native/common/src/runs.rs`（run 记录）；`packages/worker-meta`（meta 文件）与 `packages/command-runs` 仍被 CLI 使用。测试用 `tests/helpers/reference/` 里的只读参考读取器交叉校验，不合规的文件当作不存在。

这些目录归 worker 所有，daemon 对它们只读：index 落后于 segment 文件时只在内存中修复，不写回。例外只有没有存活 worker 的目录：retention 清理，以及删除或 prune 终端时移除它的文件。

writer 重新打开日志目录时使用新分段，避免在撕裂记录后追加。已有分段保持原样，读端不截断文件。

| 文件 | 格式 |
|---|---|
| `paths.meta_file`（`state/workers/<id>.json`） | `{id, generation, pid, startedAt, pipe, ptyPid, ptyStartedAt, encoding, shellKind}`。worker 存活期间存在，daemon 靠它重新接管 |
| `paths.log_dir/segment-NNNNNN.tblog` | 文件头为 4 字节魔数 `TBL1`，之后逐条记录：`u32 LE seq`、`u64 LE ts(ms)`、`u32 LE len`、payload。seq 在记录里只有 32 位，seq 接近 2³²（`0xffff_fff0`）时 writer 拒绝继续写入，更长寿的 generation 需要改格式。旧的 JSONL 段仍然可读 |
| `paths.log_dir/index.json` | `{oldestSeq, latestSeq, segments:[{file, firstSeq, lastSeq, bytes, createdAt, lastWriteAt?, positions?:[{seq, offset}]}]}`，其中 `positions` 大约每 16 KiB 一个。`createdAt`、`lastWriteAt` 是整数毫秒：写入方必须写整数（strict），读取方兼容旧版本重建 index 时写入的小数（loose） |
| `paths.checkpoint_file` | 与 `inspect.screen` 相同的屏幕快照 |
| `paths.exit_file` | 与 `terminal.exit` 相同 |
| `paths.run_dir/<run_id>.json` | CommandRun。同目录下的 `ready`、`*.start`、`*.done` 标记、`integration.sh`、`zdot/` 和 `shell_history` 是 worker 与自己的 shell 之间的约定，不属于本契约；生成的集成脚本由 `tests/fixtures/shell-integration` 逐字节锁定，`native/worker/src/runs.rs` 与 `packages/command-runs/shell.ts` 都对照它测试 |

## 8. 实现说明

worker 的已知实现取舍（正则引擎、屏幕模型、会话清理范围等）记录在 [native/worker/README.md](../../native/worker/README.md#known-differences)；契约测试断言的是这些文档化行为。

以下保证成立：长行搜索按 UTF-16 单元切窗、snippet 不切断代理对，命中与参考磁盘搜索逐条一致（契约测试覆盖）；屏幕历史上限为 `MAX_SCREEN_HISTORY_LINES`（2000，由 daemon 解析的 `scrollback_lines` 下发）；`wait_for_screen` 保证屏幕已追上落盘输出（契约测试覆盖）；`soft_stop.child_states` 为 `"<pgid> <状态字母>"`。

## 9. 修改协议

1. 改 `packages/worker-protocol/index.ts`，按 §3 的兼容规则判断是否升级 `WORKER_PROTOCOL_VERSION`。
2. Rust worker 改 `native/worker/src/wire.rs`，共享结构改 `native/common/src/boot.rs` / `wire.rs`。
3. daemon 侧如果依赖新字段或新方法，在低版本或缺少对应能力的 worker 上要有降级路径。
4. 在 `tests/integration/worker-contract.test.ts` 里覆盖新字段或新方法；`npm run test:integration` 会先编译 Rust 再跑整套集成测试。
   新增或修改常量只改 `packages/protocol/constants.ts`，Rust 侧重新编译即可。
5. 更新本文档。
