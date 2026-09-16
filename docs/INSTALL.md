# macOS 安装

1. 安装 Node.js 22.13+（建议 24 LTS）和 Rust（`rustc` / `cargo`，stable），确认 `node --version`、`npm --version`、`cargo --version` 可执行。zsh 已由 macOS 提供。若 node-pty 需要源码编译，先用 `xcode-select --install` 安装 Command Line Tools。`npm run build` 会同时编译 TypeScript 和 Rust daemon/worker，并把二进制复制到 `dist/native/`。
2. 在稳定的仓库目录执行：

```sh
npm ci
npm run build
node dist/apps/cli/main.js install
```

默认安装的是 Rust daemon（`termbridged`）和 Rust worker。`termbridge doctor --project .` 的 `daemon_impl` / `worker_impl` 应为 `rust`。观察期内若要回退 TypeScript daemon：

```sh
TERMBRIDGE_DAEMON_IMPL=typescript node dist/apps/cli/main.js install
```

`npm ci` 后的项目 postinstall 会修复 node-pty 1.1.0 在 Mac 预编译包中 `spawn-helper` 缺少执行权限的问题。使用 `--ignore-scripts` 的环境需要另外执行 `node scripts/prepare-pty.mjs`；如果 esbuild 等依赖安装脚本被包管理器禁用，还需按本机 npm 的提示启用所需脚本。

3. 安装会生成可执行的 shell 启动脚本、Codex/Grok MCP 配置和 skill，并用 `launchctl bootstrap gui/UID` 注册用户 LaunchAgent。该服务登录时启动，异常退出后重启；主动 `daemon stop` 正常退出后保持停止。受管 Worker 独立运行。macOS 服务模型参见 [Apple 官方说明](https://developer.apple.com/library/archive/documentation/MacOSX/Conceptual/BPSystemStartup/Chapters/CreatingLaunchdJobs.html)。
4. 将下面一行加入 `~/.zshrc`，然后新开一个终端：

```sh
export PATH="$HOME/Library/Application Support/TermBridge/bin:$PATH"
```

5. 新开 Codex 聊天加载配置，用 `termbridge doctor --project .` 检查。

默认状态目录是 `~/Library/Application Support/TermBridge`。安装会把 `state/workers/`（运行中的 worker 元数据）排除出 Time Machine，并把 `state/logs/` 标成 Spotlight 不索引。**registry sqlite、tblog、checkpoint、run 记录会进 Time Machine**——它们在重启后仍在磁盘上，是灾难恢复所需的数据。卸载时还原这些排除。两步都不需要管理员权限，Time Machine 未配置时会跳过。默认 zsh，想使用 bash，在 install 前设置 `export TERMBRIDGE_SHELL=/bin/bash`。登录服务直接执行状态目录里的 `libexec/termbridged`（安装时从 `dist/native/` 复制），不再依赖仓库路径。回退 TypeScript 时 LaunchAgent 仍走 Node + `dist/apps/daemon`；那种情况下移动仓库/更换 Node 后需要重新构建安装。

不安装用户配置也可以运行：`node dist/apps/cli/main.js daemon start`，之后使用 `node dist/apps/cli/main.js create/inspect/...`。`TERMBRIDGE_HOME=/tmp/my-termbridge` 可隔离开发实例；变量应在每次 CLI 调用前一致设置，或在当前 shell 中 export。

安装需要在已登录的 macOS 图形会话中进行；SSH 等没有 `gui/UID` 域的环境可使用仓库直接运行方式。Mac 不支持原生 Codex 标签屏幕捕获；请使用受管终端或 `claim-prepare`。

交接清单（配置项、回退、备份、限制）见 [HANDOFF.md](HANDOFF.md)。Windows 安装和原有行为见 [WINDOWS.md](WINDOWS.md)。

## 性能设置

状态目录的 `config.json` 可配置以下预算；修改后对新建 Worker 生效：

```json
{
  "retention": { "max_memory_mb_per_terminal": 4 },
  "terminal": { "scrollback_lines": 1000, "checkpoint_interval_ms": 2000 }
}
```

这是配置片段，请合并到现有配置。内存日志缓存默认 4 MiB，旧日志仍可从磁盘分页读取；屏幕解析器默认保留 1000 行，inspect 最多返回其中 500 行历史。屏幕检查点最短写入间隔默认 2 秒，退出时仍刷新。已有明确设置的内存预算会保留。

高输出期间 inspect 返回最近完成的屏幕快照，`screen_seq` 表示其日志水位，`screen_stale` 表示是否落后于已持久化输出。`next_cursor` 从 inspect 的日志尾部继续；attach 使用屏幕水位补齐差额，避免跳过输出。
