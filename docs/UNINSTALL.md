# 卸载

```sh
termbridge uninstall
# 或从仓库运行
node dist/apps/cli/main.js uninstall
```

卸载会先恢复已经停止的 daemon、重新接管遗留 Worker，确认 Worker、PTY 和 daemon 都已退出后，再移除 `~/Library/LaunchAgents/io.termbridge.daemon.plist`、状态目录里的 bin 脚本，以及 Codex/Grok 自身的 TermBridge MCP 配置段和 skill。其它 MCP 配置保留。同时去掉 `state/workers/` 的 Time Machine 排除和日志树上的 Spotlight 不索引标记（安装时加的），并把旧版整棵 `state/` 排除一并清掉。

若无法确认进程清理完成，卸载会报错并保留配置和状态，不会执行 purge。

默认保留状态与日志。需要删除它们时使用 `uninstall --purge`。若设置过 `TERMBRIDGE_HOME`，卸载时使用相同的目录。可以手工从 `~/.zshrc` 移除为 TermBridge 添加的 PATH 行。

Windows 使用相同的 CLI，卸载对应的 Scheduled Task。见 [WINDOWS.md](WINDOWS.md)。
