# macOS 性能修复与安装记录

性能审查中的 PERF-01～PERF-04 已修复；PERF-05 的日志缓存、屏幕历史和检查点开销已收紧并可配置。独立 Node Worker 的基础内存成本仍然存在，以保留终端独立存活与恢复能力。本轮已在这台 Mac 正式安装并验证运行。

## 最终实现

| 问题 | 修复 |
| --- | --- |
| PERF-01 正则阻塞 | 移除 Atomics 同步等待。按有界文本批次异步调用匹配线程，缓存编译结果；限制排队任务、批次大小、单批 100 ms 和整次查询默认 5 秒预算；闲置 5 秒释放匹配线程。普通文本扫描也主动让出事件循环。 |
| PERF-02 分页反复扫描 | 二进制日志增加约每 16 KiB 一个稀疏位置索引，定位到目标序号附近；用 64 KiB 缓冲减少系统调用。旧索引可读并按需缓存位置，保留事件内字节游标、UTF-8 边界和 OUTPUT_GAP 行为。 |
| PERF-03 小块写入 | 合并小块到最多 16 KiB；保持最多约 50 ms 的小输出等待、64 KiB 背压水位、Unicode 边界和失败原批次重试顺序。 |
| PERF-04 inspect 等待 | 刷盘和屏幕额外等待各约 5 ms，返回完成解析的不可变快照；通过 screen_seq / screen_stale 明示其水位。解析器内一次最多排队约 1 MiB，细分为约 64 KiB 写入，保留 xterm 的时间分片。attach 从屏幕水位补齐日志。 |
| PERF-05 内存预算 | 默认每终端日志缓存 32→4 MiB，xterm 历史 5000→1000 行，检查点间隔 500→2000 ms；都可配置，保留用户已有明确设置。 |
| 其它热路径 | 无输出订阅者时不再编码完整帧；wait 在紧凑输出通知后唤醒，保留 400 ms 超时轮询兜底。通知沿用 200 ms 合并窗口，不能将唤醒描述为零延迟。 |

输出合并也暴露了 Worker 连接前已产生输出的水位同步缺口：现在安装通知处理器后重新读取水位，防止静默终端停留在 seq=0。测试中移除了依赖旧 inspect 延迟的假设：尚无输出是合法状态，软中断后必须等 shell 恢复提示符再发送新命令。

## 同机复测

环境与原审查一致：Apple M5 / arm64 / 24 GiB / Node v26.8.1。微基准使用相同数据；runtime 使用独立临时状态目录、最多 4 个 zsh 终端。以下均为短时样本，不是跨机器 SLA。

| 指标 | 修复前 | 修复后 |
| --- | ---: | ---: |
| 8 万行正则无匹配搜索，中位数 | 580.36 ms | 10.29 ms |
| 8 MiB 历史默认分页 | 213.28 ms | 25.78 ms |
| 分页 readSync 次数 | 340,393 | 1,320 |
| 分页应用层读取放大 | 83.27 倍 | 5.08 倍 |
| 10,000 个 100 B 输入产生的 append 次数 | 10,000 | 62 |
| 在线终端正则搜索 | 673.22 ms | 26.31 ms |
| 同时发给搜索 Worker 的 ping | 662.89 ms | 0.13 ms |
| 停止终端后的 daemon 正则搜索 | 约 672 ms | 37.60 ms |
| 同时发给该 daemon 的 ping | 661.36 ms | 0.21 ms |
| 单终端 8 MiB 突发 inspect 最大值 | 234.27 ms | 8.52 ms |
| 四终端突发 inspect 最大值 | 234.58 ms | 15.41 ms |
| 单终端突发有效吞吐 | 27.17 MiB/s | 35.16 MiB/s |
| 四终端突发合计有效吞吐 | 56.05 MiB/s | 77.56 MiB/s |
| 负载后各进程 RSS 之和 | 534.34 MiB | 463.25 MiB |

日常 inspect 中位数 0.50 ms，p95 1.30 ms。约 8 MiB 的独立屏幕解析复测为 64–67 ms，与原来的 61–69 ms 相近，未丢块。

普通文本搜索为协作式扫描付出少量耗时：8 万行微基准中位数 2.38→4.83 ms，真实链路 11.29→13.88 ms；换取扫描期间可处理其它请求。正则优化并不代表每一种查询都同比加速。

四终端空闲 RSS 仍约 280 MiB，固定进程成本没有消失。负载后再空闲 6.5 秒为 461.52 MiB；未强制 GC，也未做小时级泄漏、电池或 24 终端压力测试。RSS 之和会重复计算共享页，不等于独占物理内存。读取放大统计的是应用 readSync 字节，热页缓存测试不能视为 SSD 物理读取量。吞吐按逻辑输出字节计算；样本数见原始 JSON。

## 验证

- TypeScript 构建和类型检查通过；git diff --check 通过。
- 最终完整单元与集成测试：159/159，通过新增的复杂正则响应性、总查询时限、旧索引分页、Unicode 合并/重试、快照水位和 wait 通知测试。
- macOS 独立测试 LaunchAgent：bootstrap、正常停止不自动重启、手动重启恢复、异常重启恢复、Worker 继续存活均通过。
- 性能测试的临时 daemon 和 Worker 均已退出并清理。正式安装的 daemon 保持运行。

## 实际安装

- 用户状态与命令：`~/Library/Application Support/TermBridge`，其中 `bin/termbridge` 可从新开的交互式 zsh 直接运行。
- 登录启动：`~/Library/LaunchAgents/io.termbridge.daemon.plist`，验证处于 running，daemon 的 PPID=1，独立运行。
- Codex/Grok MCP 与 skill 已写入，两个完整 TOML 文件均通过解析；只更新 TermBridge 配置块，原始配置已备份。
- 备份目录：`~/Library/Application Support/TermBridge/install-backups/2026-09-05T05-22-16.696Z`。备份保存在用户私有状态目录，未写入仓库。
- 通过实际安装入口创建 zsh 终端、输出 `TB_INSTALL_OK`、CLI 分页读取、MCP 14 个工具枚举和正则搜索。测试终端已删除。
- 默认性能参数已确认：日志缓存 4 MiB、屏幕历史 1000 行、检查点间隔 2000 ms。
- 命令与登录服务使用当前仓库的编译文件。移动仓库或更换 Node 路径后，需要重新构建安装。

当前聊天的工具清单可能尚未重新加载用户 MCP 配置；若看不到 TermBridge 工具，重新打开 Codex/Grok。

## 原始数据与复现

保留了原审查数据，本次独立放在 `review-artifacts/performance-fixes-2026-09-05/`：

- `micro.mjs` / `micro.json`：搜索、分页、写入及输出合并。
- `runtime.mjs` / `runtime.json`：真实 PTY、服务响应、内存及测试进程清理。
- `components.mjs` / `components.json`：屏幕、编码和检查点。
- `tests.log`、`launch-agent-test.log`、`manifest.json`：测试结果及所安装源码/编译文件 SHA-256。
- `install.json`、`install-verification.json`：实际安装位置和运行验证。

从仓库根目录运行 `npm run build` 后执行相应 `.mjs`。runtime 需要本机 PTY 与 socket 权限。`install-local.mjs` 是本次首次安装记录用脚本，运行时会拒绝覆盖已有运行实例；性能复测不需要运行安装脚本。
