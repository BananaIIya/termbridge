# 性能与稳定性复查（2026-09-06）

上一轮 PERF-01～PERF-05 的修复经复测仍然成立：8 MiB 级日志的正则搜索 14.3 ms，搜索进行中 daemon ping 最大 0.70 ms，整段历史分页 21 页共 14.1 ms。本轮找到的问题不在这些路径上。

本轮**只做审查和测量，没有修改任何业务源码**。

**重要前提**：测量期间仓库里有两个并行的 grok 修复 agent 正在改文件（A 负责 `packages/screen-model/*`、`apps/worker/main.ts`；B 负责 `packages/output-store/index.ts`、`apps/daemon/process-tree.ts`、`doctor.ts`、`ipc.ts`）。它们的任务里已经包含了 screen 快照水位、screen 丢块记账、worker socket 泄漏、`recentText` 全段重解析、`doctor` 逐层 spawn `ps` 这五项。下面标注了哪些与它们重叠、哪些不在它们的文件范围内。

环境：Apple M5 / arm64 / macOS 25.6.0 / Node v26.8.1。临时 TERMBRIDGE_HOME，单个 zsh 托管终端输出 4000 行。短时样本，不是跨机器 SLA。脚本与原始数据见 `review-artifacts/performance-2026-09-06/`。

---

## P1 — 一次 `terminal_inspect` 返回约 60 KiB，MCP 层再翻一倍

位置：[worker inspect 负载](apps/worker/main.ts:336)、[daemon inspect 负载](apps/daemon/sessions.ts:335)、[MCP 同时发文本和结构化结果](apps/mcp-server/main.ts:50)、[快照固定 500 行回滚](packages/screen-model/index.ts:6)。

实测单个终端输出 4000 行后调用 `terminal_inspect`：

| 项目 | 字节 |
| --- | ---: |
| 结果 JSON（紧凑） | 59,891 |
| 其中 `screen`（500 行 scrollback） | 42,196 |
| 其中 `recent_output` | 8,192 |
| 其中 `recent_output_plain` | 8,143 |
| MCP 实际发出（缩进文本 + structuredContent） | 123,821 |

`terminal_inspect` 的工具描述就是"检查终端的第一个工具"，模型会反复调用它。按当前实现，一次调用给模型灌进约 6 万到 12 万字符——大致相当于 1.5 万～3 万 token，而且 `recent_output` 与 `recent_output_plain` 内容几乎重复，`screen.scrollback` 的 500 行历史绝大多数场景用不上（要历史有 `terminal_read`）。inspect 中位延迟 3.58 ms、最大 15.57 ms，其中相当一部分是这块负载的序列化。

MCP 层是 `content: [{ text: JSON.stringify(result, null, 2) }]` 加 `structuredContent: result`，同一份数据编码两次；缩进本身只占 6%，重复才是主因。工具没有声明 `outputSchema`，`structuredContent` 并非必需。

建议（按收益排序）：把 inspect 返回的 scrollback 默认压到几十行并做成参数；`recent_output_plain` 与 `recent_output` 二选一（默认返回去 ANSI 的那份）；MCP 层去掉缩进，并且不要同时发两份同样的数据。这一项不在两个并行 agent 的文件范围内。

## P2 — 原生终端搜索每行一次线程往返

位置：[逐行 await matcher](apps/daemon/sessions.ts:840)。

`compileUserRegex().test()` 每次调用都是一次 worker_threads 的 postMessage 往返。托管终端的搜索走 `store.search` 的批量接口，但**原生 tab / Codex transcript 的搜索仍然是逐行 `await matcher(line)`**：1000 行实测 21.97 ms，同样内容用 `batch()` 是 0.104 ms，相差约 210 倍。transcript 上限 32 KiB、原生 scrollback 800 行，一次搜索通常是几百到几千次往返，而且每次往返都是一个宏任务，会和 daemon 的其它请求交错排队。

建议：这一处改成 `re.batch(lines)`，与 PERF-01 已经做过的批量路径保持一致。改动量一行左右，不在两个 agent 的文件范围内。

## P2 — 正则批次时限（100 ms）与批次体积上限（1 MiB / 4096 行）不自洽

位置：[BATCH_BUDGET_MS](packages/protocol/budgeted-regex.ts:13)、[单批计时器](packages/protocol/budgeted-regex.ts:76)。

`matchRegexBatch` 允许单批 4096 行 / 1 MiB，但给这一批的计时器是 `Math.min(100 ms, remaining)`；超时会 **terminate 整个线程并让整次查询失败**，5 秒的查询预算实际上用不到。

用一个通过安全检查的普通模式 `.*NOPE.*NOPE` 实测（每行 250 字符）：

| 批次 | 耗时 | 结果 |
| --- | ---: | --- |
| 1024 行 | 45.6 ms | 通过 |
| 2048 行 | 74.2 ms | 通过 |
| 4096 行（1 MiB，API 上限） | 101.4 ms | **失败：Regular expression exceeded its execution budget** |

需要说明口径：`store.search` 实际按 256 KiB 或 4096 行切批，所以真实链路上同一模式约 25 ms，还没到 100 ms；触发失败需要一个再慢约 4 倍的合法模式，或者一台慢约 4 倍的机器（M1/Intel Mac 很容易落在这个区间）。这不是灾难性回溯，就是"正常但偏慢"的查询被硬性打断，而且线程被杀后下一批要重新启动（冷启动实测 9.29 ms）。

建议：把单批时限按批次体积推导，或者只用整次查询的 5 秒预算做硬上限，把"慢"和"灾难性回溯"区分开——比如线程内部分片自查，超时只中断当前批次而不销毁线程。不在两个 agent 的文件范围内。

## P2 — `OutputStore` 的写链没有兜底 catch，一次意外 reject 会永久停写

位置：[writeChain](packages/output-store/index.ts:151)、[drain 尾部 await pruneRetainedSegments](packages/output-store/index.ts:477)。

`this.writeChain = this.writeChain.then(() => this.drainDiskJobs())` 没有终结的 `.catch`。`drainDiskJobs` 内部对写失败有完整处理，但结尾的 `await this.pruneRetainedSegments()` 在 try 之外，而它第一行是 `await this.persistChain`——只要 `persistChain` 曾经 reject，writeChain 就被污染，之后**每一次 append 都会立即失败**：`durable()` 不再被调用，OutputPump 在 64 KiB 高水位 pause 掉 PTY 之后不再 resume，终端表现为"卡死但进程还活着"；同时 `closeAsync()` 会 reject，进而让 `finalizeExit` 抛出、`waitForFinalize` 抛出，SIGTERM 处理里的 `process.exit(0)` 走不到，worker 退不出去。

概率很低（现有代码路径基本都自带 try/catch），但代价是整条终端静默失效，而修复只是给两条链加终结 `.catch` 并显式置为 degraded。`output-store` 目前由并行 agent B 持有，但这一项不在它的任务里。

## P3 — daemon 的磁盘回退路径每次调用都重开 `OutputStore`

位置：[read 回退](apps/daemon/sessions.ts:436)、[inspect 回退](apps/daemon/sessions.ts:319)、[wait 轮询调用 read](apps/daemon/sessions.ts:792)。

`OutputStore.open()` 每次都会 `loadOrRebuildIndex`：读 index.json、对每个 segment `statSync`；当 index 落后于 segment（worker 还在写、或崩溃前没落盘）时还会 `refreshStaleIndex` 全量解析最后一个 segment。实测 20 次 open：索引新鲜 1.81 ms，索引陈旧 16.58 ms（0.83 ms/次，segment 2 MiB；segment 越大越贵）。

`wait` 在 worker 不可达时是"read → 等 400 ms → read"的轮询，每轮都付一次这个开销，30 秒的 wait 最多几十次。

建议：按 (id, generation) 缓存只读 store，用已有的 `refreshIndex()` 刷新，而不是每次重建。不在两个 agent 的文件范围内。

## P3 — 60 秒一次的日志清扫是同步的，且规模随保留目录数增长

位置：[sweepLogs](apps/daemon/sessions.ts:1059)、[sweepRetention](packages/output-store/index.ts:616)、[定时器](apps/daemon/main.ts:139)。

`sweepRetention` 全程同步：`listLogDirs()` 逐目录 readdir + statSync，对每个非保护目录 `loadOrRebuildIndex`（陈旧时同样会全量解析最后一个 segment），期间 daemon 事件循环完全阻塞。当前只有 4 个目录时无感，但保留目录数是随历史终端累积的，没有上限约束这次扫描的时长。`terminal_doctor` 走的 `diskUsageBytes()` 是同一套逻辑。

建议：跨轮次缓存目录索引（按 mtime 失效）、用 `statSync` 求体积而不是解析记录，或者把扫描切片并在批次之间让出事件循环。

## P3 — worker inspect 里 `recentText` 算了两遍，`stripAnsi` 白算

位置：[worker inspect](apps/worker/main.ts:336)、[daemon 重新计算](apps/daemon/sessions.ts:335)。

worker 端 `recent_output: store.recentText(8*1024)` 和 `recent_output_plain: stripAnsi(store.recentText(8*1024))` 调了两次 `recentText`；而 daemon 收到之后**又对 `remote.recent_output` 自己做了一次 `stripAnsi`，`remote.recent_output_plain` 从头到尾没被用过**。也就是说 worker 侧的第二次 `recentText` + `stripAnsi`（约 6 µs/次，但要多传 8 KiB 过 IPC）是纯浪费。`apps/worker/main.ts` 目前由并行 agent A 持有。

## P3 — `ScreenModel.snapshot()` 在没有新数据时仍整份重建

位置：[snapshot](packages/screen-model/index.ts:167)。

`parsedVersion >= version` 时仍然调用 `snapshotHeadless` 重新 `translateToString` 全部可见行加 500 行 scrollback：实测 200 次未变更快照 44.4 ms（0.22 ms/次）。按 version 缓存即可跳过。这个文件当前由并行 agent A 持有，注意它们正在改的是快照水位语义（A1/A2），与这条不冲突但同文件。

## 更小的项

- **Registry 每次查询都重新 prepare**：`get()` 5.08 µs/次，复用预编译语句 3.28 µs/次（-35%）。`update()` 在 WAL + synchronous=NORMAL 下只要 5.9 µs，不是瓶颈（早先在默认 journal 模式下测到的 274 µs 不适用于本项目的配置）。属于可做可不做的微优化。
- **worker 日志文件从不轮转也从不删除**：`state/workers/<id>.log` 以 append 打开，`removeWorkerMeta` 只删 .json。当前这台机器上全是 0 字节，但一个反复抛异常的 worker 可以无上限地写下去，而 daemon.log 是有 2 MiB 轮转的。
- **`/tmp/termbridge-<uid>` 已堆积 1013 个陈旧 socket 文件**（与并行 agent A 的 A3 是同一件事，已在修）。
- **本机现有 7 个 worker 进程**，其中 5 个存活 7.7 小时以上、1 个 1 天 9 小时，RSS 20–47 MiB。临时 TERMBRIDGE_HOME 被删除后，`sweepOrphans` 只看当前 home 的 meta，孤儿 worker 会一直留着它的 PTY。开发/测试流程里值得有一个按可执行路径识别的兜底清理。
- **`gitCache` 只按 TTL 判断、从不清理过期项**，key 是项目路径。长跑 daemon 服务很多项目时会缓慢增长，条目很小，优先级最低。

## 建议顺序

1. inspect 负载和 MCP 双份编码（P1，收益最大，直接省模型上下文和每次调用的延迟）。
2. 原生搜索改批量（一行）+ 正则批次时限自洽（两处都在正则路径上，验收看"合法慢查询不再被硬打断"）。
3. `OutputStore` 写链兜底 catch（低概率高代价）。
4. 只读 store 缓存、清扫切片、快照缓存、worker inspect 去重这些常规优化。

验收建议沿用上一轮的口径：不要只看单次耗时，要看搜索/清扫进行中 daemon ping 是否仍然及时，以及 inspect 返回字节数的实际下降。
