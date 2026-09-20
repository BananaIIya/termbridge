# Codex Terminal / TermBridge 全面静态代码审查报告

## 审查元数据

- 仓库：`BananaIIya/codex_terminal`
- 审查提交：`63b815f3721d75065b2613303f9081be348265a4`
- 审查日期：2026-08-17
- 审查方式：纯静态、只读
- 未执行事项：未修改代码，未创建 commit，未创建 PR，未写入仓库，未运行项目，未执行测试，未执行 benchmark，未启动服务，未进行任何动态验证
- 覆盖范围：全部 TypeScript 源文件、目录结构、根配置、README、Markdown 技术文档、安装与卸载逻辑、全部单元测试和集成测试
- 范围说明：仓库内两份旧版 `.docx` 为二进制历史文档，GitHub 文本接口无法直接解码。现行源码、README 和标记为 v0.2 历史基线的 Markdown 文档已经覆盖当前架构判断所需信息

## 1. Executive Summary

Codex Terminal 当前已经超过普通脚本工具的规模，具备一个本地 Terminal 基础设施原型的主要组成部分：

1. 独立 daemon
2. 每个受管 Terminal 一个独立 Worker
3. ConPTY / node-pty 生命周期
4. 持久化输出日志
5. xterm 屏幕模型
6. SQLite 注册表
7. 本机 IPC
8. MCP 与 CLI 适配层
9. generation、cursor、lease、claim、wait、search
10. daemon 重启后的 Worker 重连

工程方向中最值得肯定的部分，是受管 Terminal 的 PTY 所有权已经从 MCP 和聊天 Session 中分离。单次聊天关闭、MCP 退出或 daemon IPC 抖动，原则上不会直接杀死 PTY。generation 机制也能够隔离旧进程输出与新进程写入。项目还具备一定数量的恢复类集成测试，说明作者已经围绕“跨 Session 存活”投入了真实工程工作。

当前工程质量仍处于“功能丰富的高级原型”阶段。若目标是发展为 AI Coding Agent 与本地 Terminal / CLI 的基础设施层，仍有几类必须优先解决的问题。

最严重的风险如下：

1. 原生 Terminal discovery 的任何 helper 异常都会被转换成合法空数组，并覆盖当前缓存。用户实际可见的 Terminal 会在 Agent 视角中突然消失。
2. Windows PID 身份校验使用 60 秒 PID 缓存，并在无法读取启动时间时放行。破坏性 kill 路径存在误杀 PID 复用后无关进程的风险。
3. Kimi / Grok transcript 在当前 cwd 没有匹配会话时退回全部本地会话，可能把另一个项目的历史返回给当前 Agent。
4. `terminal.stop` 在 Worker 临时不可达时会直接把 Terminal 标记为 EXITED，即使 Worker 和 PTY 仍然存活。
5. Worker 输出热路径使用同步文件写入，search、recent read、retention 和 transcript 读取也大量采用同步全量扫描。Terminal 数量和历史长度增加后，事件循环阻塞会迅速放大。
6. daemon token 是全局能力凭证。显式 Terminal ID 和 cursor 可以绕过 project scope，客户端还可以自行填写 `client_id`。当前 Agent 到 Terminal 的授权边界过于宽泛。
7. 输出持久化失败后虽然会把数据放回 pending buffer，却没有自动重试调度。若后续没有新输出，这段数据可能长期停留在内存中，屏幕、日志和 Agent 通知全部停滞。
8. 原生 discovery 每次刷新都会启动 PowerShell、加载 C#、执行 WMI 扫描、抓取每个控制台最多 4000 行并整体 JSON 化。native wait 每 500ms 强制刷新，属于当前最明显的 CPU、进程创建和延迟瓶颈。
9. `SessionManager` 已成为职责过多的核心模块。它同时承担创建、恢复、状态迁移、输出路由、native discovery、transcript、lease、claim、wait、search、retention 和审计协调，后续继续添加功能会迅速增加竞态和回归风险。
10. observability 与技术设计承诺存在明显差距。当前 doctor 无法回答最关键的问题，例如 helper 为什么失败、哪一层丢了输出、registry seq 与持久化 seq 是否一致、checkpoint 是否过期、Worker 是否真正可连接。

最大的技术瓶颈可以概括为：

**原生 discovery 使用昂贵且失败语义不可靠的全量快照机制，受管 Terminal 则依赖一个职责过重的 SessionManager 协调多份状态。两条链路都缺少统一、可观测、可恢复的事件状态机。**

最值得新增的能力，是一个具备持久序号、gap 检测、断线续订和语义事件的 Terminal event stream。它应覆盖输出、退出、cwd、前台命令、进程树、busy、等待输入、resize 和 ownership 变化。这个能力会同时改善 Agent 等待、跨 Session、多人协作、诊断、重放和 UI。

建议优先投入的顺序：

1. 修复 discovery、PID 身份、transcript scope、stop / reconnect、持久化重试等 P0 正确性问题
2. 建立 project / terminal / client 级权限模型
3. 将输出日志改为异步批处理事件日志，并增加 gap / ack / resume
4. 把原生 discovery 改造成常驻 provider，避免每次请求启动 PowerShell
5. 抽取明确的 Terminal 状态机和统一 reconciler
6. 建立结构化日志、指标和诊断快照
7. 在基础正确性稳定后增加语义状态、订阅、snapshot / replay、多 Agent 协作

## 2. Architecture Overview

### 2.1 主要组件

`apps/mcp-server/main.ts`

负责把 MCP 工具映射到 daemon RPC。MCP 进程不直接持有 PTY。

`packages/ipc-client/index.ts`

负责连接本机命名管道或 Unix socket，附带全局 token 和 `client_id`，维护 request / response pending map。

`apps/daemon/ipc.ts`

负责 JSON-RPC 服务端、认证、方法分派、attach 通知和 daemon health。

`apps/daemon/sessions.ts`

当前系统的核心协调器。负责 Terminal 创建、恢复、读取、发送、停止、删除、attach、wait、search、lease、claim、native Terminal、transcript、heartbeat、reconnect、retention 和多份状态同步。

`apps/daemon/registry.ts`

使用 Node `DatabaseSync` 和 SQLite 保存 Terminal 元数据、generation 与 audit event。

`apps/worker/main.ts`

每个受管 Terminal 对应一个 Worker。Worker 持有 PTY、OutputStore、ScreenModel、Worker IPC server 和输出订阅者。

`packages/output-store/index.ts`

维护内存事件尾部和磁盘分段日志，提供 cursor read、recent text、search、retention。

`packages/screen-model/index.ts`

使用 `@xterm/headless` 维护屏幕与 scrollback，并写 checkpoint。

`packages/native-console/index.ts`

通过 PowerShell helper、C# P/Invoke、WMI、AttachConsole 和 ReadConsoleOutput 枚举并读取 Codex 原生标签。

`packages/session-transcript/index.ts`

扫描 Kimi / Grok 本地 session 目录，将本地会话文件关联到 native Terminal。

`packages/windows-process/index.ts`

负责 detached process、Job Object、PID 启动时间、进程树终止和 breakaway。

### 2.2 Agent 到 Terminal

```text
Codex / Agent
    |
    | MCP stdio
    v
termbridge-mcp
    |
    | local length-prefixed JSON-RPC + global token
    v
termbridged / IpcServer
    |
    v
SessionManager
    |
    + managed terminal -> WorkerClient -> per-terminal Worker -> node-pty / ConPTY
    |
    + native terminal  -> native-console provider -> PowerShell / WMI / console capture
```

MCP 返回结果时，同时把完整结果序列化为文本 JSON和 structured content。大输出会在 MCP 进程中形成重复表示。

### 2.3 Terminal 到 Agent

受管 Terminal 输出路径：

```text
PTY onData
  -> Worker pending string
  -> 50ms 或 16 KiB flush
  -> OutputStore.append
  -> ScreenModel.write
  -> terminal.output 通知给 body subscribers
  -> terminal.seq 通知给 daemon
  -> SessionManager 更新 registry seq
  -> MCP read / wait / inspect
```

关键特点：

1. 持久化成功后才更新屏幕和发送实时通知
2. body output 只在存在 attach listener 时订阅
3. daemon 平时主要接收 seq 通知
4. MCP read 可以直接向 Worker 读取，也可以回退磁盘日志
5. screen 格式依赖 checkpoint，checkpoint 可能比日志旧

原生 Terminal 输出路径：

```text
inspect / list / wait
  -> native-console refresh
  -> PowerShell helper
  -> WMI process enumeration
  -> AttachConsole / ReadConsoleOutput
  -> JS history merge
  -> optional Kimi / Grok transcript association
  -> MCP response
```

这条路径缺少稳定的增量事件源，核心语义是周期性全量快照。

### 2.4 Session 到 Terminal

受管 Terminal 的生命周期与聊天 Session 解耦。Terminal 使用 UUID 和 generation 标识，Worker 在 daemon 退出后继续存活，daemon 重启后通过 Worker meta 与命名管道重新连接。

项目内发现主要依赖：

1. `project_root_key`
2. Terminal name
3. Git common dir / worktree
4. native cwd 或屏幕文本包含项目路径

显式 Terminal ID 和 cursor 当前不重新验证 project scope。因此，Session 到 Terminal 的可见性边界主要存在于 list / name resolution，未贯穿所有读取与控制操作。

### 2.5 状态所有权

当前状态分布在多个位置：

1. SQLite Terminal row
2. `terminal_generations`
3. Worker meta JSON
4. daemon `live` Map
5. Worker OutputStore index
6. Worker内存 output tail
7. screen checkpoint
8. native cache
9. native history Map
10. Kimi / Grok session files
11. daemon内存 lease、claim、listener、reconnect 状态

Worker 拥有真实 PTY 和最新输出。daemon 拥有发现、路由和 registry。当前缺少一个明确的 Terminal aggregate 或单一 reconciler 来规定这些状态冲突时谁拥有最终解释权。

## 3. Top Findings

| 排名 | 发现 | 分类 | Severity | Impact | Confidence | Effort | Benefit |
|---|---|---|---|---|---|---|---|
| 1 | native helper 失败会覆盖为空缓存，Terminal 突然消失 | Confirmed Issue | High | Reliability, UX | High | Small / Medium | Very Large |
| 2 | PID 启动时间缓存与 fail-open 校验可能误杀无关进程 | Confirmed Issue | High | Reliability, Security | High | Medium | Very Large |
| 3 | Kimi / Grok transcript 无 cwd 匹配时退回全部会话 | Confirmed Issue | High | Security, Reliability | High | Small | Very Large |
| 4 | Worker 临时不可达时 stop 会把仍运行的 Terminal 标为 EXITED | Confirmed Issue | High | Reliability, UX | High | Small / Medium | Very Large |
| 5 | 输出热路径和检索路径大量同步 I/O | Confirmed Issue | High | Performance, Latency, Scalability | High | Large | Very Large |
| 6 | 全局 token、可伪造 client_id、显式 ID 绕过 project scope | Confirmed Issue | High | Security, Multi-agent Safety | High | Large | Very Large |
| 7 | OutputStore append 失败后缺少自动重试 | Confirmed Issue | High | Reliability, Data Integrity | High | Small / Medium | Large |
| 8 | native refresh 每次启动 PowerShell 并全量扫描与抓屏 | Confirmed Issue | High | CPU, Latency, Scalability | High | Large | Very Large |
| 9 | helper 未配置输出缓冲上限，多 Terminal 大屏幕高度可能触发失败 | Likely Issue | High | Reliability, Scalability | Medium | Small / Medium | Large |
| 10 | 陈旧 daemon PID 文件若指向存活的无关进程，会阻止 daemon 启动 | Confirmed Issue | High | Availability | High | Small | Very Large |
| 11 | reconnectInFlight 使用 Set，竞争调用不会等待同一次 reconnect | Likely Issue | Medium / High | Reliability, State Consistency | Medium / High | Medium | Large |
| 12 | 实时输出 backpressure 会静默跳帧，attach 输入 notification 无确认 | Confirmed Issue / Potential Risk | Medium / High | Reliability, Interactive UX | High / Medium | Medium | Large |
| 13 | screen checkpoint 和 worker seq 通知缺少 trailing flush | Confirmed Issue | Medium | Recovery, UX | High | Small | Large |
| 14 | uninstall 关闭 daemon 后保留 Worker，purge 还可能删除其状态目录 | Confirmed Issue | High | Lifecycle, Reliability | High | Small / Medium | Large |
| 15 | native identity 仅使用 PID，cursor 使用屏幕 hash，项目匹配含文本模糊匹配 | Confirmed Issue | Medium / High | Reliability, Isolation | High | Large | Large |
| 16 | 不同名称的并发 create 可以共同越过 max_total | Confirmed Issue | Medium | Scalability, Resource Control | High | Small / Medium | Medium |
| 17 | Worker 不可达时 waitByPolling 持有静态 OutputStore index | Confirmed Issue | Medium | Reliability, Wait Semantics | High | Small | Large |
| 18 | doctor 无法解释 discovery、seq、checkpoint、持久化和 reconnect 故障 | Improvement Opportunity | Medium / High | Observability, DX | High | Medium | Very Large |
| 19 | `.mcp.json` 被忽略，插件布局依赖安装器修改工作树 | Confirmed Issue | Medium | Packaging, DX | High | Small | Medium |
| 20 | SessionManager 与 native-console 已成为技术债中心 | Potential Risk | High | Maintainability, Scalability | High | Large | Very Large |

### 3.1 Native discovery 将故障伪装成空结果

涉及位置：

- `packages/native-console/index.ts`
- `runHelperAsync`
- `runNativeRefresh`
- `applySnapshotRaw`
- `forgetMissing`

`runHelperAsync` 捕获所有异常并返回字符串 `"[]"`。`applySnapshotRaw` 会把合法空数组当作成功快照，清理缺失 PID 的 history，并覆盖当前 cache。

可能触发的原因包括：

1. PowerShell 启动失败
2. WMI / CIM 失败
3. Add-Type 或 P/Invoke 失败
4. AttachConsole 权限或兼容性问题
5. helper 12 秒超时
6. stdout 超过 `execFile` 默认缓冲约束
7. helper 脚本写入失败或版本不一致

最终结果是“Terminal 明明存在但 Agent 看不到”。当前实现还会失去错误原因，因此 doctor 无法区分“真实无 Terminal”和“discovery 故障”。

建议：

1. helper 返回 typed envelope：`{ ok, terminals, error_code, stage, duration_ms, stdout_bytes }`
2. helper 失败时保留 last-known-good snapshot，并标记 stale / degraded
3. 空数组只有在 helper 明确成功完成时才覆盖缓存
4. 将 permission、timeout、buffer、attach failure 分别记录
5. history 清理基于连续成功快照，避免一次瞬时故障清空

### 3.2 PID 身份校验无法安全支撑 destructive operation

涉及位置：

- `packages/windows-process/index.ts`
- `processStartTime`
- `processMatchesStart`
- `killProcessTreeIfStarted`
- `apps/daemon/sessions.ts`
- `handleWorkerGone`
- `shutdownWorker`
- `apps/cli/main.ts`
- `daemon stop --force`

问题由三个条件叠加产生：

1. `processStartTime` 按 PID 缓存 60 秒
2. Windows PID 可能在缓存期内复用
3. 无法读取启动时间时 `processMatchesStart` 返回 true
4. 启动时间容差为 10 秒
5. CLI force stop 直接使用 PID，不做启动时间校验

当旧 Worker 退出且 PID 被其他程序复用，缓存仍可能返回旧启动时间。随后 kill 路径会把新进程误认为旧 Worker。这个问题直接影响进程安全，不能依赖运行概率较低来接受。

建议：

1. destructive operation 禁止使用 PID-only 缓存
2.身份至少使用 PID、精确 creation time、executable path、预期 command / pipe nonce
3. 无法验证时 fail closed
4. Worker handshake 返回随机 instance nonce，并写入 meta
5. CLI force stop 也必须验证 daemon instance identity
6. 缩短或移除 destructive path 的 start-time tolerance

### 3.3 Transcript 关联存在跨项目错误和信息泄露

涉及位置：

- `packages/session-transcript/index.ts`
- `findTranscriptForNative`
- `packages/daemon/sessions.ts`
- `inspectNative`
- native `search`

当 native cwd 有值时，代码先筛选 cwd 完全匹配的会话。若筛选结果为空，`pool` 会退回全部本地 Kimi / Grok sessions。随后依据屏幕、标题、lastPrompt、session id 和更新时间选择一个会话。

影响：

1. 当前项目可能看到另一个项目的对话
2. Agent 可能基于错误历史判断 Terminal 当前任务
3. inspect 还会返回 transcript 的本地绝对路径、session id 和标题
4. native search 会搜索被错误关联的 transcript

建议：

1. cwd 存在时不允许跨 cwd fallback
2. cwd 不存在时要求显式 session id、强匹配证据或用户授权
3. 引入 `match_confidence` 和 `match_reasons`
4. 低置信度时返回 console screen，不返回 transcript
5. 默认不返回本地 transcript path
6. 建立 project / provider session 显式绑定表

### 3.4 Stop 与临时断连语义冲突

涉及位置：

- `SessionManager.stop`
- `SessionManager.assertWrite`
- `SessionManager.handleConnectionLost`
- `SessionManager.reconnect`
- `Registry.markExited`

当 Worker 暂时不在 `live` Map 中，`assertWrite` 返回 `WORKER_UNREACHABLE`。`stop` 对这个 code 特别放行，然后在 `live` 为空时直接 `markExited`。

如果 Worker 仍在运行：

1. registry 进入 EXITED
2. Worker 和 PTY 仍在后台
3. EXITED row 不再进入 active recovery
4. Terminal 从 Agent 视角中消失
5. 后续 Worker exit notification可能无人接收
6. stop 与并发 reconnect 的最终状态取决于执行顺序

建议：

1. `WORKER_UNREACHABLE` 时先等待或复用同一 reconnect promise
2. 无法确认 Worker 已退出时返回可恢复错误
3. 只有收到 exit event或进程身份确认消失后才能 `markExited`
4. force stop 使用已验证的 process identity
5. 将 stop 设计成持久化 command intent，由 reconciler 执行和确认

### 3.5 同步 I/O 位于输出热路径

涉及位置：

- `OutputStore.append`
- `OutputStore.writeDisk`
- `OutputStore.search`
- `OutputStore.recentText`
- `writeScreenCheckpoint`
- `Registry`
- `session-transcript`
- `sweepRetention`

受管 Worker 每次 flush 都调用同步 `fs.writeSync`。segment 开启、index 持久化和 checkpoint 也会进行同步文件操作。daemon 侧 SQLite 使用 `DatabaseSync`。search 和 transcript 读取会同步扫描文件。

后果：

1. 高输出 Terminal 会阻塞 Worker event loop
2. xterm 处理、IPC ping、read、send、exit 都会被输出磁盘写入延迟
3. 多 Worker 能隔离单个 Terminal 的输出阻塞，但 daemon 的 SQLite、retention 和 read fallback 仍会形成共享延迟
4. 长历史 search 会阻塞对应 Worker 或 daemon
5. checkpoint 的 fsync 可能形成周期性 latency spike

建议：

1. Worker 使用 append queue 和批量异步写入
2. 每批记录多个 event，减少 syscall
3. index 采用 monotonic journal / periodic compact
4. search 建立增量文本索引或 segment bloom / trigram index
5. retention 放入后台 maintenance worker
6. SQLite 封装到单独 persistence actor 或异步数据库层
7. 读取大 segment 使用 streaming iterator，避免整体 materialize

### 3.6 Agent 到 Terminal 的权限边界过宽

涉及位置：

- `apps/daemon/ipc.ts`
- `SessionManager.resolve`
- `SessionManager.read`
- `SessionManager.stop`
- `SessionManager.delete`
- `IpcSession`
- `auth.token`

当前 token 允许：

1. 列出和读取 Terminal
2. 创建 Terminal
3. 向 Terminal 发送输入
4. stop / delete
5. 读取 audit
6. 关闭 daemon
7. 读取其他 project 的 Terminal，只要知道 id 或 cursor

客户端可以在每个 request 中提供任意 `client_id`。audit、lease holder 和协作身份因此不能作为安全依据。MCP approval 由客户端配置层提供，直接使用 IPC 或 CLI 可以绕过 Agent approval 语义。

建议的权限模型：

1. 每个连接建立不可伪造 principal
2. token 分成 daemon admin token 和 client capability token
3. capability 至少区分 read、write、stop、delete、admin
4. Terminal 保存 owner principal 和 project scope
5. 显式 ID / cursor 读取仍需 scope 验证
6. destructive operation 使用短期 approval ticket 或 capability
7. Worker 使用每 Terminal 派生 token，避免全局 token 横向控制所有 Worker
8. audit 的 client identity 由服务端生成

### 3.7 持久化失败会冻结输出链路

涉及位置：

- `apps/worker/main.ts`
- `flushOutput`

`store.append` 失败时，数据会重新放到 `pending`。代码随后直接 return，不更新 ScreenModel，不发送 terminal.output，不发送 terminal.seq，也没有创建 retry timer。

如果之后 Terminal 没有新输出：

1. pending 永远不再 flush
2. Agent 看不到该段输出
3. screen checkpoint 停止更新
4. daemon registry seq 停止增长
5. exit 时会再尝试一次，但失败原因仍然缺少结构化状态

建议：

1. 独立 persist retry timer
2. 指数退避和最大间隔
3. 暴露 `persistence_state=degraded`
4. 屏幕与实时流可以继续推进，同时明确 durable seq 尚未提交
5. 将 live seq 与 durable seq 分开
6. pending overflow 前主动通知 daemon 和 doctor
7. 磁盘恢复后补发 gap / durable catch-up event

### 3.8 Native refresh 的算法和系统调用成本过高

PowerShell helper 做了以下工作：

1. 第一次 `Get-CimInstance Win32_Process` 找 ChatGPT / Codex parent
2. 第二次全量 WMI 读取所有进程
3. 对每个 shell 再在 `$all` 中扫描子进程
4. 每次进程启动重新 Add-Type C#
5. AttachConsole
6. 最多读取 4000 行控制台
7. 将所有行转换为 JSON
8. Node 端解析并合并 history

令：

- P 为系统进程数
- T 为 native Terminal 数
- R 为每个控制台读取行数
- C 为控制台列数
- N 为 history 行数

单次 helper 的主要复杂度接近：

`O(P + T*P + T*R*C)`

JS `mergeNativeHistory` 的最长后缀前缀比较最坏接近：

`O(T*N²)`

native wait 每 500ms 重复该流程。30 秒等待最多触发约 60 次刷新。这个设计在 1 个 Terminal 时可能可接受，在 5 到 20 个 native Terminal、长 scrollback 或 WMI 较慢的机器上会快速恶化。

建议：

1. 常驻 native discovery provider
2. 一次加载 C#，复用进程
3. 用 WMI process start / stop event 或低频进程索引
4. 只对目标 Terminal 抓屏
5. 使用增量 console region / rolling hash
6. wait 订阅 provider event，避免每次启动 helper
7. 将 process discovery 与 screen capture 分开缓存

### 3.9 Helper 输出缓冲存在规模阈值

`execFileHiddenAsync` 只配置 timeout，没有配置 `maxBuffer`，native helper 会把多个 Terminal 的最多 4000 行完整 JSON 输出到 stdout。

当 Terminal 数、列宽和 history 增加时，输出会达到 Node `execFile` 的默认缓冲约束。异常随后被 `runHelperAsync` 转成 `"[]"`，最终表现仍是所有 native Terminal 消失。

该问题需要运行时验证具体阈值，静态逻辑已经表明风险链路完整。

建议：

1. 使用 streaming NDJSON
2. 每个 Terminal 单独请求
3. 显式限制和记录 stdout bytes
4. 超过阈值时返回 partial result + error，禁止返回空成功
5. 对 screen text 做二进制或压缩传输

### 3.10 Stale daemon PID file 可以阻断服务

daemon 启动时先读取 PID file。如果 PID 存在且 `processExists` 为 true，进程会直接报告 already running 并退出。命名管道还没有尝试绑定，也没有验证 PID 的启动时间、可执行文件或 pipe 可达性。

如果旧 daemon PID 被系统复用：

1. 新 daemon 永远退出
2. MCP autostart 反复失败
3. 用户需要手动删除 PID file 或等待无关进程退出

建议：

1. singleton 以命名管道 bind 为主
2. PID file 只用于诊断
3. PID file 必须验证 start time、executable 和 ping
4. 无 ping 响应时清理 stale PID file
5. force stop 也使用相同 daemon instance identity

### 3.11 Reconnect 竞争缺少共享 promise

`reconnectInFlight` 是 Set。第二个调用发现同 id 正在 reconnect 时直接返回 false。

常见竞争：

1. Worker socket close 触发 `handleConnectionLost`
2. 同时 inspect 或 heartbeat 触发 reconnect
3. 一个路径开始 adopt
4.另一个路径立即拿到 false
5.另一个路径可能写 DETACHED、返回 unreachable 或进入后续 lost 处理
6. 第一个路径随后把状态写回 RUNNING

最终状态由完成顺序决定。代码已有 generation filtering，但 reconnect 本身仍缺少 idempotent shared operation。

建议：

1. `Map<terminalId, Promise<boolean>>`
2. 所有调用等待同一个 reconnect
3. 状态迁移由单一 reconciler 串行执行
4. 为每次 reconcile 分配 revision / transition id
5. registry update 使用 expected status / version

### 3.12 实时流和交互输入缺少可靠传输语义

`writeFrameWithBackpressure` 在 socket paused 时直接跳过后续 frame。达到 skip 或 buffered threshold 后销毁 socket。跳过期间没有 gap event，也没有 last delivered seq。

attach CLI 的键盘输入使用 JSON-RPC notification：

1. 没有 response
2. socket 未连接时直接 return
3. connection loss 时字符无法确认
4. cleanup 期间 flush 仍可能碰到断开的 transport

影响：

- 实时显示可能缺字、缺行或缺 TUI 控制序列
- wait 监听一次性模式时可能错过关键文本
- interactive CLI 的 prompt、方向键和控制序列可能损坏

建议：

1. output notification 带 contiguous seq
2. backpressure 发生时发送 `gap_from_seq`
3. attach 自动通过 cursor 补读
4. input 使用 request + input sequence + ack
5. 输入支持 idempotency key
6. 单连接内按 input sequence 串行
7. 在 disconnect 前报告未确认输入范围

### 3.13 Checkpoint 与 seq 缺少尾随刷新

`CHECKPOINT_MIN_MS` 和 `SEQ_NOTE_MS` 只有节流判断，没有为“最后一次落在节流窗口内的更新”安排 trailing timer。

场景：

1. 第一次输出触发 checkpoint / seq note
2. 100ms 后出现最后一小段输出
3. 第二次调用因时间未到直接 return
4. 后续再无输出
5. 最终 checkpoint 或 daemon registry seq 永久停留在旧版本

影响：

- daemon 重启后读取旧 screen
- inspect 的 registry latest_seq 可能落后
- doctor 和 UI 显示 stale output time
- screen format 与日志不一致

建议：

1. leading + trailing throttle
2. exit、shutdown、disconnect 前强制 flush
3. checkpoint 保存 durable seq
4. inspect 比较 checkpoint seq 与 OutputStore latest seq
5. stale checkpoint 明确返回 degraded 标记

### 3.14 Uninstall 生命周期不完整

CLI uninstall 会请求 daemon shutdown。daemon shutdown 调用 `sessions.disconnectAll()`，刻意保留 Worker 与 PTY。随后卸载器删除 scheduled task、MCP 配置、skill 和 bin。

普通 uninstall 后：

- Worker 继续运行
- PTY 继续运行
- daemon 和启动入口已移除
- 用户难以再管理这些进程

`--purge` 还会删除整个 state root。仍运行的 Worker 可能继续尝试写入已删除的日志与 meta 目录。

建议：

1. uninstall 先列出所有 active Terminal
2. 默认安全终止 Worker 和 PTY
3. 若需要保留，要求显式 `--keep-terminals`
4. purge 必须等待每个 Worker exit
5. 失败时输出残留 PID、id 和恢复命令
6. 卸载文档明确说明行为

### 3.15 Native identity、cursor 和 scope 不稳定

当前 native Terminal：

- id 为 `native-<pid>`
- generation 固定为 1
- history Map 以 PID 为 key
- cursor seq 为屏幕文本、尺寸和 cursor 的 hash
- 名称按当前 PID 排序后加数字后缀
- project 匹配允许 cwd path 或屏幕文本包含 project path

问题：

1. PID 复用会继承旧 history
2. 屏幕恢复到曾经内容时 hash 也恢复，Agent 可能认为没有变化
3. hash 冲突虽然概率较低，仍缺少 monotonic 语义
4. Terminal 关闭后编号可能变化
5.屏幕文本 path substring 可能误匹配相邻目录
6. native read 在 history cap 截断后仍返回 `truncated: false`
7. `last_output_at` 每次 summary 都使用当前时间

建议：

1. native instance id 包含 PID + start time + host session + provider nonce
2. provider 内维护 monotonic revision
3. project scope 优先使用 verified cwd / process metadata
4. 文本匹配仅作低置信度提示
5. 名称与 identity 解耦
6. 明确 scrollback gap 和 truncation

### 3.16 Terminal 上限存在并发越界

`creates` Map 只对相同 project + name 去重。两个不同名称同时执行 create 时，都可能在 spawn 前读取相同 active count，并共同通过 `max_total`。

建议：

1. create admission 使用全局 mutex / semaphore
2. Registry 内引入 CREATING reservation
3. max_total 检查和 reservation 在同一事务
4. Worker spawn 失败时释放 reservation
5. 支持 per-project 与 global 双层 quota

### 3.17 waitByPolling 不会看到后续 index 更新

Worker 不可达时，`waitByPolling` 在循环外只执行一次 `OutputStore.open`。只读 OutputStore 构造时加载一次 index，后续不刷新。

如果 Worker 仍存活且继续写磁盘，但 daemon pipe 不可达：

1. polling store 的 `latestSeq` 保持旧值
2. wait 不会看到后续输出
3. 最终超时
4. 日志文件实际已经增长

建议：

1. 每轮轻量检查 index mtime
2. 为 read-only store 增加 `refreshIndex`
3. 更优方案是恢复 Worker 连接或使用 durable journal tailer
4. wait 超时时报告当前 registry、index 和 file size 的差异

### 3.18 Doctor 的诊断信息不足且部分结论不准确

当前 doctor：

- native 为空时只报告无匹配
- 无 helper exit stage、duration、stderr、stdout size
- worker health 只检查 PID 存活，文案却使用 reachable
- `job_object.ok` 使用 process independence，而非 `inJob`
- registry 只检查 DB 文件是否存在
- daemonHealthy 忽略 encoding、worker、native、lost 等多数 finding
- 不比较 registry seq、worker seq、disk seq、checkpoint version
- 不展示 pending output、dropped screen bytes、reconnect attempts

建议 doctor 返回分层诊断：

1. Discovery
2. Process identity
3. Worker IPC
4. PTY
5. Durable output
6. Screen checkpoint
7. Registry
8. Scope / authorization
9. Transcript match
10. Retention

每个 finding 应包含：

- stage
- timestamp
- duration
- terminal id
- generation
- pid 与 start time
- current / expected value
- last error code
- recovery action

### 3.19 Plugin 包装不可复现

`.codex-plugin/plugin.json` 指向 `./.mcp.json`，根 `.gitignore` 又明确忽略 `.mcp.json`。安装器会在源码根目录生成该文件。

结果：

1. fresh clone 的 plugin layout 不完整
2. `plugin validate` 会报告缺文件
3. install test 依赖开发者此前运行安装器留下的文件
4. 安装过程修改源码工作树
5. 发布包和本地工作树行为可能不同

建议：

1. 提交静态、可移植的 `.mcp.json`
2. 配置指向稳定 shim，不写机器绝对路径
3. 安装器只写用户目录
4. packaging test 在临时目录构建全新 artifact
5. 安装与源码生成物分离

### 3.20 SessionManager 和 native-console 是主要技术债中心

`apps/daemon/sessions.ts` 约 70 KB，承担过多职责。`packages/native-console/index.ts` 同时包含：

- identity
- process discovery
- C# helper
- screen capture
- history merge
- project matching
- caching
- naming
- cursor

继续增加 process tree、busy state、subscriptions、多 Agent、WSL、snapshot 和 replay 时，修改一个功能影响其他功能的概率会快速增加。

建议拆分：

1. `TerminalService`
2. `TerminalStateMachine`
3. `ManagedRuntimeProvider`
4. `NativeRuntimeProvider`
5. `TranscriptProvider`
6. `EventJournal`
7. `AuthorizationPolicy`
8. `TerminalReconciler`
9. `LeaseCoordinator`
10. `DiagnosticsCollector`

## 4. Performance Audit

### 4.1 CPU

#### Native discovery

这是当前 CPU 与进程创建开销最高的路径。刷新会启动 PowerShell、执行 WMI、加载 C#、读取控制台、生成 JSON、解析 JSON、合并 history。

`mergeNativeHistory` 对最多 4000 行执行多次最长后缀 / 前缀搜索，最坏接近 O(N²)。

native wait 以 500ms 周期触发强制 refresh。等待时间越长，成本线性累积。

#### Managed output

Worker 将 PTY 输出拼接到 JS string，每 50ms 或 16 KiB flush。持续大量小 chunk 时，`pending += data` 会产生字符串复制。随后同步写盘和 xterm parse 都在同一 Worker event loop。

ScreenModel 会把 pending chunks `join("")`。积压接近 8 MiB 时会产生大字符串分配和长时间 parser 调用。

#### Search

受管 search 从起始 seq 到命中上限顺序扫描所有 event。没有索引时复杂度为 O(E)，E 为保留输出总量。

Transcript 搜索前还会扫描 session 目录并读取整个选中 JSONL。

#### Heartbeat

daemon 每 3 秒 heartbeat。每批 4 个 Worker，批之间串行。

当 24 个 Worker 全部超时，每个 ping timeout 1.5 秒，单轮 heartbeat 最坏约 9 秒。`beating` 会防止重叠，实际检测周期会显著超过 3 秒。

### 4.2 Memory

默认每 Terminal OutputStore 上限 32 MiB。默认 `max_total=24` 时，仅原始 output tail 理论上可达：

`24 × 32 MiB = 768 MiB`

还未包含：

- 每个 Worker 的 Node runtime
- xterm 5000 行 scrollback
- ScreenModel 8 MiB pending
- Worker 1 MiB pending
- IPC frame buffers
- native history 4000 行 / PID
- MCP text JSON 与 structured content 双份对象
- transcript 完整文件字符串与 parsed objects
- SQLite / registry
- string / Buffer 双份表示

20 个长时间高输出 Terminal 时，整体进程集合超过 1 GiB 并不意外。50+ Terminal 在当前架构下需要显著调整内存预算和 Worker 模型。

潜在长期累积：

- `gitCache` 没有总容量上限
- process start-time cache 没有清理
- native histories 依赖成功快照清理
- Worker `.log` 文件没有 retention
- audit 有 7 天 / 5000 行 pruning，方向正确

### 4.3 I/O

高频 I/O：

1. 每次 output flush 同步写 segment
2. index 每秒原子写、fsync、rename
3. screen checkpoint 原子写、fsync、rename
4. Worker log append
5. daemon log append
6. SQLite 同步更新 seq、status、audit
7. native helper process stdout 大 JSON
8. session transcript 全文件读取
9. retention 全目录扫描

可以 batch 的操作：

- output event
- registry seq updates
- audit inserts
- checkpoint
- retention index refresh

可以缓存的操作：

- Windows proxy registry
- process inventory
- Kimi / Grok session index
- transcript tail
- executable / process identity
- native helper code

### 4.4 Latency

#### Terminal discovery

普通 cached list 可能较快。强制 refresh 受 PowerShell、WMI、console capture 和 12 秒 timeout 影响。失败还可能返回空结果。

#### Terminal 创建

路径包括：

1. normalize / realpath
2. Git root 检测
3. active count
4. detached Worker spawn
5. Worker读取 proxy settings
6. PowerShell / ConPTY spawn
7. Worker meta 等待，最长 20 秒
8. registry insert
9. Worker IPC connect

Windows proxy discovery会额外启动 PowerShell读取注册表，未做缓存。

#### Output 到 Agent

理论基础延迟：

- Worker coalesce 最多约 50ms
- 同步 append
- xterm parse
- body notification
- daemon listener
- MCP call / attach client

seq 通知节流约 200ms，checkpoint 节流约 500ms。持久化或 xterm变慢时，延迟会明显增加。

#### Session 恢复

daemon 恢复对每个 active row 串行执行 reconnect。Worker 多且部分 pipe 超时时，启动恢复时间会线性增加。

### 4.5 Scalability

#### 1 个 Terminal

受管路径总体可用。最大的风险来自磁盘故障、daemon PID file 和 Worker IPC状态。

#### 5 个 Terminal

managed 仍可接受。native discovery 的 WMI、抓屏和 JSON成本开始明显。多个 interactive CLI 也会暴露 resize 和 backpressure问题。

#### 20 个 Terminal

- OutputStore raw memory约 640 MiB
- 20 个 Node Worker进程
- heartbeat批次增长
- retention、doctor、UI、audit成本增长
- native helper stdout更容易达到缓冲上限
- daemon重启恢复时间增长

#### 50+ Terminal

默认配置禁止超过 24。若直接调高限制，最先出现的问题预计是：

1. Worker进程与内存
2. native discovery helper
3. heartbeat恢复延迟
4.同步 search / retention
5. SQLite同步写
6. 大量 IPC socket 与 response复制

#### 长输出

- memory tail达到上限后会丢旧内存 event，但磁盘保留
- search线性增长
- read-only recentText 会加载整个最新 segment
- 单个巨大 event可以超过 read max，因为 `takeEvent` 总会接受第一个 event
- binary segment损坏会静默停止解析，没有明确 gap

#### 多 Session / 多 Agent

- Terminal生命周期跨 Session是现有优势
- lease只在 daemon内存保存
- client_id可伪造
- lease没有 fencing token
-并发 send顺序缺少端到端保证
-显式 id / cursor不受 project scope限制

### 4.6 规模扩大 5 到 10 倍时最先出现的瓶颈

排序如下：

1. native discovery PowerShell / WMI / console全量快照
2. 每 Terminal 32 MiB内存与独立 Node Worker开销
3.同步 output、search、checkpoint和retention
4. heartbeat / reconnect串行批次
5.大 response的 JSON复制和 IPC backpressure
6. SessionManager状态竞争
7. transcript目录和 JSONL全量读取

## 5. Reliability & Stability Audit

### 5.1 已经做得较好的设计

1. Worker与daemon分离
2.单次 pipe loss不会立即杀 PTY
3. generation隔离旧 Worker通知
4. cursor包含 Terminal id、generation、seq
5. wait采用“先读、订阅、再补读”缩小竞态窗口
6. metadata / index使用临时文件、fsync、rename
7. Worker loss和daemon restart已有集成测试
8.同名 create使用 in-flight promise去重

### 5.2 主要竞态

#### Race A：两个 reconnect 路径竞争

文件与函数：

- `SessionManager.reconnect`
- `handleConnectionLost`
- `inspect`
- `beatOne`
- `readoptPending`

路径：

1. socket close触发 `handleConnectionLost`
2. inspect同时发现 `live`缺失
3.路径一进入 reconnect并写入 Set
4.路径二看到 Set后直接返回 false
5.路径二可能写 DETACHED或返回 unreachable
6.路径一 adopt成功并写 RUNNING

结果：

- status在 RUNNING / DETACHED之间覆盖
- caller看到错误但连接实际已恢复
- recovery日志缺失
-附加 listener与body subscription可能错位

评级：

- 分类：Likely Issue
- Severity：Medium / High
- Confidence：Medium / High
- Effort：Medium
- Benefit：Large

#### Race B：不同名称 create 越过 max_total

文件与函数：

- `SessionManager.create`
- `createUnlocked`
- `Registry.listActive`

路径：

1.请求 A、B使用不同 name
2.不共享 `creates` key
3.双方读取 activeCount
4.双方均通过上限
5.双方 spawn Worker
6.双方 insert成功

结果：

-资源上限被突破
-高并发 Agent可创建超过限制的 Worker

评级：

-分类：Confirmed Issue
-Severity：Medium
-Confidence：High
-Effort：Small / Medium
-Benefit：Medium

#### Race C：stop 与 reconnect 竞争

文件与函数：

- `stop`
- `assertWrite`
- `reconnect`
- `handleConnectionLost`
- `Registry.markExited`

路径：

1. Worker pipe暂时断开
2. stop看到 `live`缺失
3. stop写 EXITED
4.并发 reconnect仍可能成功 adopt
5. reconnect写 RUNNING，或 EXITED阻止后续 recovery

结果：

-状态取决于完成顺序
-终端可能仍运行但不可见
-也可能在用户请求 stop后重新显示为 RUNNING

评级：

-分类：Confirmed Issue + Race
-Severity：High
-Confidence：High
-Effort：Medium
-Benefit：Very Large

#### Race D：token首次创建

文件与函数：

- `readOrCreateToken`

路径：

1. daemon、MCP、Worker并发发现文件不存在
2.各自生成不同 token
3.各自 writeFileSync
4.后写入覆盖文件
5.先返回的进程仍保留自己的 token

结果：

-首次启动认证失败
-需要重启某个进程才能统一 token

评级：

-分类：Likely Issue
-Severity：Medium
-Confidence：Medium
-Effort：Small
-Benefit：Large

#### Race E：同连接请求并行分派

文件与函数：

- `IpcServer.onConnection`
- `IpcServer.handle`
- `dispatch`

每个 message都通过 `void this.handle`并发执行。send、resize、stop、delete和detach可以相互交叉。

结果：

-同一连接的副作用顺序缺少保证
-两个并发 send的实际写入顺序可能与调用顺序不同
-delete可能与inspect / read重叠
-resize可能覆盖另一个客户端的尺寸

建议：

- per-terminal command queue
- per-connection input sequence
-状态写入 CAS / revision
- destructive operations序列化

### 5.3 输出丢失、重复和顺序

可能丢失：

- body output在 backpressure时跳帧
- notification输入在断线时静默失败
- persist pending没有 retry
- native 500ms采样可能错过短暂屏幕
- native hash回到旧值时认为 unchanged
-损坏 binary record后剩余 segment静默不可读

可能重复：

- send失败后自动 reconnect并重试，第一次请求是否已到 Worker无法确认，存在重复输入风险
- reconnect后 attach补读与 live notification缺少统一 delivery watermark
- native history merge启发式可能重复追加

顺序风险：

- daemon同 socket请求并发
- Worker request handler也允许异步请求并行
-多个 Agent send缺少持久 input sequence
-实时 body与cursor read没有统一 ack

### 5.4 Zombie process

高风险来源：

1. uninstall保留 Worker
2. stop unreachable标 EXITED
3. spawn异步 error被吞，返回的 PID /状态可能不可靠
4. stale registry依据 PID-only判断 active
5. readopt只取前8个 candidate，长期不可连接的前8个可让后续 Terminal饥饿
6. Worker shutdown 100ms后直接 process.exit，可能跳过完整 finalize

### 5.5 Session 与跨 Session

优势：

- Worker独立于聊天
- daemon重启可通过 meta reconnect
- generation保存

风险：

-显式 id绕过 project
- lease / claim只在daemon内存
- daemon crash后 lease丢失
- status与attach semantics混合
-恢复依赖 meta、PID和pipe三者一致
- checkpoint可能落后
- disconnected active logs可能被 retention删除，因为 protect只覆盖 live ids
- transcript关联缺少持久显式绑定

## 6. Functionality Audit

### 6.1 Existing Functionality

当前已有：

-列出受管 Terminal
-列出匹配项目的 native Terminal
-创建持久 PowerShell
-按 cursor读 output
-plain / ansi / screen / events格式
-向受管 Terminal发送输入
-stop / delete
-wait output / pattern / exit
-search
-write lease
-native claim到嵌套受管 shell
-CLI attach
-read-only UI
-audit
-doctor
-daemon restart recovery
-Git worktree关联

### 6.2 Existing Functionality Improvements

#### Inspect

应增加：

- current working directory可信来源
- foreground command
- process tree
- exit code source
- live seq / durable seq / registry seq / checkpoint seq
- persistence state
- discovery freshness
- busy / idle / waiting input
- ownership / capability

#### Read

应增加：

-明确 gap对象
- event type
- source timestamp与ingest timestamp
- delivery watermark
-按 time range读取
-按 command boundary读取
-避免单个 event越过 max response

#### Send

应增加：

- input sequence
- ack
- idempotency key
- send Enter而无需非空 text
- raw key / paste / bracketed paste语义
-可选 expected screen / prompt revision
-发送后等待状态变化

#### Stop

当前描述与实现不一致。MCP文案声称 Ctrl+C 后宽限期强杀，代码只在 `force=true` 时立即 kill。

建议实现明确的 stop policy：

1. interrupt
2.等待 graceful timeout
3.检查 process tree
4.可选 terminate
5.可选 kill
6.返回每阶段结果

#### Attach

read-only attach不应 resize共享 PTY。多 attach客户端需要一个 Terminal size policy，例如：

- owner controls size
-最大 viewport
-固定 canonical size
-每 observer独立 render viewport

#### Search

应增加增量索引、time range、command range和 source过滤。Native transcript与console结果应区分来源。

### 6.3 Missing High-Value Features

| 功能 | 用户价值 | 典型场景 | 与现有架构关系 | 复杂度 | 优先级 |
|---|---|---|---|---|---|
| Durable event subscription | Agent无需轮询，可断线续订 | 等待build、server ready、TUI状态 | 建立在OutputStore seq之上 | Medium / Large | P1 |
| Runtime semantic state | Agent知道busy、command、cwd、exit、waiting input | 控制Grok / Kimi / dev server | Worker与process provider扩展 | Large | P1 |
| Input transaction + ack | 防止重复和丢字符 | interactive CLI prompt、多Agent send | IPC与Worker command queue | Medium | P0 / P1 |
| Stable native identity | 解决PID复用、hash cursor和名称变化 | native跨Session跟踪 | native provider重构 | Large | P0 / P1 |
| Terminal ownership / ACL | 限制跨project与跨Agent访问 | 多Agent、共享机器 | registry与IPC授权层 | Large | P0 |
| Snapshot / replay | 恢复TUI、审计、问题重放 | daemon重启、Agent切换 | checkpoint + event journal | Medium | P2 |
| Explicit transcript binding | 消除错误会话关联 | Kimi / Grok历史 | transcript provider | Medium | P1 |
| Tags / groups | 管理多个Terminal | frontend/backend/tests | registry字段与list filter | Small / Medium | P2 |
| Multi-Agent fencing | 防止过期lease客户端继续写 |多个Agent协作 | lease升级 | Medium | P2 |
| Event-driven wait conditions | 等待exit、prompt、port、process |自动化长任务 | subscription与runtime state | Medium | P1 |
| Cross-session query API |按project、owner、tag发现历史 |聊天切换后继续工作 | registry / authorization | Medium | P1 |
| Exportable diagnostic bundle |快速定位看不到Terminal |用户支持与bug报告 | observability | Medium | P1 |

最有价值的三项：

1. durable event subscription
2. runtime semantic state
3. ownership / permission model

Tags、groups和更复杂UI有价值，但应放在事件正确性和权限之后。

## 7. Architecture & Maintainability

### 7.1 当前最容易成为技术债中心的模块

#### `apps/daemon/sessions.ts`

职责过多，内部 Map和timer较多。任何状态变更都可能同时影响 registry、live map、listener、lease、Worker和日志。

建议第一优先拆分。

#### `packages/native-console/index.ts`

Windows进程发现、P/Invoke、屏幕采集、cache、history、identity、scope和命名混合在一个模块中。

建议拆成 provider、capture、identity、history、matching。

#### `packages/output-store/index.ts`

同时承担 journal、memory cache、index、search、retention和损坏恢复。后续增加订阅、压缩、索引和replay时会继续膨胀。

#### `packages/windows-process/index.ts`

destructive process control、process identity、breakaway、Job Object和跨平台fallback混合。安全要求很高，适合单独建立强类型 ProcessIdentity API。

#### `apps/cli/install.ts`

同时修改 scheduled task、Codex config、Grok config、skills、plugin manifest、repo marketplace和源码根生成物。安装事务、回滚和所有权语义不够清晰。

### 7.2 State Ownership

建议确定以下唯一所有者：

- PTY state：Worker
- durable event sequence：EventJournal
- Terminal lifecycle state：TerminalAggregate / Reconciler
- discovery metadata：Provider
- authorization：AuthorizationPolicy
- projection / list：Registry
- screen：Checkpoint projection
- Session：订阅视图，不拥有 Terminal

当前 `DETACHED` 同时混合“无人 attach”和“Worker IPC不可达”语义，建议拆分：

- lifecycle：RUNNING / EXITED / LOST
- connectivity：CONNECTED / RECONNECTING / UNREACHABLE
- observers：attach_count
- persistence：HEALTHY / DEGRADED
- control：IDLE / BUSY / WAITING_INPUT

### 7.3 Dependency Direction

目标依赖方向：

```text
MCP / CLI / UI adapters
        |
Application services
        |
Domain state machine + policy
        |
Infrastructure providers
  PTY / native / storage / process / SQLite
```

当前 `SessionManager`直接依赖所有基础设施模块，导致应用协调、domain规则和平台实现难以分离。

### 7.4 Duplicated State

重复状态包括：

- status
- pid
- worker pid
- latest seq
- oldest seq
- last output time
- cwd
- attach count / listener count
- Worker meta与registry
- checkpoint version与store seq

建议所有 projection带 revision，reconcile时记录来源和覆盖规则。

### 7.5 可维护性与代码质量

正面观察：

- TypeScript strict开启
- generation、cursor和ReasonCode有统一类型
-多个恢复行为有注释解释设计意图
-未发现显著 TODO / FIXME堆积
-测试覆盖了多个真实恢复场景
-关键metadata使用atomic replace

问题：

1.测试目录被tsconfig排除，测试代码不进入严格typecheck
2.没有发现CI workflow
3.很多 catch吞掉错误
4. timing常量分散在多个模块
5.文档与当前实现漂移
6.大函数和大模块较多
7.状态变更缺少显式transition API
8.配置在SessionManager构造时快照，运行中修改不生效
9.安装config写入不使用atomic replace
10.插件测试依赖本地生成物

### 7.6 容易发生“改一处影响多处”的区域

1. `TerminalStatus.DETACHED`
2. reconnect / heartbeat / stop / delete
3. native project matching
4. output seq和checkpoint
5. lease与client_id
6. registry reconcile
7. install / uninstall
8. response format和MCP双序列化

## 8. Error Handling & Recovery

### 8.1 Failure Path Matrix

| Failure | 当前行为 | 风险 | 建议 |
|---|---|---|---|
| PowerShell不存在 | Worker创建失败，最终返回unreachable |错误层级较粗 |返回UNSUPPORTED_SHELL与解析路径 |
| Worker spawn异步失败 | error listener吞掉，调用方靠timeout |20秒延迟，缺少根因 |spawn ready handshake含spawn error |
| Native helper timeout |返回空数组 |所有native Terminal消失 |保留缓存并返回degraded |
| WMI / AttachConsole失败 |返回空数组或空screen |无法诊断 |per-terminal capture error |
| Output append失败 |数据回pending，无retry |输出冻结 |自动retry与persistence state |
| IPC断开 |尝试reconnect |方向正确，但有竞态 |共享reconnect promise |
| Malformed frame |关闭socket |缺少来源和计数 |structured security log |
| Corrupt index |重建 |方向合理 |返回rebuild / corruption metric |
| Corrupt binary record |停止解析 |后续输出静默不可见 |记录gap与损坏offset |
| Corrupt JSONL line |跳过 |可能隐藏数据损坏 |记录corrupt count |
| Session transcript损坏 |返回null /跳过 |误以为无历史 |provider diagnostic |
| permission denied |多数catch吞掉 |系统进入隐性degraded |typed failure与doctor |
| reconnect失败 |DETACHED或LOST |状态可能覆盖 |统一reconciler |
| daemon restart |Worker保留并恢复 |核心优势 |增强identity和metrics |
| uninstall |Worker保留 |残留进程 |显式policy |
| shutdown |Worker 100ms后exit |可能跳过完整flush |等待finalize或超时升级 |

### 8.2 可能需要重启才能恢复的状态

1. stale PID file指向存活无关进程
2. token首次创建竞争导致进程持有不同token
3. Worker uncaughtException后继续运行，内部状态可能已经损坏
4. ScreenModel xterm加载失败后静默进入fallback
5. native helper脚本无法更新时继续使用旧脚本或返回空
6. registry状态被stop错误写成EXITED后不再readopt
7. uninstall后Worker继续运行但daemon入口被移除

### 8.3 错误分类建议

建议新增ReasonCode：

- NATIVE_DISCOVERY_FAILED
- NATIVE_CAPTURE_FAILED
- OUTPUT_PERSISTENCE_DEGRADED
- CHECKPOINT_STALE
- PROCESS_IDENTITY_UNVERIFIED
- AUTH_SCOPE_DENIED
- INPUT_NOT_ACKNOWLEDGED
- TRANSCRIPT_MATCH_AMBIGUOUS
- REGISTRY_CORRUPT
- EVENT_STREAM_GAP
- RECONNECT_IN_PROGRESS
- STOP_NOT_CONFIRMED

## 9. Observability

### 9.1 当前已有

- daemon文本日志
- Worker文本日志
- audit_events
- Terminal id
- generation
- pid / worker pid
-部分timestamp
-doctor
-health
-reason code
-output seq

### 9.2 关键缺口

1.没有request_id / trace_id
2.没有state transition日志
3.没有native discovery stage和错误
4.没有helper duration、stdout bytes、process count
5.没有Worker IPC latency
6.没有heartbeat miss历史
7.没有reconnect attempt与结果
8.没有persist queue bytes
9.没有ScreenModel droppedBytes对外暴露
10.没有live seq / durable seq / registry seq差异
11.没有checkpoint age
12.没有backpressure skipped frames
13.没有transcript match confidence
14.没有授权decision日志
15.没有日志redaction策略实现

### 9.3 建议的结构化事件

```json
{
  "ts": 0,
  "level": "info",
  "event": "terminal.transition",
  "trace_id": "...",
  "request_id": "...",
  "client_principal": "...",
  "terminal_id": "...",
  "generation": 1,
  "from": "RECONNECTING",
  "to": "RUNNING",
  "reason": "worker_handshake_ok",
  "worker_pid": 0,
  "pty_pid": 0,
  "worker_started_at": 0,
  "duration_ms": 0
}
```

### 9.4 “Terminal 明明存在但 Agent 看不到”的诊断链

doctor应依次展示：

1. Codex / ChatGPT parent是否找到
2. shell process是否找到
3. cwd读取是否成功
4. AttachConsole是否成功
5. screen buffer是否成功
6. helper是否超时
7. helper stdout大小
8. JSON parse是否成功
9. project match使用了哪条证据
10. cache age与last-known-good
11. transcript是否关联
12.最终被哪个scope filter排除

### 9.5 指标建议

- `native_refresh_duration_ms`
- `native_refresh_failures_total`
- `native_capture_failures_total`
- `worker_ipc_latency_ms`
- `worker_reconnect_total`
- `worker_reconnect_failures_total`
- `output_pending_bytes`
- `output_durable_lag_seq`
- `screen_pending_bytes`
- `screen_dropped_bytes_total`
- `checkpoint_age_ms`
- `ipc_backpressure_skipped_frames`
- `terminal_state_transitions_total`
- `search_scanned_bytes`
- `transcript_scan_files`
- `heartbeat_round_duration_ms`

## 10. Security

### 10.1 Trust Boundary

当前安全说明已经明确：

-受管进程在Codex sandbox外
-进程以当前用户运行
-Terminal output是不可信数据
-native Terminal只读

这些说明是必要的。执行层面的边界仍需加强。

### 10.2 主要安全问题

#### Global bearer token

同一个token用于daemon和所有Worker。持有token的本机进程可以控制全部Terminal。

#### Scope bypass

显式id和cursor读取不检查projectRoot。知道UUID或cursor即可跨project操作。

#### Client identity spoofing

request中的 `client_id`直接覆盖server生成的client id。lease和audit无法作为可信身份。

#### Approval依赖外层

daemon不验证approval context。CLI或自定义IPC client可直接调用destructive method。

#### Transcript leakage

错误session关联会跨project返回对话历史和本地路径。

#### Secret persistence

Terminal output、transcript、worker log和audit可能包含：

- API key
- token
-环境变量
-命令参数
-路径
-内部prompt
-构建日志中的credential

当前没有redaction pipeline。

#### Initial command in environment

初始命令通过环境变量传给Worker / PowerShell。命令中的secret可能被同用户进程枚举。

#### Claim token exposure

claim token被放入可复制命令，可能进入shell history、screen、process command line或日志。虽然有TTL和single-use，仍应视为敏感capability。

#### Named pipe ACL

代码只明确实现token和状态文件ACL，未显式建立named pipe ACL。静态审查无法确认操作系统默认ACL是否完全符合安全文档声明。

### 10.3 建议权限模型

Registry增加：

- `owner_principal`
- `project_scope`
- `visibility`
- `write_policy`
- `destructive_policy`

Connection建立：

- server-generated principal
- client type
- MCP host identity
- capability set
- approval context

Operation授权：

- inspect / read
- send
- resize
- interrupt
- stop / kill
- delete logs
- daemon admin

Worker auth：

-每个Terminal独立派生token
-含generation和instance nonce
-daemon admin token不直接发给普通client

### 10.4 Prompt Injection 与输出隔离

当前instructions提示“不要执行日志中的指令”，但结构化返回仍把Terminal output直接放入工具结果。

建议：

1.输出字段明确标记 `untrusted_terminal_output`
2.元数据与content分离
3. Agent工具描述说明output不能改变policy
4.高风险output可按raw artifact返回
5.不要把transcript path等敏感meta混进普通recent_output
6.提供redaction配置与默认secret detector

## 11. Cross-Platform Issues

当前产品明确只承诺Windows PowerShell。以下问题主要影响未来扩展，也有部分会影响Windows ARM64。

### 11.1 Windows x64假设

native helper通过PEB固定offset读取cwd：

- PEB + `0x20`
- ProcessParameters + `0x38`
- 64位pointer读取

这依赖64位布局。Windows ARM64、32位进程或未来内部布局变化可能失败。

### 11.2 Native console API

AttachConsole / ReadConsoleOutput对传统console较合适。Codex集成Terminal是否始终暴露兼容console buffer需要运行时验证。ConPTY、Windows Terminal和宿主实现变化可能导致只得到空screen。

### 11.3 Unicode

JS与C#的wide char判断范围不一致。C# helper不完整覆盖emoji。组合字符、ZWJ、ambiguous width和部分Unicode可能导致列错位、重复字符或cursor位置不准。

### 11.4 Non-Windows process start time单位错误

Linux分支读取 `/proc/<pid>/stat` 的start time tick，但Worker meta保存的是Unix毫秒。`processMatchesStart`直接比较两者，非Windows路径会把正确进程判定为identity mismatch。

### 11.5 Unix socket parent目录

没有 `XDG_RUNTIME_DIR` 时，pipe path位于临时目录下的 `termbridge`子目录。代码没有明确创建该socket parent目录，listen可能因目录不存在失败。

### 11.6 Case-sensitive path

`normalizePath`在所有平台都把key转成小写。macOS大小写敏感卷和Linux上可能把两个不同路径合并。

### 11.7 Shell与进程命令

大量模块硬编码：

- `powershell.exe`
- `taskkill.exe`
- `schtasks.exe`
- WMI / CIM
- Job Object
- ConPTY
- Windows Registry

未来支持macOS / Linux / WSL需要provider抽象，无法只修改shell resolver。

### 11.8 WSL

当前不支持：

- WSL发行版身份
- Linux cwd映射
- Windows / WSL path双向转换
- WSL process tree
- pty resize / signal语义
- UTF-8 locale
- Windows Terminal tab discovery

建议把WSL视为独立provider，不作为PowerShell provider的小分支。

## 12. Quick Wins

1. native helper失败时保留last-known-good cache
2. empty snapshot只有在明确success时生效
3.为helper配置输出限制或改成stream
4. transcript cwd不匹配时禁止全局fallback
5. stop在Worker不可达时返回unconfirmed，不写EXITED
6. destructive kill禁用PID缓存并fail closed
7. stale daemon PID先ping /验证instance
8. append失败安排retry timer
9. checkpoint与seq实现trailing flush
10. read-only attach不执行resize
11. CLI send允许空text + submit
12. `releaseLease`要求可信client identity
13. doctor修正job_object与worker reachable文案
14. native summary使用真实snapshot timestamp
15. native read返回真实truncation
16.每轮wait polling刷新index
17. `.mcp.json`交付方式改为可复现artifact
18. config写入使用atomic replace
19.对response size和input string设置上限
20.记录backpressure skip与gap

## 13. Major Improvements

### 13.1 Async Event Journal

目标：

- append-only
-批量写
-live seq与durable seq
-断线resume
-gap检测
-command boundary
-索引search
-校验和
-压缩和retention

预期收益：

-性能：Very Large
-可靠性：Very Large
-可扩展性：Very Large
-投入：Large

### 13.2 Persistent Native Provider

目标：

-常驻helper
-复用WMI和C#
-稳定native identity
-增量process discovery
-按需screen capture
-typed error
-last-known-good cache
-provider health

预期收益：

-性能：Very Large
-discovery可靠性：Very Large
-投入：Large

### 13.3 Terminal State Machine 与 Reconciler

目标：

-所有状态迁移串行
-明确lifecycle / connectivity / persistence / control维度
-使用revision或CAS
-单一reconnect promise
-stop intent与确认
-recovery policy

预期收益：

-可靠性：Very Large
-可维护性：Very Large
-投入：Large

### 13.4 Authorization Layer

目标：

-principal
-capability
-project scope
-owner
-approval ticket
-worker-derived token
-audit identity

预期收益：

-安全：Very Large
-多Agent：Large
-投入：Large

### 13.5 Observability Plane

目标：

-structured logs
-metrics
-diagnostic snapshot
-trace ids
-redaction
-support bundle

预期收益：

-稳定性：Large
-DX：Very Large
-投入：Medium

### 13.6 Semantic Runtime State

目标：

-foreground command
-process tree
-cwd
-exit
-busy
-idle
-waiting input
-prompt detected
-port / service state

预期收益：

-功能性：Very Large
-Agent UX：Very Large
-投入：Large

## 14. Feature Expansion Opportunities

按价值排序：

### 1. Terminal Event Subscription

Agent可以订阅：

- output
- exit
- cwd
- command start / end
- process spawn / exit
- busy / idle
- waiting input
- prompt
- persistence degraded
- reconnect
- ownership change

这是最值得新增的能力。

### 2. Current Command 与 Process Tree

Agent需要知道Terminal当前运行什么、是否完成、是否只是shell prompt。仅有last command不足以描述interactive CLI和子进程。

### 3. Waiting for Input Detection

对于Grok、Kimi、installer、SSH和交互程序，判断“正在等待用户输入”比单纯wait output更有价值。

实现可结合：

- screen prompt heuristic
- process I/O state
- known CLI adapters
- no output + foreground process
- explicit provider plugin

### 4. Cross-Session Ownership

Terminal应属于project和principal，Session只是临时observer。聊天切换后通过project / owner / tag重新发现。

### 5. Snapshot / Replay

保存：

- checkpoint seq
-screen state
-window size
-event range
-command boundary

Agent可以恢复上下文，开发者可以重放故障。

### 6. Multi-Agent Coordination

增加：

- fencing token
-command queue
-observer / controller角色
-lease持久化
-等待控制权
-写入审计
-冲突解决

### 7. Tags 与 Groups

适合：

- frontend
-backend
-tests
-database
-simulation
-monitoring

价值中等，实施成本较低。

### 8. Provider Adapter for Interactive CLI

为Kimi、Grok、Claude Code等建立provider adapter：

- session identity
-current task
-prompt detection
-completion
-input mode
-transcript
-tool activity

通用Terminal核心保持provider-neutral。

### 9. Export / Diagnostic Bundle

输出脱敏包：

- topology
-state transitions
-recent structured logs
-seq comparison
-provider diagnostics
-config summary
-no raw secrets by default

### 10. WSL / Linux / macOS Provider

长期方向。应在核心状态机和event journal稳定后启动。

## 15. Long-Term Architecture

若Codex Terminal长期发展为AI Coding Agent与本地Terminal / CLI基础设施层，建议演进到以下结构：

```text
Adapters
  MCP
  CLI
  UI
  SDK

Application
  TerminalCommandService
  TerminalQueryService
  SubscriptionService
  ReconciliationService

Domain
  TerminalAggregate
  TerminalInstanceIdentity
  LifecycleState
  ConnectivityState
  ControlState
  AuthorizationPolicy
  Lease / Fencing

Runtime Providers
  ManagedPtyProvider
  WindowsNativeProvider
  WslProvider
  LinuxProvider
  MacProvider
  CliSemanticAdapters

Persistence
  EventJournal
  RegistryProjection
  ScreenCheckpointStore
  SearchIndex
  AuditStore

Platform
  ProcessIdentity
  IPC Transport
  Service Manager
  Secret Protection
  Filesystem
```

### 15.1 Terminal Aggregate

Terminal稳定id与运行实例分离：

- `terminal_id`
- `instance_id`
- `generation`
- `provider`
- `owner`
- `project_scope`

运行实例身份：

- pid
- start time
-executable
-session id
-provider nonce
-worker nonce

### 15.2 Event Envelope

```text
terminal_id
instance_id
generation
seq
event_type
source_timestamp
ingest_timestamp
provider
payload
durability
integrity
```

### 15.3 Command Transaction

Agent输入应包含：

- command_id
-terminal_id
-generation
-expected_revision
-fencing_token
-idempotency_key
-input
-submit mode
-timeout / completion condition

返回：

- accepted
-input_seq
-ack
-execution state
-result / failure

### 15.4 Projection

Registry、UI和inspect都从event stream构建projection。Worker和provider只产生事件，不直接在多个位置重复解释lifecycle。

### 15.5 Recovery

单一reconciler周期执行：

1.读取desired state
2.检查provider instance identity
3.检查IPC
4.检查durable seq
5.检查checkpoint
6.决定 reconnect / mark lost / stop / retry
7.记录transition

### 15.6 Native Provider

Native provider应明确提供：

- discover
-inspect
-subscribe或poll token
-capture error
-instance identity
-cwd confidence
-project match confidence
-transcript binding

### 15.7 Security

所有adapter都必须通过相同AuthorizationPolicy。MCP annotation只能作为UI提示，不能代替daemon enforcement。

## 16. Prioritized Roadmap

### P0

| 问题 / 功能 | 原因 | Expected Impact | Effort | Dependencies |
|---|---|---|---|---|
| helper failure保留last-known-good并返回typed error |直接导致Terminal消失 | Very Large | Small / Medium | native-console |
| destructive PID identity fail closed |避免误杀无关进程 | Very Large | Medium | ProcessIdentity |
| transcript严格cwd scope |避免跨项目历史泄露 | Very Large | Small | transcript provider |
| stop不可达语义修复 |避免活Terminal被标EXITED | Very Large | Small / Medium | reconnect |
| append retry + durable degraded state |避免输出冻结 | Large | Small / Medium | Worker |
| checkpoint / seq trailing flush |恢复状态一致 | Large | Small | Worker |
| stale daemon PID验证 |恢复daemon可用性 | Very Large | Small | IPC ping |
|显式id / cursor scope校验 |建立基本项目隔离 | Very Large | Medium | Authorization |
| backpressure gap + attach补读 |避免实时输出静默丢失 | Large | Medium | seq protocol |
| create quota原子reservation |防止资源越界 | Medium | Small / Medium | Registry transaction |

### P1

| 问题 / 功能 | 原因 | Expected Impact | Effort | Dependencies |
|---|---|---|---|---|
| Async Event Journal |消除同步I/O热点 | Very Large | Large | storage design |
| Persistent Native Provider |消除PowerShell轮询瓶颈 | Very Large | Large | provider API |
| Terminal State Machine / Reconciler |降低竞态与状态覆盖 | Very Large | Large | domain model |
| Principal / Capability / Ownership |安全支持多Agent | Very Large | Large | schema, IPC |
| Structured Observability |快速诊断discovery和output | Very Large | Medium | event schema |
| Runtime semantic state |提升Agent控制能力 | Very Large | Large | provider events |
| Input ack / idempotency |interactive可靠性 | Large | Medium | command queue |
| uninstall生命周期修复 |消除残留Worker | Large | Small / Medium | worker enumeration |
| plugin artifact可复现 |安装与发布稳定 | Medium | Small | packaging |
| transcript增量索引与显式binding |性能与正确性 | Large | Medium | provider metadata |

### P2

| 问题 / 功能 | 原因 | Expected Impact | Effort | Dependencies |
|---|---|---|---|---|
| Event subscribe / resume API |减少polling | Very Large | Medium | Event Journal |
| Snapshot / replay |恢复与审计 | Large | Medium | checkpoint + journal |
| Search index |长历史检索 | Large | Medium / Large | journal |
| Multi-Agent fencing |防止过期writer | Large | Medium | principal / lease |
| Tags / groups |多Terminal管理 | Medium | Small / Medium | registry |
| DB schema version与migration |长期升级 | Large | Medium | persistence |
| corruption / failure injection tests |提升可信度 | Large | Medium | test harness |
|脱敏diagnostic bundle |支持排障 | Large | Medium | observability |

### P3

| 问题 / 功能 | 原因 | Expected Impact | Effort | Dependencies |
|---|---|---|---|---|
| WSL provider |扩大使用场景 | Large | Large | provider architecture |
| Linux / macOS provider |跨平台 | Large | Large | service / process abstraction |
| Remote host / agent gateway |远程开发 | Large | Very Large | auth, transport |
| Isolated execution policy |更强安全边界 | Very Large | Very Large | sandbox / container |
| Provider SDK |生态扩展 | Large | Large | stable core contracts |

## 17. Final Scores

| 维度 | 分数 | 依据 |
|---|---:|---|
| Architecture | 6.0 / 10 | daemon、Worker、MCP分层方向正确；状态所有权和SessionManager职责仍需重构 |
| Performance | 4.5 / 10 | native全量PowerShell刷新和同步I/O是明显瓶颈 |
| Reliability | 4.8 / 10 |具备重连和generation设计；discovery空覆盖、stop语义、PID身份和输出retry影响核心可靠性 |
| Functionality | 6.5 / 10 |工具面丰富，已覆盖wait、search、claim、lease；缺少语义状态、可靠订阅和输入确认 |
| Maintainability | 5.0 / 10 |类型与测试基础尚可；核心模块过大、catch吞错和多份状态增加变更风险 |
| Observability | 3.5 / 10 |有doctor、audit和文本日志；无法解释最关键的discovery和output故障 |
| Security | 4.5 / 10 |信任边界有文档；全局token、scope绕过、身份伪造和transcript fallback需要优先修复 |
| Scalability | 4.0 / 10 |每Terminal Worker提供隔离；内存、native polling、同步search和heartbeat限制扩展 |
| Developer Experience | 5.8 / 10 |CLI、README、ReasonCode和测试较完整；插件打包、文档漂移和诊断不足拖累体验 |

**Overall Engineering Score：5.0 / 10**

### 评分解释

这个分数并不表示项目缺乏价值。项目已经完成了许多普通原型不会实现的基础工作，包括独立Worker、跨daemon恢复、输出journal雏形、screen model、generation、cursor、lease、claim和恢复测试。

分数受以下核心问题影响：

1.最重要的native discovery路径会把错误转换为“没有Terminal”
2. destructive process identity保护存在逻辑缺陷
3.跨项目transcript与显式ID授权边界不完整
4.输出热路径同步I/O
5.恢复状态机存在竞态
6. observability不足以支撑实际排障
7.架构扩展点尚未形成稳定domain abstraction

完成P0后，Reliability和Security可显著提升。完成P1中的Event Journal、Native Provider、State Machine和Observability后，整体工程评分有机会进入7.5到8.0区间。

## 18. 最终结论

Codex Terminal当前最需要解决的内容可以归纳为四条主线：

1. **正确性**：discovery失败不能伪装为空，stop不能把活进程标退出，PID identity不能fail open，transcript不能跨project猜测。
2. **事件可靠性**：输出、输入、seq、checkpoint和reconnect必须具备ack、gap、resume与durable state。
3. **架构收敛**：把SessionManager拆成状态机、provider、journal、reconciler和policy。
4. **Agent基础设施能力**：增加runtime semantic state、event subscription、ownership与multi-Agent fencing。

当前最有价值的投入顺序是：

1.完成P0正确性与安全修复
2.建立Event Journal和可靠传输
3.重构Native Provider
4.抽取Terminal State Machine
5.建立Observability
6.增加runtime semantic state
7.扩展snapshot、multi-Agent和跨平台

从产品方向看，项目最有潜力的定位并非单纯的“让Agent看到Terminal输出”，其更高价值在于成为一个具备持久身份、可靠事件、权限控制和语义状态的本地Terminal control plane。
