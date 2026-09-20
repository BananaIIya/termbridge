# TermBridge Rust 重写：交付与性能对比（Phase 1）

日期：2026-09-14。平台：macOS（Apple Silicon）。

> Phase 1 结束时的报告（Rust 与 TS 并存、可切换）。Phase 2 的 S2 已删除 TypeScript daemon/worker，Rust 成为唯一实现；最终的 TS vs Rust 对照见 [../TS_VS_RUST.md](../TS_VS_RUST.md)。下文第 6 节的切换与回退方法已失效。

## 1. 交付了什么

| 部分 | 位置 | 说明 |
|---|---|---|
| Rust daemon `termbridged` | `native/daemon`（约 8.4k 行） | `apps/daemon` 的完整替代：同一状态树、同一 SQLite registry（schema 3）、同一 socket/auth token、IPC 协议 1 的全部 33 个方法；CLI、MCP server、UI 不改一行即可使用 |
| 共享 crate | `native/common` | 帧编解码、由 `constants.ts` 生成的常量、日志段读写、进程身份、shell 解析、boot 文件；worker 与 daemon 共用 |
| Rust worker 改进 | `native/worker` | PTY 由独立线程经 kqueue 读取；连续输出超过 64 KiB 后合并对事件循环的唤醒，超过 256 KiB 后自适应放慢读取节奏（见第 4 节）；worker→daemon socket 放大发送缓冲；build id 与检出目录无关 |
| 选择开关 | `packages/entrypoints` `daemonLaunch()` | `TERMBRIDGE_DAEMON_BIN` 指向二进制即用 Rust daemon；未设置时行为不变 |
| 安装 | `apps/cli/install.ts` | 带 `TERMBRIDGE_DAEMON_BIN` 执行 `termbridge install`，LaunchAgent 启动的 `termbridged` 包装脚本直接运行 Rust 二进制；默认安装不变 |
| 两个 daemon 共同修复 | `packages/protocol` `SequencedOutputWriter`、`native/daemon/src/ipc.rs` | attach 流里 seq 跳号（worker 在 daemon 落后时跳过的通知）现在报告为 `terminal.gap`，客户端可以补读；以前是静默丢失 |
| 黑盒一致性测试 | `tests/conformance/` | 只通过 socket 与独立进程里的 daemon 交互，同一份测试分别跑 TS 与 Rust daemon |
| API 形状对比 | `tests/conformance/parity.ts` | 81 个脚本化请求（含错误路径），逐个比较响应的键顺序、JSON 类型和 `ok/code/status` 取值 |
| 基准 | `scripts/bench-daemon.ts`、`scripts/bench-output.ts` | 前者覆盖 26 项指标，`--report` 生成对比表；后者按迭代交替测输出吞吐，噪声大的机器上也能比较 |
| 文档 | `native/daemon/README.md`、`native/worker/README.md`、`docs/WORKER_PROTOCOL.md` | 模块与 TS 源文件的对应、有意的差异、构建与切换方法 |

## 2. 自我核查

| 检查 | 结果 |
|---|---|
| `cargo test --workspace`（release） | 29 通过（common 6、daemon 4、worker 19），编译零警告 |
| 单元测试 `npm test` | 230 通过 / 0 失败 / 1 跳过 |
| 集成测试（TS worker） | 108 通过 / 0 失败 / 2 跳过（跳过的是只对 Rust worker 成立的用例） |
| 集成测试（Rust worker） | 110 / 110 通过 |
| 一致性测试，TS daemon | 13 / 13 通过 |
| 一致性测试，Rust daemon | 13 / 13 通过 |
| API 形状对比（81 步） | 仅 2 类差异：`runtime.daemon_impl`（有意新增的字段）；删除一个仍在启动中的 zsh 时退出记录是 `exit_code` 还是 `exit_signal`（时序竞态，单独复现时两者完全一致） |

完整 gate（cargo、单元、两种 worker 的集成、两种 daemon 的一致性）在同一台机器上串行跑了四轮，上表是最后一轮（大块输出优化之后），没有失败。之前几轮出现过两次偶发失败，都如实记录在此：`worker-socket.test.ts` 用 TS worker 失败一次（基线时就出现过，复跑 7 次通过）；Rust worker 的 `terminal exit preserves code 0` 失败一次，创建后立即键入的 `exit 0` 没被 shell 执行，是 shell 启动时的输入竞态，复跑 54 次（含 6 核满载）全部通过。

一致性测试覆盖：单实例锁、鉴权/未知方法/参数校验、终端生命周期与游标不重复、attach 推流（含“每个 seq 要么送达要么在 gap 里”的不变式）、租约冲突与静默发送被拒通知、跟踪命令与按 operation_id 去重、events 长轮询、daemon 重启后重新接管 worker、kill -9 后残留 socket 被替换并恢复、停止/重建/历史/删除、任务组、doctor/diagnostics/ui.status、`kill_workers` 关闭、CLI 启动 daemon、MCP 工具全链路、按 token 完成 claim、TS 与 Rust daemon 之间双向切换时接管运行中的终端。

## 3. 性能对比

对比对象：

- **old-ts**：本轮修复之前的基线提交（`52e5cca`），编译成 JS 运行，即线上 LaunchAgent 的运行方式（Node daemon + Node worker）。
- **new-ts**：修复后的 TS（同样编译成 JS）。
- **rust**：Rust daemon + Rust worker。

每次运行使用全新的 `TERMBRIDGE_HOME` 和空 `ZDOTDIR`；三轮交替执行（old-ts → new-ts → rust），下表取三轮的中位数，延迟类指标先取每轮 p50。原始数据与每项的 p95 见 `scripts/bench-daemon.ts --report`。

| 指标 | 单位 | old-ts | new-ts | rust | new-ts / old-ts | rust / old-ts |
|---|---|---:|---:|---:|---:|---:|
| 冷启动（到监听） | ms | 86.7 | 89.4 | 13.4 | 持平 | **6.5× 更好** |
| 重启到首个 ping | ms | 83.5 | 87.4 | 11.4 | 持平 | **7.3× 更好** |
| daemon 空闲内存 | MB | 81.6 | 82.3 | 5.40 | 持平 | **15.1× 更好** |
| ping 延迟 p50 | ms | 0.294 | 0.291 | 0.021 | 持平 | **14.0× 更好** |
| ping 吞吐（4 连接×16 并发） | 次/秒 | 3736 | 3784 | 289532 | 持平 | **77.5× 更好** |
| terminal.create | ms | 86.4 | 86.8 | 13.3 | 持平 | **6.5× 更好** |
| send→wait 往返 | ms | 2.25 | 2.18 | 0.487 | 持平 | **4.6× 更好** |
| run→wait_run 完成 | ms | 38.0 | 38.8 | 20.0 | 持平 | **1.9× 更好** |
| inspect | ms | 1.16 | 1.14 | 0.319 | 持平 | **3.6× 更好** |
| list | ms | 0.338 | 0.337 | 0.109 | 持平 | **3.1× 更好** |
| daemon 内存（10 个终端） | MB | 114 | 116 | 9.30 | 持平 | **12.2× 更好** |
| 每个 worker 内存 | MB | 76.8 | 77.9 | 5.90 | 持平 | **13.0× 更好** |
| daemon 内存（30 个终端） | MB | 118 | 99.8 | 13.6 | **1.2× 更好** | **8.7× 更好** |
| daemon 空闲 CPU / 10 s（10 终端） | ms | 70.0 | 70.0 | 10.0 | 持平 | **7.0× 更好** |
| 10 个 worker 空闲 CPU / 10 s | ms | 180 | 180 | 0.000 | 持平 | → 0 |
| 20 MiB 输出墙钟（无 attach） | s | 0.820 | 0.800 | 0.850 | 持平 | 持平 |
| 20 MiB 输出耗 CPU（daemon+worker） | s | 1.07 | 1.04 | 0.750 | 持平 | **1.4× 更好** |
| 20 MiB 输出墙钟（有 attach 推流） | s | 0.820 | 0.800 | 0.670 | 持平 | **1.2× 更好** |
| attach 推流 gap 数 | 个 | 0.000 | 0.000 | 0.000 | — | — |
| read 64 KiB 一页 | ms | 1.53 | 1.43 | 0.435 | **1.1× 更好** | **3.5× 更好** |
| search（运行中，20 MiB） | ms | 5.64 | 5.67 | 3.90 | 持平 | **1.4× 更好** |
| history_search（读盘，20 MiB） | ms | 6.36 | 6.31 | 3.28 | 持平 | **1.9× 更好** |
| diagnostics（bundle） | ms | 5.35 | 5.22 | 1.80 | 持平 | **3.0× 更好** |
| 并发创建 20 个终端 | s | 0.538 | 0.504 | 0.056 | **1.1× 更好** | **9.6× 更好** |
| 20 个终端并发 run | s | 0.299 | 0.306 | 0.029 | 持平 | **10.3× 更好** |
| 重启并接管 30 个终端 | s | 0.227 | 0.228 | 0.045 | 持平 | **5.0× 更好** |

### 解读

- **daemon 本身的开销降了一个数量级**：启动 6–7×、单次请求延迟 3–14×（tracked run 完成 1.9×，其余时间花在 shell 里）、并发吞吐约 78×、创建终端 6.5×、20 个终端并发操作约 10×、重启后接管 30 个终端 5×。
- **内存**：daemon 空闲从 82 MB 降到 5.4 MB，带 30 个终端从 118 MB 降到 14 MB；每个 worker 从 77 MB 降到 6 MB。按 10 个终端算，整套进程从约 880 MB 降到约 68 MB。
- **空闲 CPU**：10 个空闲终端时 daemon 每 10 秒 70 ms → 10 ms，worker 合计 180 ms → 低于 `ps` 的 10 ms 分辨率。
- **大块输出**：墙钟由 macOS PTY 决定，这张表每轮只测一次，噪声大（rust 无 attach 三轮为 0.74 / 0.85 / 0.90 s）。更可靠的交替测量见第 4 节：按行写的 20 MiB rust 776 ms、TS 918 ms；同样的输出 rust 少用约 30% CPU，attach 推流 gap 为 0。
- **new-ts 与 old-ts 基本持平**：上一阶段的修复针对正确性和契约，不是性能，这一列用来说明修复没有引入回退。
- **可靠性**：21 次 TS 基准运行加 11 轮“24 路并发创建”复现中，TS 出现 2 次创建时 worker socket `ENOENT`（old-ts、new-ts 各一次）和 1 次创建超过 20 s；rust 的 9 次基准运行 0 次。没能稳定复现，所以不能断定根因。代码审查找到一个能造成同样症状的竞态，已经修掉：worker 启动时清扫“死” socket，任何连接错误都算死，而另一个正在启动的 worker 在 `bind` 与 `listen` 之间会拒绝连接，且它的 meta 还没写出。现在两个 worker 都要求同一 inode 上相隔 150 ms 两次 `ECONNREFUSED` 才删除，Rust 侧有单元测试钉住这个竞态。上表的 TS 列测的是修复之前编译的构建。另有 2 次失败是基准脚本自己的竞态（先发送、后按 id 等待，输出可能早于等待开始），已改成先取游标，不计入。
- **测量说明**：单机、交替执行，延迟类波动约 ±5%，大量输出类约 ±10%；表中“持平”指差距在 5% 以内。

## 4. 大块输出：排查与优化

第一版基准里只有一项 rust 慢于旧版：20 MiB 按行输出（`head | tr | fold -w 100`）无 attach 时 0.96 s，TS 0.82 s。

**测量方法。** 单次基准的波动（±150 ms）比要找的差距还大，所以写了 `scripts/bench-output.ts`：每次迭代用新终端，把各配置交替跑一遍，机器噪声落在所有配置上；同时在 shell 里用 `$EPOCHREALTIME` 单独计时程序本身。另写了一个只含 PTY 读取的独立基准，把 TermBridge 的其他部分全部排除。

**原因。**

- macOS 的 PTY 最多缓冲 1024 字节，与波特率无关（B9600 到 B230400 实测相同）。程序每写一次，读端就被唤醒一次，20 MiB 约 16 万次。
- 程序自己的耗时与 run 时长只差不到 1 ms：worker 的处理从来没有拖慢输出，限制吞吐的是程序被唤醒打断的次数。
- node 每收到一块数据要跑几十微秒 JS，这期间 PTY 攒下几行，于是读得少、读得大，程序被打断得也少。独立基准里，每块多做一点处理的 node 比立刻读的 node 少用约 16% 的时间。
- 第一版 Rust worker 每读一次还要跨线程唤醒一次事件循环，CPU 有一半花在这上面。它的读取节奏又完全交给调度器，4 个性能核被占满时波动很大（同一配置 610–1010 ms），TS 则稳定在 800 ms 左右。

**试过但没有采用的：** 提高 PTY 波特率（缓冲不变）；把读线程 / 主线程设为 user-interactive 或 utility QoS（无差异）；读完 `sleep` 若干微秒（系统会拉长休眠，缓冲写满、程序阻塞，更慢）；输出期间连续轮询读取（快 4–6%，CPU 却多一半以上）；`FIONREAD` 查询 PTY 里还有多少字节（PTY 主端恒为 0）。

**采用的改动：**

1. 读线程改用 kqueue 等待（select 每次都要重新登记）。
2. 一段连续输出超过 64 KiB 后，攒到 16 KiB 或满 1 ms 才唤醒事件循环一次，此前逐块立即交付。第一次实现从第一块就开始合并，结果 send→wait 往返从 0.47 ms 退化到 26.6 ms：命令输出被压在回显后面，正好落进 worker 下一个 25 ms 的 seq 通知窗口。加上 64 KiB 门槛后回到 0.47 ms，p95 与改前一样在 1 ms 上下。
3. 连续输出超过 256 KiB 后，读完一块先自旋几微秒再读（`ReadPacer`）。块读满（缓冲已满，程序在等）就减半，读到不足半个缓冲就加 2 µs，上限 20 µs。用自旋而不是休眠，因为休眠的误差比缓冲写满的时间还长。独立基准 20 轮中位数（上限 40 µs 的早期版本）：立即读 820 ms，自适应 720 ms，node 742 ms。

**结果**（交替 8 轮，端到端墙钟中位数，括号内为 daemon+worker CPU）：

| 输出方式 | TS | Rust 改前 | Rust 改后 |
|---|---:|---:|---:|
| 按行写 20 MiB（`fold -w 100`） | 918 ms（1.08 s） | 963 ms（0.69 s） | **776 ms**（0.77 s） |
| 两百万行短行（`seq 1 2000000`） | 1719 ms（2.34 s） | 1380 ms（1.71 s） | **1093 ms**（1.22 s） |
| 大块写 20 MiB（`cat` 文件） | 473 ms（0.60 s） | 147 ms（0.19 s） | **147 ms**（0.20 s） |

原来慢 1.2× 的这一项现在比 TS 快 1.18×，比改前快 19%；短行输出快 21%，CPU 反而降了三成；大块写入的程序每次都会写满缓冲，自旋不会触发，结果不变。交互延迟（send→wait、run→wait_run、inspect）与改前相同。

## 5. 与 TS daemon 的已知差异

见 [native/daemon/README.md](../native/daemon/README.md#design) 的 “What differs by design” 表：未捕获错误的退出路径、`.termbridge.json` 校验消息的措辞、HTTP 就绪探测只支持回环 `http://`、`TERMBRIDGE_CACHE_STATS` 下 `ping.cache` 为空对象、`runtime` 多一个 `daemon_impl`。

## 6. 如何切换

```bash
npm run build:native
```

```bash
TERMBRIDGE_DAEMON_BIN=$PWD/native/target/release/termbridged npm run cli -- daemon start
```

长期使用（LaunchAgent）：按 [INSTALL.md](INSTALL.md) 构建后，在安装命令前加上变量：

```bash
TERMBRIDGE_DAEMON_BIN=$PWD/native/target/release/termbridged node dist/apps/cli/main.js install
```

回退：不带该变量重新执行同一条 `install`，即恢复为 Node daemon。两个实现读写同一份状态，切换时正在运行的终端会被新 daemon 重新接管：`tests/conformance/handover.test.ts` 覆盖 TS → Rust → TS；另外手工验证过从**旧的线上构建**（基线提交，registry schema 2、协议 v1 worker）切到 Rust daemon：schema 迁移到 3，运行中的旧 worker 被接管并可继续发送，旧的历史、日志检索、run 记录都可读，doctor 健康。
