[English](../TROUBLESHOOTING.md)

# macOS 故障排查

先执行 `termbridge doctor --project .`；若尚未安装命令入口，使用 `node dist/apps/cli/main.js doctor --project .`。

| 症状 | 检查 / 处理 |
|---|---|
| `termbridge: command not found` | 把 `~/Library/Application Support/TermBridge/bin` 加入 PATH，或使用仓库 dist CLI。 |
| `no termbridged binary under ...` / `worker binary missing` | 没有构建或安装 Rust 二进制。`npm run build`（需要 cargo）后重新 `install`；doctor 的 `worker_binary` 一项会指出 `libexec/termbridge-worker` 是否存在且可执行。 |
| `UNSUPPORTED_SHELL` / shell 未找到 | `TERMBRIDGE_SHELL` 必须是存在且可执行的 zsh/bash 绝对路径；默认 `/bin/zsh`。该 shell 还必须在 `config.json` 的 `security.allowed_shells` 中。 |
| `NO_MANAGED_TERMINAL` | 当前项目没有受管会话。Mac 不捕获 Codex 原生标签；用 create，或把 claim-prepare 返回命令粘贴到空闲提示符。 |
| `GENERATION_MISMATCH` | 重新 inspect，使用新的 generation / cursor。 |
| 项目中找不到已有会话 | 确认 `--project`、用户账号和 `TERMBRIDGE_HOME` 一致；worktree 按不同路径列出。 |
| `WORKER_UNREACHABLE` | 看状态目录 `state/workers/ID.log`；确认 shell 可启动、`termbridge-worker` 与 daemon 在同一目录。daemon 重启后会尝试接回仍存活的 Worker。 |
| Worker 被 SIGTERM 后变成 EXITED 而不是 LOST | 这是当前行为：SIGTERM 会刷盘、写 `exit.json`、按 shutdown 退出。要模拟崩溃请用 SIGKILL；`termbridge stop --force` 才是产品内的强制停止。 |
| `TERMINAL_LIMIT` | 已达到 `terminal.max_total`（默认 24）。先 `stop --force` / `delete` 再 create。`daemon stop` 不杀 worker，重启仍占名额。 |
| `RESOURCE_EXHAUSTED` | 接收方没有在读，请求在发出前就被拒绝：shell 不读输入（PTY 输入队列 1 MiB）、worker 不读 daemon 的请求（1 MiB 或 1024 条）、daemon 不读客户端（1 MiB），或单条 IPC 连接超过 32 个 in-flight；OS 返回 EMFILE/ENOSPC/ENOMEM 时也是这个码。不会替你排队或重试：先 inspect，等程序读输入后再发。`attach` 会打印 `[input not sent: ...]` 并保持连接。另请检查 `ulimit -n`、磁盘和 `daemon.log`。 |
| 受管终端里 `claude`、`codex` 等命令 `command not found` | 受管 shell 以较短的 `PATH` 启动（系统目录加 Homebrew），不继承启动 daemon 的那个 shell 的环境。装在 `~/.local/bin`、`~/.npm-global/bin` 或版本管理器里的工具，需要你的 `~/.zprofile` / `~/.zshrc`（bash 为 `~/.bash_profile`）把它们加进 PATH，和新开一个终端窗口时一样。 |
| `DAEMON_INTERNAL_ERROR`，或消息与参数无关的 `INVALID_ARGUMENT` | daemon 处理请求时内部出错，不是参数问题，不要改参数重试。`daemon.log` 中有 `ipc METHOD failed (rpc CODE): ...`，`termbridge diagnostics log --kind ipc_request` 中该请求的 code 为 `DAEMON_INTERNAL_ERROR`。 |
| `AUTH_FAILED`（"Sandboxed processes can't drive TermBridge"） | 命令运行在沙箱里（Codex 的命令沙箱、Claude Code 的 Bash 沙箱）。daemon 和 worker 拒绝沙箱进程，即使 token 正确。改用 MCP 工具，或在普通终端里运行 CLI。其他 `AUTH_FAILED` 通常是两个 `TERMBRIDGE_HOME` 的 token 不一致。 |
| "The daemon can't run inside a sandbox" | CLI 在沙箱里尝试启动 daemon；daemon 发现自己在沙箱中会以状态 77 退出。在普通终端运行一次 `termbridge daemon start`，或交给 LaunchAgent / MCP server 启动。 |
| `WAIT_TIMEOUT` | 等待期内没有匹配，对慢程序是正常情况；从返回的 `next_cursor` 继续等。`OUTPUT_GAP` 或 wait 的 `gap: true` 表示那段输出已被清理，从 `oldest_available_cursor` 继续。 |
| 安装或升级后最初几次请求约 2 秒，或弹出隐私授权 | daemon 是 ad-hoc 签名，每次构建在 macOS 看来都是新程序；它第一次访问 `~/Desktop`、`~/Documents`、`~/Downloads` 下的项目时可能等待授权弹窗，每个构建授权一次即可。 |
| 状态目录被删除或移走后 daemon 自行退出 | 预期行为：状态目录不在了，daemon 会关闭，而不是写进已删除的文件或重建目录；worker 也会因此结束各自的 shell。重新运行 `install` 来重建状态目录。git 超时可用 `termbridge diagnostics log --kind git_timeout` 查看（记录的是目录哈希，目录本身写在 `daemon.log`）。 |
| `CONFIG_INVALID` | `config.json` 存在但无法使用（JSON 无效、类型错误或取值越界）。修复前 daemon 拒绝创建终端、claim 和启动任务组，并跳过日志清理；读取、停止和删除仍可用。错误消息和 `termbridge doctor` 会给出文件与错误。未知字段只产生警告。 |
| `DAEMON_INTERNAL_ERROR` | daemon 处理请求时内部出错，不是参数问题，改参数没用；查看 `daemon.log` 和 `termbridge diagnostics log --kind ipc_request`。 |
| 错误消息 `Method not found: ...` 或 `FEATURE_UNAVAILABLE` | 通常是 CLI/MCP 与 daemon 版本不一致；重新 `install` 并重启 daemon。 |
| 需要备份/恢复 | 见下方[备份与恢复](#备份与恢复)。 |
| `Daemon instance is busy` | 另一个 daemon 仍持有实例锁，可能暂时无响应。等待其恢复后重试；不要删除 `run/daemon-lock.sqlite` 或 socket 强行启动第二个实例。 |
| `install` 最后提示 "warning: The LaunchAgent is installed but launchd would not load it" | 安装已完成、daemon 在运行，但 launchd 不肯加载 LaunchAgent，所以登录时不会自动启动。运行警告里给出的 `launchctl enable ... && launchctl bootstrap ...` 命令即可。 |
| 登录服务不运行 | 用下方 launchctl 命令检查；LaunchAgent 执行 `libexec/termbridged`，工作目录是状态目录（仓库放在 `~/Desktop`、`~/Documents` 等 TCC 保护目录下时，这一点避免了 launchd 起的 daemon 在 getcwd 上卡住）。SSH 无图形登录域时使用直接 daemon start。 |
| launchd 启动的 daemon 一直不响应 | 多半是 TCC：daemon 在打开 socket 之前先读一次工作目录，被拦时卡在启动阶段（daemon 起不来），而不是卡在首个请求。确认 plist 的 `WorkingDirectory` 是状态目录（重新 `install` 会改写）。 |
| 原生标签为空 | Mac 上属于明确的平台限制，doctor 的 `native_screen_capture` 为 false。 |
| socket 路径过长 | 默认是 `/tmp/termbridge-UID/termbridge-v1-HASH.sock`；如设置 `XDG_RUNTIME_DIR`，确保完整 socket 路径短于 104 字节。 |
| 后台任务在睡眠时暂停 | 正常系统行为。macOS 上用 `terminal_create` 的 `keep_awake`（CLI `--keep-awake`）可以挡住*空闲*睡眠；合盖睡眠和系统重启后的进程恢复仍然不在承诺范围内。 |

其余错误码（`AUTH_SCOPE_DENIED`、`NOT_FOUND`、`INVALID_CURSOR`、`NAME_IN_USE`、`CLAIM_*`、`CONTROL_CONFLICT`、`RUN_BUSY`、`INPUT_UNCONFIRMED` 等）见[英文版](../TROUBLESHOOTING.md)的表格。

```sh
launchctl print "gui/$(id -u)/io.termbridge.daemon"
termbridge daemon start
```

默认日志在 `~/Library/Application Support/TermBridge/daemon.log`（2 MiB 时轮转为 `daemon.log.1`）、`launch-agent.log`（每次 daemon 启动时清空）和 `state/workers/*.log`。不要将 auth.token 或未经检查的终端日志公开。

`daemon stop`、daemon 崩溃或被强杀都不会结束终端：Worker 默认在没有 daemon 连接的情况下继续运行 24 小时，这段时间内 `daemon start` 会 re-adopt 同一 Worker，shell 和其中的任务不中断。由 launchd 启动的 daemon 在 60 秒内启动 6 次时会判定为崩溃循环并以 0 退出，launchd 不再拉起它；此时终端仍在运行，排查 `daemon.log` 后手动 `daemon start` 即可接回。超过该无连接阈值（可用 `TERMBRIDGE_WORKER_ORPHAN_MS` 调整，小于 250ms 的值被忽略，最大 24 小时）后 Worker 会自行结束 PTY，以免无人管理的进程一直占内存；随后 start 会把该终端记为 EXITED/LOST，需要重新 create。`uninstall` 会先让 daemon 结束所有 Worker；若用 `--force` 跳过了这一步，残留 Worker 最多存活到该阈值，可用 `pkill -f termbridge-worker` 手动结束（会结束本账号下所有 TermBridge 实例的 Worker）。`daemon start` 只在 `daemon.pid` 记录的 daemon 仍存活时请求 launchd 重启 LaunchAgent；否则（包括正常 stop 之后）直接启动 daemon。修改 `TERMBRIDGE_SHELL` 等安装环境后要重新 install，仅修改当前终端变量不会改变已经注册的服务环境。

## 输入、日志和游标

- `INPUT_UNCONFIRMED` 表示输入可能已经交给 PTY，只是未收到确认。先 inspect/read 检查结果，再决定是否重试；TermBridge 不会自动重发。
- 可写 attach 默认共享终端：agent 仍可输入，你自己的按键和调整尺寸始终能生效，即使有 agent 持有写租约。`attach --exclusive` 会获取 15 秒写租约并每 5 秒续租，期间其他客户端收到 `CONTROL_CONFLICT`；若已有他人持有租约，会提示持有人与到期时间。可用 `attach --read-only` 观察，它不会调整尺寸或发送按键，`Ctrl+]` / `Ctrl+C` 均可分离；可写 attach 中 `Ctrl+]` 分离，`Ctrl+C` 发给 shell。运行中失去控制权会明确报错并结束 attach，不会稍后重放被拒绝的输入。
- 写租约随 detach 或 IPC 连接结束释放；单独运行 CLI `lease` 的租约会在该命令退出时结束。
- CLI 操作失败返回非零退出码。inspect 的 `TERMINAL_EXITED` / `NO_OUTPUT_YET` / `WORKER_UNREACHABLE` 若包含终端信息，仍视为成功读取状态。
- 托管日志读取可能返回带事件内字节偏移的新游标；将 `next_cursor` 原样传回，不要拆分或自行修改。旧四段游标仍可用。`READ_LIMIT_TOO_SMALL` 会给出容纳下一个完整 UTF-8 字符所需的 `required_bytes`。
- 活跃 Worker 在串行写盘路径中清理封闭分段；每个 Worker 的日志预算为总预算除以 `terminal.max_total`，为其它活跃终端预留空间。当前分段大小限制为该配额的四分之一（最多 4 MiB）。磁盘统计可能短暂超过预算一个写入记录；daemon 在启动时及之后每分钟清理非活跃终端的日志，空闲 Worker 每分钟执行过期清理。
- 日志预算覆盖托管输出分段；屏幕快照、SQLite 和 daemon/Worker 诊断文件不计入该预算。过期数据读取会报告 OUTPUT_GAP。
- 存储变慢或写入失败时，待写数据达到 64 KiB 会暂停 PTY 读取；写入恢复并降到低水位后继续，失败按 250–5000 ms 退避。待写队列硬上限为 8 MiB；若生产者无法暂停，超出部分计入 `output_dropped_bytes`，`output_complete` 为 false。inspect/read 不会无限等待刷盘。
- 索引写入失败会报告 `persistence_state: degraded`，即使没有新输出也会重试。日志读取会核对实际分段并修复陈旧索引；文件已缺失时报告 `OUTPUT_GAP`。
- `exit_code: null` 表示未知退出码或信号终止，不能视为成功。inspect、wait 和终端摘要同时提供 `exit_signal`、`termination_reason`、`output_complete`、`unpersisted_bytes`。正常 shell 退出、强制停止和 Worker 意外消失可分别识别；日志完整性未知时为 null。即使 shell 退出码是 0，也可能有未保存的输出。
- Worker 会在本代日志目录保存 `exit.json`，供 daemon 断线后恢复最终结果。若存储和 daemon 同时不可用，结果可能无法保存；恢复会标记 LOST，不能推断任务成功。
- search 重建跨事件文本行；超长无换行输出使用 64 KiB 窗口并保留边界重叠。复杂正则超过执行预算会失败，不会继续占用 daemon/Worker 主线程。

## 持续诊断记录

间歇性故障靠一次复现抓不到，`~/Library/Application Support/TermBridge/diagnostics.jsonl` 因此长期累积事件，每行一条 JSON。单个文件 4 MiB 时轮转，保留三代（`diagnostics.jsonl.1` 最新到 `.3` 最旧），合计不超过 16 MiB。记录只含状态：pid、进程组、计数、标志和固定词表的错误分类，不含命令文本、程序输出或错误原文——原文仍在 daemon/Worker 日志里。

- `termbridge diagnostics log --summary` 看累计计数，`--kind KIND --limit N` 看具体记录。读取只读磁盘文件，不会启动 daemon。
- `termbridge diagnostics verbose on` 打开详细模式（`off` 关闭，不带参数查看状态）：daemon 每个 IPC 请求、每次 MCP 工具调用都记一条 `ipc_request` / `mcp_call`，只有方法名、结果码和耗时（`ms`），没有参数和文本。开关是状态目录下的 `diagnostics-verbose` 文件，daemon 和 MCP server 2 秒内生效，不用重启；`TERMBRIDGE_DIAGNOSTICS=verbose` 也能打开。排查问题或试用新版本时打开，平时关掉。
- 不开详细模式也会记录：非例行的失败请求和超过 2 秒的请求（wait、attach 等本来就会等待的方法不算慢请求；`ipc_request`，同一方法和结果码 10 秒内只记一条；`NO_OUTPUT_YET`、`WAIT_TIMEOUT`、`NO_MANAGED_TERMINAL` 算例行）、被拒的连接或请求（`ipc_rejected`：parse、invalid_request、auth、in_flight）、MCP 调用失败（`mcp_call`）、客户端超时或断连（`ipc_client`）、状态页访问（`ui_access`）、Worker 启动成功与失败（`worker_spawn`：`started` 带耗时，`spawn_failed` / `failed` 带错误分类）、daemon 停止原因（`daemon_stop`）。daemon 内部错误的原文写进 `daemon.log`，不进 `diagnostics.jsonl`。
- `soft_stop`：一次软停的结果。`interrupted` 作业被中断且 shell 已收回 tty；`no_foreground_group` 作业已死、Darwin `tpgid=100000`（无前台组），不是作业仍占着；`job_survived` 作业仍占前台（要找的故障）；`shell_idle` 当时无作业；`shell_gone` 观察窗口内 shell 退出。`deferred` 表示是否走了前台交接的延迟中断，`signalled` 表示是否真的有 SIGINT 送达某个作业组，`run` 给出被跟踪命令在软停前后的状态。
- `worker_exit`：Worker 结束时的退出码、信号、终止原因，以及是否向 daemon 通报（未通报即 daemon 记 LOST）。
- `worker_lost`：daemon 收殓一个消失的 Worker。`exited_late` 表示找到了尚未读取的 `exit.json`，`lost` 表示没有。
- `reconnect`：`readopted` 重连成功；`refused` 附带被哪一项前置检查拒绝；`failed` 附带握手错误分类。
- `output_dropped`、`worker_spawn`、`worker_error`、`daemon_error`、`daemon_start`：分别是丢字节、Worker 启动失败、未捕获异常和 daemon 启动分界。
- 高频故障按键节流，同一故障不会刷满文件。`TERMBRIDGE_DIAGNOSTICS=off` 关闭记录，`TERMBRIDGE_DIAGNOSTICS_FILE` 指定另一个文件（该文件不轮转）。

更新代码不会替换已经运行的 Worker。新代码构建后，重启 daemon 可更新管理逻辑；要应用 Worker 写盘和背压修复，需要在合适时机停止并重新创建对应的托管终端。

## 备份与恢复

没有 `backup` 子命令。备份时先 `termbridge daemon stop`，再复制整棵 `TERMBRIDGE_HOME`（默认 `~/Library/Application Support/TermBridge`），例如用 `ditto`。复制期间不要运行 CLI 命令或使用 TermBridge 的 Codex 聊天，它们会重新启动 daemon；运行中的终端在 daemon 停止时仍会写日志，要得到完全一致的副本，先停止这些终端。

不可再生的是 `state/terminals.db`（连同 `-wal`、`-shm`）、`state/logs/`、`state/commands/`、`state/screens/`、`config.json`、`state/trusted-tasks.json`，以及卸载还原 Codex/Grok 配置所需的 `install-manifest.json` 和 `install-backups/`。`bin/`、`libexec/`（重新 `install` 即可）、`state/workers/`、`run/`、`daemon.pid`、各类日志、`auth.token`（缺失时自动重建）和 `app/`（可重新下载）都可再生。副本包含 `auth.token` 和终端输出，请妥善保管。

恢复时停 daemon，把副本放回原位，缺少 `bin/` 或 `libexec/` 时重新 `install`。shell 和其中的进程无法恢复：Worker 已不在的终端在 daemon 启动后显示为 EXITED 或 LOST，已记录的输出仍可读取。
