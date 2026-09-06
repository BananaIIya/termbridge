# macOS 故障排查

先执行 `termbridge doctor --project .`；若尚未安装命令入口，使用 `node dist/apps/cli/main.js doctor --project .`。

| 症状 | 检查 / 处理 |
|---|---|
| `termbridge: command not found` | 把 `~/Library/Application Support/TermBridge/bin` 加入 PATH，或使用仓库 dist CLI。 |
| PTY `posix_spawnp failed` / helper 权限错误 | 执行 `node scripts/prepare-pty.mjs`；检查 Node 架构与 node-pty 的 darwin-arm64/darwin-x64 预编译包是否一致。 |
| 无 node-pty 原生模块 | 重跑 `npm ci`；需要编译时安装 Xcode Command Line Tools。 |
| shell 未找到 | `TERMBRIDGE_SHELL` 必须是存在且可执行的 zsh/bash 绝对路径；默认 `/bin/zsh`。 |
| `NO_MANAGED_TERMINAL` | 当前项目没有受管会话。Mac 不捕获 Codex 原生标签；用 create，或把 claim-prepare 返回命令粘贴到空闲提示符。 |
| `GENERATION_MISMATCH` | 重新 inspect，使用新的 generation / cursor。 |
| 项目中找不到已有会话 | 确认 `--project`、用户账号和 `TERMBRIDGE_HOME` 一致；worktree 按不同路径列出。 |
| `WORKER_UNREACHABLE` | 看状态目录 `state/workers/ID.log`；确认 shell 和 node-pty 可启动。daemon 重启后会尝试接回仍存活的 Worker。 |
| 登录服务不运行 | 用下方 launchctl 命令检查；Node/仓库移动后重新 build/install。SSH 无图形登录域时使用直接 daemon start。 |
| 原生标签为空 | Mac 上属于明确的平台限制，doctor 的 `native_screen_capture` 为 false。 |
| socket 路径过长 | 默认使用短路径 `/tmp/termbridge-UID`；如设置 `XDG_RUNTIME_DIR`，确保完整 socket 路径短于 104 字节。 |
| 后台任务在睡眠时暂停 | 正常系统行为。macOS 上用 `terminal_create` 的 `keep_awake`（CLI `--keep-awake`）可以挡住*空闲*睡眠；合盖睡眠和系统重启后的进程恢复仍然不在承诺范围内。 |

```sh
launchctl print "gui/$(id -u)/io.termbridge.daemon"
termbridge daemon start
```

默认日志在 `~/Library/Application Support/TermBridge/daemon.log`、`launch-agent.log` 和 `state/workers/*.log`。不要将 auth.token 或未经检查的终端日志公开。

`daemon stop` 主动停止 daemon，保留会话；随后 `daemon start` 恢复连接。安装了 LaunchAgent 时，start 请求 launchd 启动。修改 `TERMBRIDGE_SHELL` 等安装环境后要重新 install，仅修改当前终端变量不会改变已经注册的服务环境。

历史 Windows 说明见 [WINDOWS.md](WINDOWS.md)。

## 输入、日志和游标

- `INPUT_UNCONFIRMED` 表示输入可能已经交给 PTY，只是未收到确认。先 inspect/read 检查结果，再决定是否重试；TermBridge 不会自动重发。
- 写租约随 IPC 连接结束释放。MCP/attach 的长连接可持续持有租约；单独运行 CLI `lease` 的租约会在该命令退出时结束。
- CLI 操作失败返回非零退出码。inspect 的 `TERMINAL_EXITED` / `NO_OUTPUT_YET` 若包含终端信息，仍视为成功读取状态。
- 托管日志读取可能返回带事件内字节偏移的新游标；将 `next_cursor` 原样传回，不要拆分或自行修改。旧四段游标仍可用。`READ_LIMIT_TOO_SMALL` 会给出容纳下一个完整 UTF-8 字符所需的 `required_bytes`。
- 活跃 Worker 在串行写盘路径中清理封闭分段；每个 Worker 的日志预算为总预算除以 `terminal.max_total`，为其它活跃终端预留空间。当前分段大小限制为该配额的四分之一（最多 4 MiB）。磁盘统计可能短暂超过预算一个写入记录；非活跃日志每 10 秒参与总量清理，空闲 Worker 每分钟执行过期清理。
- 日志预算覆盖托管输出分段；屏幕快照、SQLite 和 daemon/Worker 诊断文件不计入该预算。过期数据读取会报告 OUTPUT_GAP。
- 存储变慢时 Worker 暂停 PTY 读取，恢复后继续；失败按 250–5000 ms 退避。inspect/read 不会无限等待刷盘。若进程退出时存储仍不可用，Worker 诊断日志会明确记录未持久化的字节数。
- search 重建跨事件文本行；超长无换行输出使用 64 KiB 窗口并保留边界重叠。复杂正则超过执行预算会失败，不会继续占用 daemon/Worker 主线程。

更新代码不会替换已经运行的 Worker。新代码构建后，重启 daemon 可更新管理逻辑；要应用 Worker 写盘和背压修复，需要在合适时机停止并重新创建对应的托管终端。
