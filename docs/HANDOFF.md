# TermBridge 交接

macOS 单机常驻服务：Rust daemon + 每终端一个 Rust worker/PTY + TypeScript CLI + MCP。Windows 当前不支持，历史说明见 [WINDOWS.md](WINDOWS.md)。本文件只覆盖 Mac。

## 启动

仓库直接跑（不写用户 LaunchAgent）：

```sh
npm ci
npm run build
node dist/apps/cli/main.js daemon start
node dist/apps/cli/main.js doctor --project .
```

安装登录自启动、PATH 入口、Codex/Grok MCP：`node dist/apps/cli/main.js install`。细节见 [INSTALL.md](INSTALL.md)。

隔离实例：每次调用都设同一 `TERMBRIDGE_HOME`。非默认 HOME 使用 `io.termbridge.daemon.home-<12hex>` plist，**不会**改写生产 `io.termbridge.daemon`。

需要 Node **>=22.13.0**（`package.json` `engines.node`，只跑 CLI 和 MCP server）和 Rust stable（编译 daemon/worker）。当前建议 Node 24 LTS 或本机已装的 26。Node 侧没有任何原生模块。

## 配置项（`TERMBRIDGE_HOME/config.json`）

未写文件时用内置默认。热更新：`max_total` / `allowed_shells` / `allowed_roots` / retention 配额在 2s mtime 缓存后生效。worker 不读 `config.json`：启动配置由 daemon 写进 boot 文件，活 worker 的日志配额由 daemon 心跳（3s）以 `config.update` 下发，下一次 prune 生效；没有 daemon 连接的孤儿 worker 不会收到更新。见 [WORKER_PROTOCOL.md](WORKER_PROTOCOL.md)。

| 键 | 默认 | 含义 |
|---|---|---|
| `daemon.autostart` | true | CLI / MCP 在 daemon 不可用时是否自动拉起；关闭后仍可连接已运行的 daemon，重新安装也不会注册登录服务 |
| `daemon.start_mode` | `launch_agent` | `manual` 禁止自动拉起，`detached` 直接启动，`launch_agent` 优先使用当前 HOME 的 macOS 登录服务（隔离 HOME 使用带 hash 的 label） |
| `retention.max_memory_mb_per_terminal` | 4 | 每终端内存日志尾 |
| `retention.max_disk_mb_total` | 200 | 全部 tblog 预算（MiB），上限 1TiB |
| `retention.max_age_days` | 2 | 非当前分段的最长保留天数，最小 1 |
| `security.allowed_roots` | `[]` | 空=不限制项目根；非空则 `project_root` 必须在列表内 |
| `security.allowed_shells` | `zsh`, `bash` | 空列表会拒绝 create |
| `terminal.max_total` | 24 | 同时存活的受管终端数，钳位 1–1024 |
| `terminal.default_cols` / `default_rows` | 120 / 40 | create 默认尺寸，cols 20–400，rows 5–120 |
| `terminal.scrollback_lines` | 1000 | 屏幕模型滚动区 |
| `terminal.checkpoint_interval_ms` | 2000 | 屏幕检查点最短间隔 |

环境变量：`TERMBRIDGE_HOME`、`TERMBRIDGE_SHELL`、`TERMBRIDGE_ZDOTDIR`、`TERMBRIDGE_CODEX_BIN`、`TERMBRIDGE_DAEMON_BIN`（强制指定 daemon 可执行文件）、`TERMBRIDGE_WORKER_BIN`（强制指定 worker，默认取 daemon 同目录的 `termbridge-worker`）。没有 `TERMBRIDGE_KEEP_AWAKE`：防睡眠是 create / MCP 的 `keep_awake` 参数，不是环境变量。安装进 LaunchAgent 的环境以 **install 当时** 为准。daemon 和 worker 只有 Rust 实现；`termbridge doctor` 的 `daemon_impl` / `worker_impl` 恒为 `rust`，`worker_binary` 一项报告 worker 二进制是否可执行。

## 部署 / 更新 / 回退

- **部署：** `npm ci && npm run build && node dist/apps/cli/main.js install`。`build` 会编译 Rust 并把 `termbridged` / `termbridge-worker` 放到 `dist/native/`，install 再复制进 `$TERMBRIDGE_HOME/libexec/`。install 会备份它将改写的用户文件到 `install-backups/`。
- **更新：** 再 build + install。LaunchAgent 执行的是 `libexec/termbridged`；**已经在跑的 worker 不会换代码**，要对着那些终端 `stop --force` 再 create。
- **回退实现：** 没有第二套实现。TypeScript daemon/worker 的最后版本在 git tag `pre-s2`，状态树格式（registry schema 3、tblog、boot/meta 文件）与 Rust 版一致，检出后 `npm ci && npm run build:js && node dist/apps/cli/main.js install` 可以接管同一状态树里正在跑的 worker——但那是灾难恢复手段，不再测试。
- **回退版本：** 检出旧 tree，再 `npm ci && npm run build && install`。不要只换 daemon 而留下新协议的 worker。`uninstall` 可还原 install 改过且用户未再编辑的文件。失败的 install 会从 `install-backups/` 把字节和权限写回。
- **不要** `launchctl unload` 生产 label 来测隔离实例。

## 备份与恢复

不可再生：`state/terminals.db`（及 wal/shm）、`state/logs/**`、`state/commands/**`、`auth.token`、改过的 `config.json`。可再生：socket、`daemon.pid`、`state/workers/*`。checkpoint 对 EXITED inspect 的可见窗有用，tblog 能补历史。

产品没有 `backup`/`restore` 子命令。`history export` 只导出一代文本/HTML。

推荐：停 daemon 后复制整棵 `TERMBRIDGE_HOME` 到另一块盘。Time Machine 现在备份 `state/`（只排除 `state/workers/`）。**已经装过旧版的用户**需要重新 `install` 或执行 `tmutil removeexclusion "$HOME/Library/Application Support/TermBridge/state"`，否则整棵 `state/` 仍可能被排除。

## 已知限制

- 单机、单用户。默认 Rust daemon ~5MB，每终端一个 Rust worker（约数 MB RSS）。
- 每条 IPC 连接最多 **32** 个 in-flight；超额 `RESOURCE_EXHAUSTED`，不排队。多客户端可叠加。
- 超过 `max_total` → `TERMINAL_LIMIT`。`daemon stop` **不杀 worker**，再 start 会 re-adopt，仍占名额。若 **24 小时**内没有 daemon 再连上（`TERMBRIDGE_WORKER_ORPHAN_MS`），Worker 会自己停 PTY 并退出，避免 PPID=1 的孤儿永远留着；daemon 崩溃、被强杀或因崩溃循环被 launchd 放弃时，终端都能等到下一次 `daemon start` 接回。
- 活日志由该 worker 按 `max_disk_mb_total/max_total` 回收；daemon sweep 不删活目录。
- 磁盘/句柄耗尽应报 `RESOURCE_EXHAUSTED` 或 `command_integration.last_error`，已有 tblog 应保留。
- Worker 收到 **SIGTERM** 会先把内存里未落盘的输出刷完再退，写 `exit.json`，registry 记 **EXITED**（`termination_reason=shutdown`），**不是 LOST**。模拟崩溃或强杀请用 **SIGKILL**（handler 跑不到）。依赖「对 worker 发 SIGTERM = 崩溃/LOST」的脚本和运维习惯要改。`killProcessTree` 仍是先 SIGTERM 再 SIGKILL，那是停进程组，不是崩溃语义。
- Mac 不捕获 Codex 原生标签屏幕。`keep_awake` 只挡空闲睡眠，不挡合盖。
- IPC `PROTOCOL_VERSION = 1`；advertised ≠ 1 会 `PROTOCOL_MISMATCH`。daemon ↔ worker 另有 `WORKER_PROTOCOL_VERSION = 2`：升级前就在跑的版本 1 worker 仍可接管；比 daemon 新的 worker 拒绝接管（回退 daemon 时先停掉那些终端）。
- 写租约 15s；冲突 `CONTROL_CONFLICT`。

故障码与日志位置见 [TROUBLESHOOTING.md](TROUBLESHOOTING.md)。安全边界见 [SECURITY.md](SECURITY.md)。
