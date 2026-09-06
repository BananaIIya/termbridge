# macOS 重构与验证记录

验证环境：macOS 26.6 / Apple Silicon arm64，Node.js 26.8.1。Intel 分支按 node-pty 的平台预编译包选择实现，本次没有 Intel 实机验证；Windows 原有分支保留，本次没有 Windows 实机回归。

## 实现

- `packages/terminal-core`：macOS 默认 `/bin/zsh -il`，可通过 `TERMBRIDGE_SHELL` 指定 bash；初始命令在交互式 shell 内执行，保留变量、函数和工作目录。Windows 继续使用 PowerShell / ConPTY。
- `packages/process-control`：抽出跨平台进程操作，macOS 使用 `ps lstart` 核对启动时间；终止时同时处理交互式 shell 的前后台进程组。原 `windows-process` 路径作为兼容导出保留。
- `packages/security`：Mac 状态移至 `~/Library/Application Support/TermBridge`；使用短的每用户 socket 目录，严格目录/socket权限；修正符号链接祖先与大小写敏感路径作用域。
- `apps/cli/launch-agent`：生成并注册用户 LaunchAgent，正常停止不重启，异常退出自动重启，Worker 不随 daemon 退出。
- 安装器：POSIX 引号、可执行脚本、绝对 tsx loader、macOS 服务注册/卸载；MCP 写入与 daemon 一致的实例目录。项目 postinstall 修复 node-pty Mac helper 的执行位。
- 文档、MCP描述和随项目分发的 skill：明确 Mac 原生标签屏幕捕获不可用，使用受管终端或嵌套认领；保留 Windows 使用文档。

## 已完成验证

| 检查 | 结果 |
|---|---|
| `npm run build` | 通过 |
| `npm run test:all` | 131 项通过，0 项失败 |
| `npm run test:m2` | daemon 重启后会话和增量输出仍可用 |
| `npm run test:m5` | 重启恢复后沿用原 Worker |
| `npm run test:macos-launch-agent` | 实际 bootstrap、正常停止、手动恢复、SIGKILL 后自动重启均通过；同一 Worker 存活 |
| zsh/bash 实际 PTY | 中文、特殊字符目录、初始 export/cd、resize、Ctrl+C、后台任务强制清理通过 |
| 安装基础组件 | plist 经系统 plutil 解析；带特殊字符的命令入口可从其它目录执行 |

LaunchAgent 验证只注册临时唯一标签，结束时 bootout；没有运行正式 install，也没有修改用户现有 Codex/Grok MCP 配置。正式安装步骤见 [INSTALL.md](INSTALL.md)。

受管会话不跨电脑重启恢复进程。Mac 原生 Codex 标签捕获不在本次实现中；已有任务需在受管 shell 中重新启动，认领仅从新 shell 开始记录。
