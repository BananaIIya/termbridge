# TermBridge 审查问题修复记录

已修复审查报告中的 R01–R17，并处理报告列出的只读 attach、shell allowlist、正则执行预算、读取硬上限、凭据说明和本地状态页边界问题。修复基于当前工作区，保留此前的 macOS 适配和其它未提交改动。原始审查报告保留为历史记录。

## 修复对应

| 编号 | 最终行为 | 主要实现 |
| --- | --- | --- |
| R01 | CLI 在自身 cwd 解析 project/cwd；MCP 每次调用都补齐调用端默认项目，避免沿用连接中上一项目 | apps/cli/main.ts、packages/ipc-client/paths.ts、apps/mcp-server/main.ts |
| R02 | 丢失写入确认返回 INPUT_UNCONFIRMED；重连只服务后续请求，不重发原输入；检查 Worker 的拒绝响应 | apps/daemon/sessions.ts |
| R03 | Worker 按配额和年龄清理自己的分段，串行更新索引；daemon 保护仍存活 Worker 的目录，周期清理非活跃日志；分段编号在删除后仍安全递增 | packages/output-store/index.ts、apps/worker/main.ts、apps/daemon/sessions.ts |
| R04 | 刷盘失败结束当前 drain，只由退避计时器启动重试；读取和退出有刷盘等待上限 | apps/worker/output-pump.ts、apps/worker/main.ts |
| R05 | 卸载前启动/恢复 daemon，接管遗留 Worker；确认 Worker、PTY、daemon 都退出后才继续移除配置或 purge | apps/cli/uninstall-cleanup.ts |
| R06 | 连接断开释放该 principal 的写租约；异步请求结束时补做断连清理 | apps/daemon/ipc.ts、apps/daemon/sessions.ts |
| R07 | CLI 业务失败返回非零状态；inspect 的可读 EXITED/NO_OUTPUT 状态有独立成功语义 | apps/cli/result.ts、apps/cli/main.ts |
| R08 | EXITED/LOST 重建同样预留活跃名额；只有已占用的同一活跃记录不重复计数 | apps/daemon/sessions.ts |
| R09 | wait 按游标连续读取所有积压页，包含事件内偏移，并将剩余等待时间传给 Worker RPC | apps/daemon/sessions.ts |
| R10 | socket.write(false) 对应的当前帧仍视为已接受；后续真正跳过的序号才生成 gap。attach 分页补读到 gap 上界并去重 | packages/protocol/index.ts、apps/cli/attach-output.ts、apps/cli/attach.ts |
| R11 | app-server stdout/stderr 使用跨 chunk UTF-8 解码 | packages/codex-app-server/client.ts |
| R12 | search 重建跨事件的文本行，并保留行起始 seq；长行窗口保留边界重叠 | packages/output-store/index.ts |
| R13 | doctor 的 LOST 恢复候选、Worker 信息和生命周期记录均按同一项目/worktree 规则过滤 | apps/daemon/doctor.ts |
| R14 | 原生终端只依据可信 cwd 判断归属；刷新的 ID 查找及 wait 每次采样重新校验；cwd 变化清除此前合并的历史缓存 | packages/native-console/index.ts、packages/security/index.ts、apps/daemon/sessions.ts |
| R15 | 缺失可信项目或 cwd 时不读取会话；候选必须精确匹配 cwd，解析结果的 cwd 也重新核对 | packages/session-transcript/index.ts、apps/daemon/sessions.ts |
| R16 | PTY 高水位暂停、低水位恢复；串行写入不超过 16 KiB 的完整 UTF-8 记录；存储写入端和读取端统一 32 MiB 单记录上限 | apps/worker/output-pump.ts、packages/output-store/index.ts |
| R17 | Windows 登录任务按 Windows argv 规则逐参数编码，并在 Node 启动入口固定安装时的 TERMBRIDGE_HOME | apps/cli/install.ts、packages/process-control/index.ts |

次级修复：只读 attach 不再 resize；PTY 创建执行 allowed_shells 检查；用户正则在可终止线程中运行，单次匹配预算 100 ms；托管原始输出读取按字节/行分页，游标支持可选事件内偏移；文档明确可见消息中的凭据不会自动脱敏；状态页增加 Host、Origin、Sec-Fetch-Site 检查及防嵌入响应头。

## 验证

- `npm run typecheck`：通过。
- `npm run build`：通过，已更新本地 dist。
- `npm run test:all`：**152 项通过，0 失败、0 跳过**，比审查基线新增 21 项测试。
- `npm run test:m2`：通过，daemon 重启后终端与日志保留。
- `npm run test:m5`：通过，daemon 故障后重新接管同一 Worker。
- `git diff --check`：通过。
- 安全修复按 fix-finding 工作流进行了独立的修复前边界调查和修复后只读复核。复核确认 R13/R14/R15 已修复；额外发现的 POSIX 反斜杠路径边界也已修正并加测。

新增验证包括真实 CLI 的异进程 cwd、连续短连接、失败退出码、超额重建、孤立 Worker 清理，以及故障注入的重复输入、磁盘写入失败/缓慢、活跃日志分段清理、UTF-8 分块、历史分页、attach 补读和跨项目合成会话拒绝。测试使用临时状态目录，未执行正式配置卸载或清理用户现有终端。

测试记录位于 [review-artifacts/2026-09-05/fixes](review-artifacts/2026-09-05/fixes)。

## 使用与验证边界

- Windows 原生捕获和 Task Scheduler 未在 Windows 实机执行；本轮验证了相关纯函数、参数编码和项目过滤，并完成源码复核。
- 磁盘异常使用故障注入，未真实写满磁盘。存储在进程退出前始终不可用时，未持久化输出无法保证保留，Worker 会记录未写入字节数。
- 活跃日志采用保守配额：总输出日志预算除以 terminal.max_total；其它磁盘文件不计入该预算。保留策略、清理周期和搜索长行窗口说明见 [TROUBLESHOOTING.md](docs/TROUBLESHOOTING.md)。
- 新格式游标保持旧四段格式可读，但可能返回第五段偏移；客户端应原样传回 next_cursor。events 格式的 JSON 封装不计入原始输出字节预算；screen/native 快照保持各自快照语义。
- 本次没有重启用户已有的 daemon/Worker。重启 daemon 可加载新的管理逻辑；Worker 的写盘、保留和背压修复需要在合适时机停止并重新创建相应托管终端。
