[English](../UNINSTALL.md)

# 卸载

```sh
termbridge uninstall
# 或从仓库运行
node dist/apps/cli/main.js uninstall
```

卸载会先恢复已经停止的 daemon、重新接管遗留 Worker，确认 Worker、PTY 和 daemon 都已退出（最多等待 30 秒）后，再移除 `~/Library/LaunchAgents/io.termbridge.daemon.plist`（非默认 `TERMBRIDGE_HOME` 的 plist 在该状态目录内）、状态目录里的 bin 脚本和 libexec 二进制，以及 Codex/Grok 自身的 TermBridge MCP 配置段和 skill。其它 MCP 配置保留。安装后被你修改过的文件原样保留，并列在输出的 `retainedModifiedFiles` 中。同时去掉 `state/workers/` 的 Time Machine 排除和日志树上的 Spotlight 不索引标记（安装时加的），以及 `state/` 上可能存在的排除。

若无法确认进程清理完成，卸载会报错并保留配置和状态，不会执行 purge；`uninstall --force` 会继续执行。

默认保留状态与日志。需要删除它们时使用 `uninstall --purge`。若你在安装后改过 Codex/Grok `config.toml` 中的 `[mcp_servers.termbridge]` 段，`--purge` 会暂缓、不删除任何东西，并列出文件和改动之处：把该段改回原样，或自己删掉 `[mcp_servers.termbridge]` 及其子表，然后再次运行 `termbridge uninstall --purge`。`--purge` 拒绝删除 `/`、主目录（或包含主目录的目录）、当前目录、符号链接，以及不含 `state/` 和 `run/` 的目录。预编译版本默认解压在状态目录的 `app/` 下，会随 `--purge` 一并删除；若设置过别处的 `TERMBRIDGE_APP_DIR`，需要手动删除。若设置过 `TERMBRIDGE_HOME`，卸载时使用相同的目录。可以手工从 `~/.zshrc` 移除为 TermBridge 添加的 PATH 行。
