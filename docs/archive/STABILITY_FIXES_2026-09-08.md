**TermBridge 稳定性修复记录**

已修复审查中确认的 S01–S07。`npm run typecheck`、`npm run build`、`npm run test:all` 均通过；完整套件 **217 项通过、0 失败、0 跳过**，约 117 秒，比审查基线新增 23 项回归测试。

本次在原工作区修改上继续修复，保留既有 Ctrl+C、进程控制、启动配置和测试隔离改动。日期采用 UTC 2026-09-08，对应本地 America/Chicago 2026-09-07。原始问题及功能扩展建议见 [稳定性审查](STABILITY_REVIEW_2026-09-08.md)。

| 问题 | 修复后的行为 | 主要实现 |
|---|---|---|
| S01 启动恢复误杀暂时失联的 Worker | 握手失败后重新检查存活情况；仍活着的 Worker 保留为 DETACHED，后续重新接管同一 PID / generation。元数据缺失时也参考注册表中的 Worker PID。 | [sessions.ts](../../apps/daemon/sessions.ts) |
| S02 daemon 暂停时出现第二个实例 | 启动时先获取独立 SQLite 写事务锁，持有到进程结束；业务 ping 超时不能抢占实例。只在连接被拒绝且路径身份未变时删除残留 socket。LaunchAgent 接管等待旧进程退出及锁释放。 | [instance-lock.ts](../../apps/daemon/instance-lock.ts)、[main.ts](../../apps/daemon/main.ts) |
| S03 磁盘失败使待写队列失控 | 写入失败后保持高水位暂停，恢复写入并降到低水位才继续。待写数据硬上限 8 MiB，无法暂停时丢弃超出部分并累计字节数；退出结果明确记录输出是否完整。 | [output-pump.ts](../../apps/worker/output-pump.ts)、[worker/main.ts](../../apps/worker/main.ts) |
| S04 索引失败后漏读已落盘分段 | 对照实际文件集合与大小修复索引；索引失败单独报告 degraded，并在无新输出时继续重试。缺失中间或末尾分段会报告 gap，已知游标水位不会倒退。 | [output-store/index.ts](../../packages/output-store/index.ts) |
| S05 信号退出被误记为成功 | 保留 nullable exit_code，记录退出信号、原因、输出完整性和未保存字节数；同步到注册表、代次记录、inspect、wait、终端摘要、ui.status 数据及 attach 通知。每代保存 exit.json，支持 daemon 断线后的最终结果恢复。 | [registry.ts](../../apps/daemon/registry.ts)、[terminal-state.ts](../../apps/daemon/terminal-state.ts)、[exit.ts](../../packages/output-store/exit.ts) |
| S06 attach 租约冲突静默丢输入 | 可写 attach 先获取并检查租约，每 5 秒续租；冲突提示持有人和到期时间。通知式输入被拒时返回拒绝事件；CLI 明确报错并停止输入，不自动重放。detach 释放租约，只读 Ctrl+C 正常分离。 | [attach.ts](../../apps/cli/attach.ts)、[ipc.ts](../../apps/daemon/ipc.ts) |
| S07 握手失败遗留连接 | 两次握手均有时间上限；任意阶段失败关闭新连接，清理已暂存的 live 条目，接管替换时关闭旧连接。 | [sessions.ts](../../apps/daemon/sessions.ts) |

实例锁采用独立数据库上的 `BEGIN IMMEDIATE`，利用 SQLite 同一时刻只允许一个写事务的约束；不占用终端注册表事务，也不要求排斥临时读锁。语义依据：[SQLite 事务文档](https://www.sqlite.org/lang_transaction.html)、[SQLite 文件锁说明](https://www.sqlite.org/lockingv3.html)。

**验证证据**

- [完整测试日志](../../review-artifacts/stability-fixes-2026-09-08/test-all.log)：217 项全部通过，覆盖原有创建、中文输入输出、进程清理、租约、跨项目隔离、游标、搜索等功能。
- [daemon 单实例回归](../../tests/integration/daemon-singleton.test.ts)：真实 daemon 暂停、同时启动、崩溃后恢复、LaunchAgent 接管。
- [恢复与控制回归](../../tests/integration/stability-recovery.test.ts)：真实 Worker / PTY 的暂停恢复、缺失元数据、正常及信号退出、断线时退出、强停与重建；真实 IPC 输入拒绝；在 PTY 中运行 CLI，验证冲突拒绝、只读分离、空闲续租和后续失去控制权。握手错误使用本地故障响应服务；日志失败使用仅作用于测试 Worker 的 ENOSPC 注入。
- [输出队列回归](../../tests/unit/output-pump.test.ts)：持续写入失败、恢复后的字节顺序、UTF-8 完整性与待写上限。
- [日志恢复回归](../../tests/unit/storage-recovery.test.ts)：索引 rename 失败后已落盘分段仍可读取和搜索；缺失分段报告 gap。
- [退出持久化回归](../../tests/unit/exit-persistence.test.ts)：旧版本数据库升级保留记录、重启后保留 null / signal / 完整性字段、代次隔离及 Worker 丢失原因。
- [实例锁回归](../../tests/unit/instance-lock.test.ts)：临时读锁不阻止选出唯一写事务持有者。

**生效与兼容性**

源码及 dist 已更新。正在运行的进程不会自动加载新代码，本次未重启用户 daemon、未停止或重建用户终端。

1. 重启 daemon 可更新实例互斥、接管恢复、租约拒绝反馈和结果持久化逻辑。正常 `termbridge daemon stop` / `termbridge daemon start` 保留仍运行的 Worker。
2. Worker 的背压、退出信号和 exit.json 修复对之后新建的 Worker 生效。已有任务结束后，再停止并重新创建对应终端；不要为加载修复直接中断重要任务。
3. CLI attach 的修复在下次启动 attach 时生效。
4. 注册表自动升级到 schema version 2，只增加列，不删除历史数据。旧 Worker 没有上报的新字段保持 null，不能推断为成功或输出完整。

日常诊断和字段说明已更新到 [故障排查文档](../../docs/TROUBLESHOOTING.md)。只读状态页的 JSON 数据包含新结果字段；页面可视列仍维持原有布局。

**验证边界**

本轮执行环境为 macOS arm64、Node.js v26.8.1；尚未执行 Windows 实机或 Node 22/24 矩阵测试。磁盘故障采用受控注入，没有测试真实断电、整盘写满或长期内存曲线。8 MiB 是待写数据上限，不是 Worker 总内存上限；无法暂停的生产者超过上限会丢弃输出并报告不完整。

若 Worker 退出时存储与 daemon 同时不可用，最终结果可能无法保存，恢复后会保守标记 LOST。元数据缺失且仍存活的 Worker 会被保留，但需要恢复有效元数据才能重新连接。命令级运行记录、任务模板和事件订阅等功能扩展仍是后续建议，本次未实现。
