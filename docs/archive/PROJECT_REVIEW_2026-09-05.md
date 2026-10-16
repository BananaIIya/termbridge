# TermBridge 项目审查

审查对象：当前工作区（包含未提交的 macOS 适配），不是仅审查 Git HEAD。结论：正常路径已有较好的测试基础，但仍有会影响命令执行、持久运行、项目路由和隐私的缺陷。建议先修复 P1，再扩大日常使用。

共整理 17 项可定位的问题：5 项 P1、12 项 P2。P1/P2 表示工程修复优先级，不等于安全漏洞等级；其中 3 项属于跨项目隐私问题。没有发现已证实的未认证远程命令执行。

## 验证与边界

- `npm run typecheck` 通过。
- `npm run test:all`：131 项通过，0 失败、0 跳过。首次启动因沙箱不允许本地 socket 而失败，获准在沙箱外重新运行后通过。
- 复核所有应用入口、daemon/Worker 生命周期、IPC、日志与游标、进程操作、安装、Codex 会话过滤、Windows 原生终端和会话解析；另有独立安全审查和存储专项审查交叉核对。
- 补充了临时隔离实例和合成数据复现。没有修改应用代码、运行正式 install/uninstall、读取真实聊天内容或终止用户已有终端；测试创建的 Worker 已清理。
- Windows 原生终端和任务计划程序仅作源码审查；相关纯函数用合成数据验证。未执行 Windows 实机回归、真实磁盘写满、浏览器 DNS rebinding 或在线依赖漏洞库检查。
- 测试通过不能覆盖下列异常路径。临时复现脚本采用故障注入或替身的地方均注明，不能替代后续真实传输/磁盘故障测试。

## P1：建议优先修复

### R01 — 相对项目路径被 daemon 按自身目录解析

位置：[CLI 参数入口](../../apps/cli/main.ts:157)、[MCP 转发](../../apps/mcp-server/main.ts:44)、[daemon 默认路径](../../apps/daemon/ipc.ts:395)。

CLI 把 `--project .`、相对 `--cwd` 原样发送；daemon 再调用 `normalizePath` 时，基准是 daemon 的工作目录。MCP 省略 `project_root` 时也没有补上 MCP 进程的 cwd，最终回退到 daemon 目录或连接中先前指定的项目。daemon 通常在 TermBridge 仓库下启动，因此 README 中常用的 `--project .` 在其他项目内会找不到会话，创建命令也可能在错误目录执行。

复现：在临时项目中通过真实 CLI 查询同名终端，绝对路径返回 `OK`；`--project .` 返回 `NO_MANAGED_TERMINAL`，其 `scope.project_root` 是 `~/Desktop/terminal_bridge`。

建议：CLI/MCP 在自己的进程中把项目和 cwd 转为绝对路径后再发送。MCP 应明确省略参数时采用调用端默认项目还是连接已绑定项目，并保持工具描述一致。增加客户端与 daemon cwd 不同的端到端测试。

### R02 — 写入失败自动重发可能执行命令两次

位置：[writeLive](../../apps/daemon/sessions.ts:1337)。

第一次 `worker.request("send")` 可能已经把命令交给 PTY，只是响应丢失或超时；catch 后重连并再次发送相同文本。Worker 没有操作 ID 去重，因此构建、提交、部署等非幂等命令可能重复执行。

复现：对实际 `writeLive` 注入“首次已接收、响应失败”的 Worker 替身，观察到两次发送。没有执行任何真实危险命令，也未模拟真实网络丢包。

建议：传输结果不确定时返回“可能已执行”，不要自动重放；或实现跨重连保留的操作 ID 与 Worker 去重缓存。generation 只能识别进程代次，不能去重输入。

### R03 — 活跃终端的日志完全不受磁盘和时间上限约束

位置：[sweepLogs](../../apps/daemon/sessions.ts:1117)、[retention](../../packages/output-store/index.ts:576)。

所有 live generation 的整个目录都放入 `protectDirs`；清理器在按年龄和按总大小清理时均直接跳过这些目录。默认 200 MiB / 两天限制因此无法限制一直运行的服务日志，最终可能写满磁盘。

复现：受保护目录已有 8 个分段、3360 字节，清理预算设为 512 字节，仍删除 0 个分段。源码中没有 Worker 侧的补充清理。

建议：只保护当前写入分段及必要恢复元数据，对已封闭分段执行保留策略；同步更新 Worker 和磁盘索引，避免简单移除目录保护后引入写入竞争。

### R04 — 持久化失败绕过退避，持续立即重试

位置：[flushOutput](../../apps/worker/main.ts:211)。

内层写盘失败后把数据放回 `pending`，安排 250–5000 ms 重试；外层发现 `pending` 非空又立即递归调用。持续 ENOSPC/EACCES 会不断写盘、积累异步链，等待 flush 的 inspect/read/search 和正常退出也无法完成。

复现：从当前源文件提取实际 flush 函数，以故障注入让前两次 append 失败、第三次成功；三次尝试时间偏移均为 0 ms，尽管两次都安排了退避重试。未让真实磁盘写满。

建议：区分“新数据待刷”和“写盘失败等待重试”，失败后退出当前 drain，仅由定时器重新启动。读取和退出应有明确的降级/超时路径。

### R05 — daemon 已停止时，卸载会遗留后台 Worker

位置：[卸载分支](../../apps/cli/main.ts:61)、[runUninstall](../../apps/cli/install.ts:454)。

正常 `daemon stop` 明确保留 Worker。但之后执行 uninstall，连接失败被视为“没有东西需要停止”，接着删除入口；`--purge` 还会删除状态目录。代码既没有重启 daemon 回收 Worker，也没有按元数据逐一验证并清理它们，因此后台 shell/任务可能在管理入口消失后继续运行。

验证：源码路径确认；为保护现有 MCP 配置，没有执行正式卸载。

建议：卸载先恢复 daemon 并等待 Worker 清理确认，或使用 PID+启动时间校验直接回收本实例 Worker/PTY。清理未确认时不能继续 purge 并宣告成功。

## P2：功能、正确性和隐私

### R06 — CLI 的短连接留下写租约，阻塞下一条命令

位置：[连接清理](../../apps/daemon/ipc.ts:95)、[assertWrite](../../apps/daemon/sessions.ts:1366)。

每个 CLI 进程获得新的连接 principal，写入后隐式租约保留 15 秒；连接关闭没有释放该 principal 的租约。连续 send、send 后 stop，以及 CLI lease 后再 send 都会相互冲突。

真实 CLI 复现：第一条 send 为 `OK`，紧接着第二条为 `CONTROL_CONFLICT`，持有人正是已经退出的前一连接。建议在连接关闭时释放它持有的租约，或定义有明确续期和释放语义的跨命令身份；不要重新信任任意 wire client_id。

### R07 — CLI 业务失败仍然返回退出码 0

位置：[send 输出分支](../../apps/cli/main.ts:216)。

多数终端命令仅输出 JSON，没有根据 `result.ok` 设置失败退出码。上述 `CONTROL_CONFLICT` 的真实 CLI 退出码就是 0；脚本的 `&&`、CI 或自动化会继续执行后续步骤。

建议统一渲染结果并映射退出码；区分命令失败与 inspect 中可读的 EXITED/NO_OUTPUT 状态，而非给所有结果机械设置同一种语义。Codex 子命令已有 `if (!result.ok) process.exitCode = 1` 可供参考。

### R08 — 重建 EXITED/LOST 终端绕过数量上限

位置：[createUnlocked](../../apps/daemon/sessions.ts:1165)。

旧记录直接走 respawn，发生在名额预留之前；但 EXITED/LOST 不计入 `listActive()`，重新启动实际增加了一个活跃进程。

真实 Worker 复现：`max_total=1`，创建并停止 A，创建 B，再重建 A，最后 A/B 同时 RUNNING。建议所有“非活跃→活跃”都先占名额，并纳入并发预留逻辑；已活跃同名复用可继续豁免。

### R09 — wait 不会持续扫描积压日志，已有匹配仍超时

位置：[wait 首次读取](../../apps/daemon/sessions.ts:766)、[订阅后的补读](../../apps/daemon/sessions.ts:854)。

live 路径只读一次 64 KiB，然后订阅并补读一次；忽略 `truncated`，不循环消化后续已有页。若匹配位于后面且终端不再输出，就等到超时。

复现：真实 OutputStore 写入 5 个约 48 KiB 事件，标记在第 5 个；注入 live Worker 读取适配器后，wait 只读两次，返回 `WAIT_TIMEOUT` 和 seq 3 游标，但 search 能找到标记。建议在订阅与游标去重保护下读完已积压的数据，再等待新事件。

### R10 — 背压把已经排队的帧记成缺口，attach 会重复显示

位置：[SequencedOutputWriter](../../packages/protocol/index.ts:246)、[attach 补读](../../apps/cli/attach.ts:90)。

每次都先执行 `socket.write`，返回 false 后又把后续帧标成 skipped/gap。false 表示数据已排队但需要等待 drain，并不表示丢弃。客户端随后补读同一批序号，与原排队帧重复。

复现：背压目标先后接受 frame1/frame2，第二次返回状态 `skipped`，同时报告 gap 2..2。建议真正跳过时才生成缺口，或者继续排队但不生成 gap；单独控制缓冲上限。

### R11 — Codex app-server 的 UTF-8 分块会破坏中文

位置：[stdout 数据处理](../../packages/codex-app-server/client.ts:63)。

对每个 Buffer 单独 `.toString("utf8")`，遇到一个汉字跨 data 事件时会插入替代字符。JSON 可能仍有效，因而是静默内容损坏。

复现：通过真实 client 的合成流把“你”的 UTF-8 字节拆开，响应从“你好”变为“���好”。建议 `stdout.setEncoding("utf8")` 或使用跨 chunk 的 StringDecoder，stderr 同样处理。

### R12 — search 漏掉跨输出事件的文本

位置：[OutputStore.search](../../packages/output-store/index.ts:202)。

搜索逐事件匹配；事件按 50 ms / 16 KiB 刷新，未必与文本行边界一致。真实存储复现：先 append `nee` 再 append `dle`，read 得到 `needle`，search 返回空数组。

建议以重建的行或带边界重叠的流进行搜索，并保留命中所属的 seq。正则的跨事件语义也需明确。

### R13 — doctor 把其他项目启动命令带进当前项目

位置：[全局 LOST 查询](../../apps/daemon/doctor.ts:143)、[返回原命令](../../apps/daemon/doctor.ts:164)。

主列表按项目过滤，但恢复建议从全局 LOST 列表取第一条 `lastCommand`。当当前项目没有现成 create recovery 时，会把另一个项目的原始启动命令暴露在只读结果中，可能含敏感参数。

合成 SQLite 记录复现：请求 scope=A，返回 `suggested_command=synthetic-project-B-private-command`。建议对恢复候选也复用项目/允许 worktree 的过滤，再取命令。属于上下文隐私泄漏，不是 OS 用户提权。

### R14 — Windows 原生终端用屏幕文字判断项目归属

位置：[matchesNativeProject](../../packages/native-console/index.ts:85)。

即使 cwd 明确不属于当前项目，也会回退到 screen_text/command 的路径子串匹配。B 屏幕提到 A，就可能被 A 的 list/inspect/read/search 接收；路径前缀相似也会误判。

纯函数复现：known cwd=B、屏幕提到 A，返回 true。Windows 真实捕获未运行。建议已知 cwd 不匹配就拒绝；屏幕输出可作为展示提示，不能授权读取历史或会话。

### R15 — 原生 cwd 未知时读取最近的无关会话

位置：[findTranscriptForNative](../../packages/session-transcript/index.ts:65)。

cwd 缺失时候选池扩大为全部本地 Kimi/Grok 会话，再以屏幕分数和时间选择。即使没有任何文字匹配，也会读取最新的一条；调用函数没有项目参数用于最后核验。

隔离会话文件复现：输入 cwd=null、屏幕指向 A，返回 B 的 cwd 和 `SYNTHETIC_B_PRIVATE_CHAT`。实际集成依赖 Windows 原生终端 cwd 查询失败。建议无法确认归属时不返回会话内容，并把可信项目参数贯穿查找过程。

### R16 — 慢磁盘时 pending 无界增长，写入/读取记录大小协议不一致

位置：[queueOutput](../../apps/worker/main.ts:274)、[记录编码](../../packages/output-store/index.ts:423)、[读取限制](../../packages/output-store/index.ts:784)。

PTY 输出持续拼接到 pending；1 MiB 检查只在写入失败之后执行，无法约束慢但未失败的写入。整批 pending 作为单一事件写盘，写入端不限制大小，读取端却在超过 32 MiB 时终止当前分段读取。

源码数据流确认；没有制造真实 32 MiB 以上积压。因此实际触发速率尚未测量。建议在 PTY 输入端施加背压、限制事件大小，并统一写入与读取契约。不能只限制 ScreenModel 队列。

### R17 — Windows 登录任务的参数缺少引号

位置：[daemonTaskLaunch](../../apps/cli/install.ts:46)。

`nodeArgsFor(...).join(" ")` 未按 Windows 命令行规则引用每个参数；仓库路径包含空格时，Task Scheduler 启动 Node 会拆错入口路径。

源码确认，Windows 实机未验证。建议使用正确的 Windows 参数编码，测试空格、引号、末尾反斜杠等路径；自定义 TERMBRIDGE_HOME 在 Windows task/MCP 之间也需一致。

## 次级问题与待验证项

- `attach --read-only` 仍在初始连接及窗口变化时调用 resize；resize 会隐式取得写租约。只读查看者可能改变 PTY 尺寸并阻塞写入，应明确只读语义。
- `security.allowed_shells` 有配置字段，但启动路径未消费。`allowed_roots` 仅限制初始 cwd/project，不是 shell 执行后的文件系统沙箱。
- 正则复杂度检查只是启发式，允许 `(a|aa)+$` 一类歧义重复；应在隔离工作线程中设置预算或使用具有线性时间保证的方案。此次未运行可能卡死的长输入。
- `takeEvent` 无条件接收第一个事件，`max_bytes/max_lines` 不是硬上限；当前游标没有事件内部偏移。大事件与 R16 会放大该问题。
- 文档声称 Codex 对话结果省略 credentials，但实现只是过滤消息类型，不会清除可见用户/助手文本里的凭据。需要收窄承诺或实现明确的脱敏策略。
- 可选状态页无 Host 校验/HTTP 鉴权；真实浏览器 DNS rebinding 受浏览器与网络策略影响，本次未验证，不计入确认漏洞。
- 测试未覆盖故障注入、不同进程 cwd、短连接租约、分块 UTF-8 和历史分页等关键语义；现有 131 个通过结果无法证明这些路径正确。

## 修复顺序

1. 先处理 R01/R02：防止错误目录执行和重复执行。
2. 联动处理 R03/R04/R16：日志保留、背压和磁盘故障恢复必须一致；修复卸载清理 R05。
3. 处理 R13–R15 的跨项目隐私，再修复租约、退出码、数量上限。
4. 补齐 wait/search/attach/UTF-8 的语义测试，最后完成 Windows 路径与真实平台回归。

## 复现材料

- [真实 CLI/Worker 复现脚本](../../review-artifacts/2026-09-05/termbridge-review-repro.mjs) · [结果](../../review-artifacts/2026-09-05/termbridge-review-repro.log)
- [存储、诊断和故障注入脚本](../../review-artifacts/2026-09-05/termbridge-review-unit-repro.mjs) · [结果](../../review-artifacts/2026-09-05/termbridge-review-unit-repro.log)
- [会话、UTF-8、搜索复现脚本](../../review-artifacts/2026-09-05/termbridge-review-extra-repro.mjs) · [结果](../../review-artifacts/2026-09-05/termbridge-review-extra-repro.log)
- [现有 131 项测试输出](../../review-artifacts/2026-09-05/termbridge-review-tests.log)

复现材料已复制至项目 review-artifacts/2026-09-05 目录。脚本里的合成状态目录在每次运行时独立创建。

## 安全扫描产物与运行记录

- [安全报告](../../review-artifacts/2026-09-05/security-report.md)
- [结构化发现](../../review-artifacts/2026-09-05/findings.json)
- [覆盖与限制](../../review-artifacts/2026-09-05/coverage.json)
- [扫描清单](../../review-artifacts/2026-09-05/scan-manifest.json)

扫描器完成并索引了 3 项 medium 安全发现。覆盖保留 partial 标记，主要未验证项是 Windows 实际行为及可选 UI 的浏览器边界。新增审查报告使工作区快照发生变化，扫描器对此给出提示；最终全部安全证据片段已与当前源码逐字核对一致。

扫描工具返回的用量（4 个任务合计、codex_rollout 口径）：输入 8,758,371 tokens，其中缓存输入 8,339,584；输出 38,093；总计 8,796,464。此为工具累计统计，不能直接换算为计费金额。
