# TermBridge 持久终端 MCP 产品需求文档

版本：0.2  
状态：历史需求基线（非当前运行契约）<br>
日期：2026-08-15  
修订：相对 0.1，只固化会影响开发和日常使用的硬约束。Worker 隔离、完整 attach TUI、事件等待、控制租约、嵌套 claim、插件 UI 仍属后续，本版不展开。

> 本文保留早期 MVP 决策背景，其中部分“后续”能力已经实现。当前行为以根目录 `README.md`、`docs/INSTALL.md`、`docs/TROUBLESHOOTING.md` 和 MCP 工具契约为准。

## 0. 本版固化的硬约束

1. `termbridged` 不得作为 Codex 或 `termbridge-mcp` 的子进程存活。关闭聊天或桌面应用后，受管终端必须仍在。
2. Codex 已有按聊天隔离的原生终端。TermBridge 必须用 Skill 和 MCP `instructions` 把长任务抢到自己的工具上，否则模型会继续走原生终端。
3. TermBridge 拉起的进程在 Codex sandbox 之外运行。这是明确的信任边界，必须写进安装说明和 Skill，不能假装仍受 sandbox 保护。
4. MVP 正式支持环境仅为 Windows PowerShell + ConPTY。CMD 与 WSL 可作实验开关，不进入验收。
5. MVP 不接管、不嵌套认领 Codex 原生终端。可见但未受管时，只提供诊断和“在受管终端重建”的路径。
6. 写控制采用串行写入 + `expected_generation`。强制租约不做 MVP。
7. 只读工具默认自动批准，写入工具提示批准，停止和删除必须批准。
8. 项目路径必须做 Windows 规范化，并区分 Git worktree。大小写、斜杠、`\\?\`、junction 不能导致跨聊天找不到终端。
9. PowerShell 启动协议强制 UTF-8。编码不是测试附录，是 PTY 创建的一部分。

## 1. 执行摘要

Codex 的集成终端按聊天创建，并允许模型读取当前聊天的终端输出。真实使用中存在三个连续性问题：终端读取偶发失效；新聊天无法稳定读取旧聊天中运行的终端；界面已经显示终端标签时，模型仍可能无法发现或读取该终端。TermBridge 提供独立于聊天的本地终端服务，通过 MCP 向 Codex 暴露查询、读取和控制能力。

MVP 的核心原则是：终端进程、输出缓冲、项目关联和权限状态由本地守护进程持有；Codex 聊天仅作为随时可替换的客户端。守护进程必须脱离 Codex 进程树。长任务必须由 Skill 和 MCP 指令引导到 TermBridge，而不是继续使用原生聊天终端。

## 2. 问题定义

### 2.1 聊天作用域导致中断

用户在聊天 A 中启动开发服务器、仿真、测试或构建。聊天关闭或切换后，聊天 B 缺少稳定的终端发现和读取路径。

### 2.2 终端存在但代理不可见

典型故障表现：桌面界面底部已经显示 PowerShell 终端标签，用户能够确认终端实例存在，Codex 却返回无终端、无输出或无法附着。系统当前缺少明确的状态区分，用户难以判断终端为空、连接失效、注册失效、终端属于其他聊天，还是输出接口本身失败。

### 2.3 长运行输出不适合反复复制

仿真和开发服务器可能输出数小时日志。每次读取尾部日志会重复消耗上下文，并可能遗漏中间错误。产品需要稳定的增量游标和当前屏幕快照。

### 2.4 终端控制属于高权限操作

向终端输入命令、发送 Ctrl+C、终止进程都可能改变本地环境。系统需要明确区分读取与写入，并保存审计记录。

### 2.5 原生终端工具会抢走请求

Codex 已为每个聊天提供集成终端，模型默认会使用那套工具。只暴露 TermBridge MCP 而不约束使用顺序，长任务仍会进原生终端，跨聊天恢复不会发生。

### 2.6 进程树会让“持久” silently 失败

如果守护进程或 PTY 是 MCP / Codex 的子进程，关闭桌面应用或命中 Windows Job Object 时，全部受管终端会一起退出。产品验收必须证明进程已脱离 Codex 进程树。

## 3. 产品目标

1. 受管终端在 Codex 聊天切换、聊天关闭和桌面应用重启后保持运行。守护进程不得位于 Codex 或 MCP 进程树内。
2. 任意新聊天可以按规范化后的项目根目录和名称发现终端，并在 2 秒内读取最新状态。
3. 输出读取支持增量游标和当前屏幕快照，避免重复日志和 ANSI 噪声。
4. “没有输出”必须带原因，不能用空字符串代表多种状态。
5. 对界面可见但未受管的终端，提供明确诊断和在受管终端中重建的路径。不接管原生 PTY。
6. 读取默认自动批准；输入和创建需批准；停止和删除必须批准。
7. Windows PowerShell 和 ConPTY 为唯一正式支持环境。启动时强制 UTF-8。
8. 安装 Skill 和 MCP 后，新聊天处理长任务时默认走 TermBridge，而不是原生终端。

## 4. 非目标

1. MVP 不承诺读取任意已经存在的 Codex 原生终端历史滚动区。
2. MVP 不对任意外部 Windows Terminal、CMD、WSL 或 Codex 原生终端执行注入式接管或嵌套 shell 认领。
3. MVP 不提供公网远程终端。
4. MVP 不替代完整终端模拟器 UI。
5. MVP 不承诺在守护进程本身崩溃后保留所有正在运行的 PTY，Worker 隔离属于后续增强。
6. MVP 不把受管进程放入 Codex sandbox。用户安装 TermBridge，即接受长任务在 sandbox 外以当前用户权限运行。
7. MVP 不承诺 CMD 或 WSL。二者仅可隐藏在实验开关后。

## 5. 目标用户与场景

| 用户 | 典型任务 | 主要痛点 |
|---|---|---|
| AI 编程代理重度用户 | 跨多个聊天调试同一项目 | 每个聊天的终端上下文割裂 |
| 仿真与数据任务开发者 | 运行数十分钟到数小时的任务 | 日志长、错误出现时间不确定 |
| 前端与后端开发者 | 持续运行 dev server | 新聊天无法查看旧服务器状态 |
| Windows 用户 | 以 PowerShell 为主的本地开发 | ConPTY、编码和路径兼容问题 |

## 6. 核心用户故事

- 作为开发者，我可以创建名为 `simulation` 的持久终端，在关闭当前聊天和桌面应用后继续运行。
- 作为开发者，我可以在新聊天中说“检查 simulation”，代理能够按项目找到它，而不是去读原生聊天终端。
- 作为代理，我可以只读取上次游标之后的新输出。
- 作为代理，我可以获取当前终端屏幕，正确理解进度条、覆盖输出和交互式程序。
- 作为开发者，当界面中有终端而代理看不到时，我可以得到明确诊断，以及在受管终端中重建同一命令的步骤。
- 作为开发者，我可以在任意本地终端运行 `termbridge attach`，查看同一个受管终端。
- 作为开发者，我可以看到哪个聊天或客户端向终端发送过命令。

## 7. 核心流程

### 7.1 创建与运行

1. 代理按 Skill 判断这是长任务，调用 `terminal_create`，传入规范化后的项目目录、名称和 PowerShell。
2. 守护进程创建 ConPTY，按 UTF-8 启动协议拉起 shell，登记终端 ID、generation、项目根目录和输出游标。
3. 代理调用 `terminal_send` 启动命令，必须携带当前 `generation`。
4. 输出同时写入增量日志和无头终端屏幕模型。

### 7.2 跨聊天恢复

1. 新聊天启动自己的 `termbridge-mcp`。Adapter 只连接已存在的 `termbridged`，不把 daemon 收为自己的子进程。
2. 若 IPC 未就绪，Adapter 可以请求拉起 daemon，但拉起后必须立即脱离，随后只通过命名管道通信。
3. 代理先调用 `terminal_inspect`。当前项目只有一个终端时可直接使用；多个终端时先 `terminal_list` 再 inspect。
4. 需要增量时调用 `terminal_read`，使用上一次返回的游标。

### 7.3 终端存在但不可见

1. `terminal_doctor` 检查守护进程是否独立存活、IPC、注册表、PTY、输出流和项目映射。
2. 如果当前项目没有受管终端，返回 `NO_MANAGED_TERMINAL`，明确说明检查范围仅包含 TermBridge 终端，界面中的 Codex 原生标签不在范围内。
3. 恢复建议是 `terminal_create` 并在受管终端中重新运行同一命令，或读取程序自己的日志文件。
4. 不生成 claim token，不要求用户在原生终端里执行嵌套 shell。
5. 已在原生终端里跑着的长任务，MVP 不迁移。用户选择继续只看程序日志，或停止后在受管终端重建。

### 7.4 代理路由

1. MCP `instructions` 的前 512 个字符必须自洽，写清：长任务、dev server、仿真、跨聊天查看一律使用 TermBridge；不要使用 Codex 原生终端工具处理这些任务。
2. 安装时写入 Skill，并给出可复制到项目 `AGENTS.md` 的短段落。
3. 默认入口是 `terminal_inspect`。创建、发送、停止是后续动作。`terminal_doctor` 只用于失败诊断。

## 8. 功能需求

### 8.1 P0

| ID | 需求 | 验收摘要 |
|---|---|---|
| FR001 | 本地守护进程独立于 Codex 聊天和 MCP 进程树运行 | 关闭聊天和桌面应用后，daemon 与 PTY 仍在，命令继续输出 |
| FR002 | 按规范化项目根、worktree、名称、ID 发现终端 | 不同盘符大小写、斜杠和 worktree 下，新聊天仍能定位旧终端 |
| FR003 | 终端拥有稳定 ID 和 generation | 重启后游标不会误读旧输出 |
| FR004 | 增量输出游标 | 无重复、无静默丢失 |
| FR005 | 当前屏幕快照 | 支持 ANSI、覆盖输出和 TUI 基础场景 |
| FR006 | 输入文本和 Ctrl+C / Enter | 写入串行执行，必须带 `expected_generation`，有审计 |
| FR007 | 结构化状态 | 返回 PID、cwd、运行时长、退出码、最近输出时间 |
| FR008 | `terminal_doctor` | 区分无输出、失联、未注册、已退出，以及 daemon 是否仍挂在 Codex 进程树下 |
| FR009 | 未受管终端的重建路径 | 返回 `NO_MANAGED_TERMINAL` 和 `terminal_create` 建议，不接管原生 PTY |
| FR010 | 自动启动与本地 IPC | 用户登录后服务可用；daemon 通过登录任务或等价方式拉起；命名管道不暴露到公网 |
| FR011 | Windows PowerShell 编码与路径 | 启动协议强制 UTF-8；中文路径、空格路径、ConPTY 通过测试 |
| FR012 | 日志保留与清理 | 默认有限保留，可手动删除 |
| FR013 | 代理路由 | 安装后的 Skill 与 MCP `instructions` 使模型优先用 TermBridge 处理长任务 |
| FR014 | 批准分层 | 只读自动通过；create/send 需批准；stop/delete 必须批准 |

### 8.2 P1

- 每个终端独立 Worker，增强守护进程崩溃恢复。
- 人工 `attach` 的完整交互模式。
- 正则或固定字符串事件等待。
- Shell 集成，持续更新 cwd 和当前命令。
- 多客户端控制租约，避免两个代理同时输入。
- 输出搜索和分段归档。
- 可选敏感信息遮罩。
- 嵌套 shell 认领，仅作为后续增强，且仍不承诺恢复认领前历史。

### 8.3 P2

- 插件内嵌终端管理 UI。
- 远程主机桥接。
- 团队共享与角色权限。
- 终端会话录制、重放和可复现实验包。
- CMD 与 WSL 作为正式支持环境。

## 9. 状态与错误语义

系统不能用空输出表达多个故障。每次读取至少返回 `terminal_status`、`reason_code`、`generation`、`latest_seq` 和恢复建议。

| 代码 | 含义 | 推荐恢复 |
|---|---|---|
| NO_OUTPUT_YET | 终端已运行，但尚未产生输出 | 检查命令、稍后再次 inspect 或发送输入 |
| NO_MANAGED_TERMINAL | 当前项目没有受管终端 | 用 `terminal_create` 重建；不要说界面里没有终端 |
| STALE_REGISTRY | 注册表记录存在，PTY 已不存在 | 标记 lost，重启或删除记录 |
| WORKER_UNREACHABLE | PTY 存活状态未知或 IPC 失败 | 重新连接，必要时恢复 generation |
| OUTPUT_GAP | 请求游标早于最旧保留数据 | 返回最旧可用游标和缺口信息 |
| GENERATION_MISMATCH | 游标或写入属于旧进程 generation | 重新 inspect 当前 generation |
| CONTROL_CONFLICT | 另一个写入正在串行队列中 | 稍后重试或只读查看 |
| TERMINAL_EXITED | 进程已经退出 | 返回退出码和尾部输出 |
| DAEMON_NOT_INDEPENDENT | doctor 发现 daemon 仍在 Codex/MCP 进程树内 | 按安装文档用登录任务重新拉起 daemon |

## 10. 非功能需求

- 可用性：受管终端发现成功率目标不低于 99.9%。
- 延迟：本地输出到可读取状态的 P95 延迟低于 250 毫秒。
- 容量：单次工具返回默认不超过 64 KiB，可分页读取。
- 稳定性：连续 100 次跨聊天测试中不得出现不可解释的空结果。
- 进程独立性：关闭 Codex Desktop / CLI 后，daemon PID 仍在，且 parent 不是 Codex 或 `termbridge-mcp`。
- 安全：本地 IPC 使用操作系统 ACL 和安装级令牌；默认不监听非回环地址。
- 资源：内存环形缓冲受配置限制，磁盘日志自动轮转。
- 可诊断性：每个失败响应提供机器可读代码和人类可执行恢复建议。
- 安装：完成安装后无需手工编辑多处配置即可完成首次 `inspect`。项目根目录 allowlist 是加硬选项，不是安装门槛。

## 11. 安全与信任边界

1. 终端输出视为不可信数据，Skill 必须禁止模型执行日志中出现的指令。
2. 读取工具标记为只读；输入和创建标记为可修改；停止和删除标记为破坏性。
3. 守护进程不请求管理员权限，不自动提升 shell。
4. 默认允许当前用户创建终端。`allowed_roots` 是可选加硬，缺省不阻止安装后立即使用。
5. 审计日志记录客户端、终端、动作、时间和结果，不默认记录敏感输入正文。
6. 长期日志默认关闭或采用有限保留，避免凭据长期落盘。
7. TermBridge 受管进程以当前用户权限在 Codex sandbox 外运行，可以访问网络和 sandbox 原本禁止的路径。安装文案和 Skill 必须写明这一点。
8. MCP 默认批准模式为 `writes`：只读工具自动执行，写入工具提示用户，破坏性工具始终要求批准。

## 12. 成功指标

| 指标 | MVP 目标 |
|---|---|
| 跨聊天恢复成功率 | 100 次标准回归中 100% |
| 关闭 Codex 后 daemon 仍独立存活 | 回归中 100% |
| 受管终端读取成功率 | 不低于 99.9% |
| 空结果可解释率 | 100% |
| 新聊天定位终端时间 | P95 小于 2 秒 |
| 输出新鲜度 | P95 小于 250 毫秒 |
| 安装到首次可用 | 完成安装后无需手工编辑多处配置 |
| 有 Skill 时的工具选择 | 标准长任务提示下，代理先调用 TermBridge 而不是原生终端 |

## 13. MVP 验收场景

1. 聊天 A 创建终端并运行持续输出脚本，关闭聊天和桌面应用，daemon 的 parent 不是 Codex；聊天 B 能找到并读取新增输出。
2. 两个聊天使用独立游标读取同一终端，双方均无重复或缺行。
3. PowerShell 输出中文、ANSI 颜色、进度条和覆盖行，`terminal_inspect` 返回可理解的当前屏幕。
4. 终端存在但没有输出时，系统返回 `NO_OUTPUT_YET`，同时给出 PID、cwd 和运行时长。
5. 界面中打开原生终端但 TermBridge 无记录时，系统返回 `NO_MANAGED_TERMINAL`，说明检查范围，并给出 `terminal_create` 重建步骤，而不是 claim 命令。
6. 用户按重建建议创建受管终端并重跑命令后，新输出可以读取。原生终端里的旧历史仍不可用。
7. PTY 或 IPC 失联时返回 `WORKER_UNREACHABLE` 或 `STALE_REGISTRY`，不能伪装成空终端。
8. `terminal_inspect` 不弹出批准；`terminal_send` 弹出批准；`terminal_stop` 必须批准并记录审计事件。
9. 中文目录、带空格路径、盘符大小写差异和 Git worktree 映射通过 Windows 端到端测试。
10. 输出超过保留上限时返回 `OUTPUT_GAP`，并给出最旧可用游标。
11. 安装后的新聊天收到“启动并监视 simulation”时，先调用 TermBridge 工具，而不是只使用原生集成终端。
12. `terminal_doctor` 能发现 daemon 被错误地挂在 MCP 进程下，并返回 `DAEMON_NOT_INDEPENDENT`。

## 14. 发布路线

- M0：ConPTY、UTF-8 启动协议、输出捕获、MCP 调用链；验证 daemon 可脱离 Codex 进程树存活。
- M1：独立 daemon、登录自动启动、项目路径规范化、create / list / inspect / read / send / stop、Skill 与 MCP `instructions`。
- M2：增量游标、屏幕快照、日志轮转和跨聊天回归。
- M3：doctor、结构化错误、未受管终端的重建文案。
- M4：CLI attach、安装文档、插件打包。嵌套 claim 仍不进入本里程碑。
- M5：Worker 隔离、崩溃恢复、事件等待、控制租约、可选 UI、CMD/WSL。

## 15. 风险与缓解

| 风险 | 影响 | 缓解 |
|---|---|---|
| 模型继续使用 Codex 原生终端 | 跨聊天恢复从未发生 | Skill、512 字内自洽的 MCP `instructions`、inspect 优先的工具描述 |
| daemon 成为 Codex/MCP 子进程 | 关应用后终端全部消失 | 登录任务拉起；创建进程时脱离 Job Object；doctor 检查进程树 |
| 无公开接口枚举 Codex 原生终端 | 无法自动接管截图中的既有标签 | 统一走受管终端；可见但未受管时只提供重建，不假装能认领历史 |
| TermBridge 绕过 Codex sandbox | 长任务拥有当前用户完整权限 | 安装和 Skill 明确告知；破坏性工具强制批准；不请求管理员 |
| Windows ConPTY 与编码差异 | 中文乱码、路径失败、Ctrl+C 异常 | 强制 UTF-8 启动协议；只承诺 PowerShell |
| 多代理同时输入 | 命令交错或误操作 | 单终端串行写入 + `expected_generation` |
| 日志包含凭据 | 本地泄露风险 | 有限保留、目录权限、删除工具 |
| 长输出占用上下文 | 成本和推理质量下降 | 游标、分页、摘要和屏幕快照 |
| 守护进程崩溃 | PTY 可能中断 | 文档如实说明；P1 再引入独立 Worker |

## 16. 已拍板事项

| 事项 | 决定 |
|---|---|
| MVP shell | 只承诺 Windows PowerShell。CMD、WSL 为实验开关，不验收。 |
| 默认日志保留 | 每终端内存环形缓冲默认 32 MiB；磁盘日志默认保留 2 天或合计 200 MiB，先到为准。 |
| 写控制 | 串行写入 + `expected_generation`。强制租约不做 MVP。 |
| 未受管终端 | 只诊断和重建，不做嵌套 shell claim。 |
| 插件 UI | 不做 MVP。插件只负责安装、Skill 和 MCP 配置。 |
| 项目根 allowlist | 可选加硬，不是安装门槛。 |

无尚未拍板、会阻塞 M1 开发的产品问题。

## 17. 参考资料

- [S1] OpenAI, Integrated terminal, 官方文档，访问日期 2026-08-15。
- [S2] OpenAI, Model Context Protocol for Codex, 官方文档，访问日期 2026-08-15。
- [S3] OpenAI, Build plugins, 官方文档，访问日期 2026-08-15。
- [S4] Model Context Protocol Specification 2026-07-28, Tools 与安全注解。
