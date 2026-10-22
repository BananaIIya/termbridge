[English](../INSTALL.md)

# macOS 安装

TermBridge 只支持 macOS。预编译版本（无需 Rust）的一行安装命令见 [English INSTALL](../INSTALL.md#prebuilt-release)。以下是从源码安装。

1. 安装 Node.js 22.13+（建议 24 LTS）和 Rust（`rustc` / `cargo`，stable），确认 `node --version`、`npm --version`、`cargo --version` 可执行。zsh 已由 macOS 提供。`npm run build` 会编译 TypeScript（CLI、MCP server）和 Rust daemon/worker，并把二进制复制到 `dist/native/`。没有 Rust 工具链时 `install` 会直接报错，不会退回其他实现。
2. 在稳定的仓库目录执行：

```sh
npm ci
npm run build
node dist/apps/cli/main.js install
```

daemon（`termbridged`）和 worker（`termbridge-worker`）只有 Rust 实现；`termbridge doctor --project .` 的 `daemon_impl` / `worker_impl` 恒为 `rust`。`TERMBRIDGE_DAEMON_BIN=/path/to/termbridged` 可以让 install 和测试使用另一份二进制。

3. 安装会生成可执行的 shell 启动脚本、Codex MCP 配置和 skill（Grok 见下文），并用 `launchctl enable` + `launchctl bootstrap gui/UID` 注册用户 LaunchAgent（曾被 `launchctl disable` 的 label 会重新启用）。launchd 仍拒绝加载时，install 不回滚：保留 plist、以普通后台进程启动 daemon，并在输出的 `warning` 里给出加载命令。该服务登录时启动，异常退出后重启；主动 `daemon stop` 正常退出后 launchd 不再拉起它，但下一次 CLI 命令或 MCP 工具调用会按需启动 daemon。受管 Worker 独立运行。macOS 服务模型参见 [Apple 官方说明](https://developer.apple.com/library/archive/documentation/MacOSX/Conceptual/BPSystemStartup/Chapters/CreatingLaunchdJobs.html)。

Grok 的 CLI 只在 `~/.grok` 已存在或执行 `termbridge install --grok` 时才会写入配置（`~/.grok/config.toml` 和 `~/.grok/skills/termbridge/SKILL.md`），`uninstall` 会移除安装时添加的内容。

4. 将下面一行加入 `~/.zshrc`，然后新开一个终端：

```sh
export PATH="$HOME/Library/Application Support/TermBridge/bin:$PATH"
```

5. 新开 Codex 聊天加载配置，用 `termbridge doctor --project .` 检查。

默认状态目录是 `~/Library/Application Support/TermBridge`。安装会把 `state/workers/`（运行中的 worker 元数据）排除出 Time Machine，并把 `state/logs/` 标成 Spotlight 不索引。**registry sqlite、tblog、checkpoint、run 记录会进 Time Machine**——它们在重启后仍在磁盘上，是灾难恢复所需的数据。卸载时还原这些排除。两步都不需要管理员权限，Time Machine 没有备份目的地（`tmutil destinationinfo` 显示无）时跳过该步，之后设置了 Time Machine 再重新 `install` 即可。默认 zsh，想使用 bash，在 install 前设置 `export TERMBRIDGE_SHELL=/bin/bash`。登录服务直接执行状态目录里的 `libexec/termbridged`（安装时连同 `termbridge-worker` 一起从 `dist/native/` 复制），工作目录也是状态目录，不依赖仓库路径；`termbridge` / `termbridge-mcp` 启动脚本仍指向仓库的 `dist/apps/`，移动仓库后需要在新位置重新 `install`（`node <新位置>/dist/apps/cli/main.js install`），在此之前启动脚本只打印一行提示。`config.toml` 有 TOML 语法错误时，install 报 `Cannot update <文件>: <错误>` 并不做修改。启动脚本每次运行时查找 Node：先 `$TERMBRIDGE_NODE`，再 Homebrew 的 node，最后 PATH 上的 `node`。

不安装用户配置也可以运行：`node dist/apps/cli/main.js daemon start`，之后使用 `node dist/apps/cli/main.js create/inspect/...`。`TERMBRIDGE_HOME=/tmp/my-termbridge` 可隔离开发实例；变量应在每次 CLI 调用前一致设置，或在当前 shell 中 export。

安装需要在已登录的 macOS 图形会话中进行；SSH 等没有 `gui/UID` 域的环境可使用仓库直接运行方式，或在 install 前把 `config.json` 的 `daemon.start_mode` 设为 `"detached"`，让 install 跳过 LaunchAgent。Mac 不支持原生 Codex 标签屏幕捕获；请使用受管终端或 `claim-prepare`。

全部配置项和环境变量见 [CONFIGURATION.md](../CONFIGURATION.md)。备份：没有 `backup` 子命令；停 daemon 后复制整棵 `TERMBRIDGE_HOME`，详见 [故障排查](TROUBLESHOOTING.md#备份与恢复)。

## 性能设置

状态目录的 `config.json` 可配置以下预算；修改后对新建 Worker 生效：

```json
{
  "retention": { "max_memory_mb_per_terminal": 4 },
  "terminal": { "scrollback_lines": 1000, "checkpoint_interval_ms": 2000 }
}
```

这是配置片段，请合并到现有配置。内存日志缓存默认 4 MiB，旧日志仍可从磁盘分页读取；屏幕解析器默认保留 1000 行（Worker 实际保留 500 到 2000 行），inspect 最多返回可见屏幕上方 50 行历史。屏幕检查点最短写入间隔默认 2 秒，退出时仍刷新。install 会保留 `config.json` 中已有的设置。

高输出期间 inspect 返回最近完成的屏幕快照，`screen_seq` 表示其日志水位，`screen_stale` 表示是否落后于已持久化输出。`next_cursor` 从 inspect 的日志尾部继续；attach 使用屏幕水位补齐差额，避免跳过输出。
