**TermBridge 当前稳定性审查与功能扩展建议**

审查结论：独立 Worker、日志游标、状态机、输出背压和现有测试已经提供了良好的正常路径基础。但启动恢复、实例互斥、磁盘故障处理仍存在会中断任务或隐藏日志的问题。本次确认 7 项现存问题：4 项 P1、3 项 P2。P1/P2 是工程修复优先级，不代表线上发生概率或安全漏洞等级。

基线为 `b9f554c0acdd0a0384b4d22b04de7bd53148b0a4` 加本次开始时已有的未提交改动，包含 Ctrl+C 交接处理和 ZDOTDIR 测试隔离的修改。记录日期采用 UTC 2026-09-08，对应本地 America/Chicago 2026-09-07。本次只新增审查报告及隔离复现资料，没有修改产品源码、正式测试或安装配置。

**验证结果与边界**

- 环境：macOS / arm64，Node.js v26.8.1。
- `npm run typecheck` 通过；`npm run test:all` 共 194 项通过，0 失败、0 跳过，约 87.8 秒。[完整测试记录](../../review-artifacts/stability-2026-09-08/tests.log)
- 全套测试最初受沙箱 Unix socket 限制，随后通过自动审批在沙箱外完成。补充的 socket/PTY 复现均使用独立临时状态目录，并清理本脚本创建的进程。
- 7 项问题均有补充复现。下面分别注明真实进程、真实 RPC、故障响应替身或文件系统故障注入，避免把合成故障命中率当作线上故障率。
- 未验证 Windows 实机、Node 22/24 运行矩阵、真实断电、整机磁盘写满或长时间运行的内存曲线；未做依赖漏洞扫描或完整安全审计。现有测试通过不能证明这些边界已覆盖。
- 旧报告中的重复发送、旧版 Ctrl+C 一次性检查等问题不能直接算作现存问题：当前代码已有相应修改。本报告只列本次对当前源码确认的缺陷。

| 编号 | 优先级 | 问题 | 已确认结果 |
|---|---|---|---|
| S01 | P1 | 启动恢复误杀暂时无响应的 Worker | Worker 与 PTY 原本均存活，恢复后均被终止，状态变为 LOST |
| S02 | P1 | daemon 暂时卡住时可以启动第二个实例 | 两个不同 PID 同时服务同一状态目录，旧、新连接各连到一个 daemon |
| S03 | P1 | 磁盘失败时输出背压失效 | 队列从 64 KiB 增长到 16,842,752 字节，仍未暂停生产者 |
| S04 | P1 | 索引失败后漏读已经写入的日志分段 | 文件含 seq 2，恢复后只见 seq 1，搜索无结果且不报告 gap |
| S05 | P2 | 信号退出被转换成成功退出码 | Worker 上报 null，数据库记录 exit_code=0 |
| S06 | P2 | attach 写租约冲突时静默丢弃输入 | resize 被拒绝，attach 仍成功，输入既未转发也无拒绝通知 |
| S07 | P2 | Worker 握手失败遗留 socket | 三次失败后仍有 3 条打开连接，没有任何已接管会话 |

**S01 — 启动恢复把“连不上”当成“已死亡”**

位置：[recover](../../apps/daemon/sessions.ts:210)、[清理进程](../../apps/daemon/sessions.ts:1537)。

`recover()` 只要 `reconnect()` 返回 false 就调用 `handleWorkerGone(..., { lost: true })`；后者会杀 Worker 以及受管 shell。运行期间的 `handleConnectionLost()` 已经区分进程存活与连接故障，但启动恢复没有沿用这个判断。Worker 忙碌、阻塞或暂时停顿超过握手时间，就可能在 daemon 重启时丢失正在进行的任务。

验证：创建真实 Worker 和 PTY，断开旧 SessionManager，暂停测试 Worker，然后用新 SessionManager 调用产品的 `recover()`。调用前两进程均存活；调用后两进程均消失，状态为 LOST。这里模拟的是启动恢复调用链，并非重新启动完整 daemon。[结果](../../review-artifacts/stability-2026-09-08/recover-live-worker.json)

修复：让启动恢复与日常断连共用同一套存活判断。已验证仍存活的进程保留为 DETACHED/待重连，按退避周期重新接管；身份或存活情况不能确定时保留诊断信息。只有确认旧进程已消失，才处理其遗留资源并标记 LOST。显式 stop/delete 维持独立的终止语义。

验收：暂停 Worker 超过握手时限后启动恢复，不得发出终止信号；恢复 Worker 调度后重新接管同一 PID、同一 generation，并能继续读写。

**S02 — Unix socket 路径不能在 ping 超时后直接删除**

位置：[daemon 启动](../../apps/daemon/main.ts:77)、[删除 socket 并重新绑定](../../apps/daemon/main.ts:123)。

即使 PID 与启动时间确认原 daemon 仍活着，ping 不响应时也会继续启动。绑定失败后又把 ping 失败视为陈旧 socket，删除路径并重新监听。删除 socket 路径不会终止原 daemon；原连接仍可继续工作，于是两个 daemon 各持有自己的内存状态和写租约，共用数据库及 Worker。

验证：启动真实 daemon A，建立连接后暂停 A，再启动 B；B 成功监听同一路径。恢复 A 后，旧、新连接的 health 分别返回不同 PID，两个进程都正常响应。[结果](../../review-artifacts/stability-2026-09-08/daemon-singleton.json)

修复：建立覆盖整个进程生命周期的实例锁，例如操作系统持有的文件锁；取得锁后才能初始化可变状态和监听服务。socket 清理必须基于已确认无监听者的证据及路径身份复核，不能使用业务 ping 超时作为死亡证明。LaunchAgent 接管也应等待旧实例确实退出和释放锁。

验收：暂停第一个 daemon 数秒再启动第二个，第二个只能等待或报告实例繁忙；继续第一个后，所有既有连接保持有效。另测两个实例同时首次启动及真正崩溃后的残留 socket 恢复。

**S03 — 写盘失败后恢复 PTY 输出，待写内存不再受高水位限制**

位置：[高水位判断](../../apps/worker/output-pump.ts:39)、[失败后恢复生产者](../../apps/worker/output-pump.ts:102)。

append 失败时，pump 设置重试时间并恢复已暂停的 PTY；后续暂停判断又要求 `retryAt === 0`。因此处于退避阶段时，新输出可以持续进入队列。OutputStore 的内存保留限制不覆盖这条队列，持续 ENOSPC/EACCES 可能进一步耗尽 Worker 内存。

验证：对实际 OutputPump 注入持续 append 失败，生产者遵守 pause。首次失败后暂停被解除，继续输入 16 MiB 后待写队列为 16,842,752 字节，paused 仍为 false。实验主动在该体积停止，没有尝试真实 OOM 或写满磁盘。[结果](../../review-artifacts/stability-2026-09-08/pump-failure.json)

修复：高水位暂停条件应独立于重试状态；存储失败时保持暂停，重试成功并降到低水位再恢复。增加待写数据总上限和明确的降级策略。如果选择继续输出并丢弃部分内容，必须记录 dropped bytes/缺口；不能同时宣称输出完整。停止和诊断路径保持有界响应。退出时若仍有未写入数据，应把“不完整”保存到可恢复的终端结果中，当前仅写 Worker stderr 不足以让调用方识别。

验收：持续失败期间队列保持在上限及有限在途数据范围内；恢复存储后顺序一致、无重复；软停/强停与故障诊断仍能响应。

**S04 — 未被索引引用的新日志分段可能长期不可见**

位置：[创建分段并持久化索引](../../packages/output-store/index.ts:576)、[忽略索引错误](../../packages/output-store/index.ts:603)、[读取索引](../../packages/output-store/index.ts:786)。

创建新分段时虽然等待 `persistIndexAsync(true)`，该方法却吞掉写入失败，然后继续写日志并报告 healthy。恢复时只有旧索引 `latestSeq === 0` 才检查目录中未引用的日志；若旧索引已有正常记录且旧分段大小未变，新分段会被直接忽略。

验证：正常写入并索引 seq 1；仅对索引 rename 注入 EACCES，实际分段写入仍成功并确认 seq 2。复制这一刻的文件作为崩溃残留快照，再用产品读取接口打开。目录里有两个分段，但恢复 latestSeq=1、seq 2 搜索结果为 0，gap=false。原写入端仍报告 healthy。没有注入真实进程崩溃或整机磁盘故障。[结果](../../review-artifacts/stability-2026-09-08/unindexed-segment.json)

修复：恢复时比对索引与实际分段文件集合，发现未引用文件、缺失文件或大小不符时校验并重建，不能以 latestSeq 非零跳过检查。索引持久化错误需要单独暴露和重试；新分段的登记与写入顺序必须能在失败后自洽。避免简单把异常继续向外抛而污染整个串行写入链。

验收：索引更新失败后仍能从实际日志恢复全部已确认记录；断点应覆盖分段创建、索引落盘、记录写入和关闭之前。恢复必须报告无法修复的缺口。

**S05 — 未知/信号退出被转换为 exit_code=0**

位置：[消费 Worker 退出通知](../../apps/daemon/sessions.ts:1466)。

Worker 对信号退出上报 `exit_code: null`，daemon 却使用 `Number(note.params?.exit_code ?? 0)`，把未知或异常终止变为成功，并把这个值发给 attach 客户端。

验证：向隔离受管 shell 发送 `kill -KILL $$`，观测真实 Worker 通知中的 null，最终数据库为 EXITED / 0。[结果](../../review-artifacts/stability-2026-09-08/signaled-exit.json)

修复：端到端保留 nullable exit_code，增加 exit_signal、termination_reason；只有明确收到正常退出 0 才能认定成功。同步修改持久化、inspect、wait、attach 和 UI 的显示语义。

验收：正常 exit 0、exit 7、信号退出、显式强停及 Worker 意外消失的结果彼此可区分。

**S06 — attach 显示可交互，却因租约冲突静默丢弃输入**

位置：[attach 忽略 resize 结果](../../apps/cli/attach.ts:79)、[通知式输入](../../apps/cli/attach.ts:154)、[拒绝后静默返回](../../apps/daemon/sessions.ts:533)。

另一个客户端持有写租约时，新 attach 的 resize 返回 CONTROL_CONFLICT，但 CLI 没有检查它，继续 attach 并显示可写提示。按键通过无响应 notification 发出，`sendQuiet()` 被租约拒绝后不通知调用者。用户看到的表现是终端“卡住”，包括 Ctrl+C 没有效果。

验证：两个真实 IPC 客户端和一个真实 Worker，沿用 CLI 的 resize→attach→输入通知序列。第二个客户端 resize 被拒、attach 成功、输入转发计数为 0，也没有拒绝通知。此实验验证 RPC 链路，没有自动化操作真实终端窗口。[结果](../../review-artifacts/stability-2026-09-08/attach-lease.json)

修复：进入可写 attach 前显式获取租约并检查结果；冲突时显示持有人及到期时间，或明确进入只读模式。建立续租与断开释放机制；运行期间失去租约时推送控制状态通知，输入拒绝可被用户看见。不要在稍后自动重放已拒绝按键，以免把旧输入送到新的提示符。

验收：人工 attach 与 MCP 同时操作时，任何被拒输入都有明确反馈；控制权转移后可写；只读连接不改变尺寸或写入 PTY。

**S07 — 接管握手失败没有关闭新建 WorkerClient**

位置：[adoptWorker](../../apps/daemon/sessions.ts:1438)。

connect 成功之后，首个 ping 抛错或超时会直接退出；只有身份值不匹配的分支显式调用 close。这个 WorkerClient 尚未进入 live map，常规清理无法找到它。重复重连会积累 socket、文件描述符和回调。

验证：本地 socket 服务端使用故障响应替身拒绝 ping，调用真实 adoptWorker 三次，打开连接数依次为 1、2、3，而 live 会话数量为 0。[结果](../../review-artifacts/stability-2026-09-08/adopt-socket-leak.json)

修复：握手阶段用 try/finally 管理 WorkerClient 所有权，未完整交接到 live map 就关闭；失败时回滚已写入的临时状态。重连替换旧连接时也需要确保旧对象被释放，并用会话身份/generation 约束延迟回调。

验收：连续握手失败后连接数归零；恢复服务后能够正常接管；拒绝响应、超时和中途断开都覆盖。

**建议的修复顺序**

先处理 S01、S02，保证连接故障和恢复操作不主动破坏任务；同一轮把 S07 的连接清理补齐。随后处理 S03、S04，建立明确的输出容量和恢复保证。S05、S06 改动相对集中，可作为独立补丁修复。

每个补丁都应把对应复现转成正式回归测试。当前审查脚本为了保存缺陷证据，会断言“现存错误确实发生”，不能直接当成修复后的通过标准。建议再补 macOS/Windows 与支持的 Node 版本 CI 矩阵，以及有限时长的故障恢复与高输出压力用例。仓库目前未发现 `.github/workflows`；这不排除外部 CI 存在。

**值得扩展的功能**

| 建议顺序 | 扩展 | 当前缺口与用户价值 | 最小可交付范围 | 工作量判断 |
|---|---|---|---|---|
| 1 | 命令级运行记录与 shell 集成 | 当前 RUNNING/EXITED 指 shell 生命周期，send 成功仅表示输入已写入，无法可靠判断 npm test 等单条命令何时结束 | 为受支持 shell 记录 run_id、开始/结束、退出码和真实 cwd；提供 run/wait_run，区分终端存活与命令成功 | 中高，需处理 shell hooks、提示符与 TUI 边界 |
| 2 | 项目任务模板及任务组 | 多服务项目每次需手动创建和协调终端 | `.termbridge.json` 定义名称、cwd、命令、环境变量引用；先实现显式启动/停止任务组，再加 depends_on、日志/端口/HTTP 就绪条件 | 中，复用 create、stop、wait |
| 3 | 可恢复事件订阅 | 单次 wait 最长 30 秒，长任务观察依赖客户端反复调用 | 持久事件 ID、断线续订、去重；输出就绪、运行完成、LOST、存储故障事件；按用户配置提供本地通知 | 中，复用已有 seq/exit 通知并补事件持久化 |
| 4 | 诊断面板和诊断包 | 现有 UI 主要显示状态、连接和租约，难以定位输出积压、版本混用和重连故障 | 展示 pending bytes、存储状态、最后错误、重连次数、进程/协议/build 版本；导出可脱敏的诊断包 | 中低，已有 inspect/doctor 可作为数据源 |
| 5 | 历史代次浏览与日志导出 | keep-logs 会保留文件，但当前游标 API 拒绝旧 generation，历史排障不方便 | 按终端/generation 浏览、搜索和导出文本/HTML；再补 resize 等时间线事件，支持终端画面回放 | 中；文本导出较小，忠实 TUI 回放更大 |
| 6 | Linux 正式支持或 SSH 主机桥接 | 可扩大服务范围，但现有跨平台路径不等于实机验收 | Linux 先完成 bash/PTY/信号与服务启动回归；SSH 后续增加主机身份、权限和断线恢复契约 | Linux 中，SSH 高 |

优先把“命令是否成功完成”做成可靠数据，它能同时支撑任务依赖、通知、历史比较和重试策略。命令级 API 还应提供请求 operation_id 及去重/查询能力：generation 防止写错进程代次，不能解决输入确认丢失后的重复执行问题。自动重启只对明确配置的服务任务启用，部署或迁移等命令的重放规则需单独定义。

所有扩展都应继续区分进程、连接、输出完整性和单条命令结果。用户对持久终端最核心的信任，是任务不会因为管理端重启而被杀掉、已有输出能够找回、失败不会显示成成功。
