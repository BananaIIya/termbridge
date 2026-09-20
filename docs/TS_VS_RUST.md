# TermBridge：TypeScript 版 vs Rust 版对照

日期：2026-09-16。平台：macOS（Apple Silicon，Node v26.8.1）。

对比的两端：

- **TS**：tag `pre-s2`，即 S2 删除 TypeScript daemon/worker 之前的最后一个版本。以 `/tmp/tb-pre-s2` 工作树 `npm ci && tsc` 编译成 JS 运行（Node daemon + Node worker + `node-pty`），和线上 LaunchAgent 的运行方式一致。
- **Rust**：S2 结束时的 `native/target/release/termbridged` + `termbridge-worker`（含本轮修的 Ctrl+C 竞态）。

CLI、MCP server、协议、状态树两边完全相同，所以下面每一项差异都来自 daemon/worker 本身。

## 1. 一页结论

| 维度 | TS | Rust | 变化 |
|---|---:|---:|---|
| daemon 启动到可用 | 87 ms | 15 ms | 6× |
| 一次 ping 往返 | 0.29 ms | 0.018 ms | 16× |
| 新建一个终端 | 96 ms | 14 ms | 7× |
| daemon 空闲内存 | 83 MB | 5.4 MB | 15× |
| 每个终端（worker）内存 | 78 MB | 6 MB | 13× |
| 10 个终端整套进程内存 | ≈ 896 MB | ≈ 69 MB | 13× |
| 10 个空闲终端每 10 s 消耗 CPU | 230 ms | ≤ 10 ms | 20× 以上 |
| 20 MiB 输出墙钟 | 0.80 s | 0.63 s | 1.3× |
| 20 MiB 输出耗 CPU | 1.10 s | 0.65 s | 1.7× |
| 并发创建 20 个终端 | 0.63 s | 0.085 s | 7.5× |
| 重启并接管 30 个终端 | 0.28 s | 0.054 s | 5× |
| daemon/worker 运行时依赖 | Node + `node-pty`（原生模块，需按 Node ABI 编译） | 两个独立二进制，共 11.9 MB | 不再依赖 Node 版本 |
| `node_modules` | 121 MB | 58 MB | -63 MB（`node-pty` 62 MB） |
| TS 产品代码（`apps/` + `packages/`） | 18 671 行 | 8 089 行 | -57% |
| 测试 | 全绿 | 全绿 | 白盒单测迁入 Rust，集成测试全部黑盒 |

## 2. 性能：三轮交替基准

`scripts/bench-daemon.ts` 通过客户端 socket 对独立进程里的 daemon 做端到端测量，每次运行使用全新的 `TERMBRIDGE_HOME` 和空 `ZDOTDIR`。TS → Rust 交替跑三轮（10:28–10:31，期间机器无其他负载），下表取三轮的**中位数**；延迟类先取每轮 p50，括号内是 p95 的中位数。原始数据：`docs/archive/bench/s2-final-{typescript,rust}-{1,2,3}.json`（同目录的 `s2-baseline-*` 是 S2 开工前的单轮基线）。

| 指标 | 单位 | TS | Rust | Rust vs TS |
|---|---|---:|---:|---|
| 冷启动（进程起到监听） | ms | 87.4 | 14.6 | **6.0×** |
| 重启到首个 ping | ms | 92.4 (p95 93.3) | 10.6 (p95 12.3) | **8.7×** |
| daemon 空闲内存 | MB | 82.8 | 5.40 | **15.3×** |
| ping 延迟 | ms | 0.289 (p95 0.367) | 0.018 (p95 0.032) | **16.1×** |
| ping 吞吐（4 连接 × 16 并发） | 次/s | 3 685 | 280 801 | **76×** |
| terminal.create | ms | 96.0 (p95 103) | 13.7 (p95 14.7) | **7.0×** |
| send → wait 往返 | ms | 2.32 (p95 2.59) | 0.636 (p95 26.6) | **3.7×**（p95 见第 5 节） |
| run → wait_run 完成 | ms | 38.2 (p95 41.8) | 19.6 (p95 21.3) | **2.0×** |
| inspect | ms | 1.18 (p95 2.01) | 0.208 (p95 0.313) | **5.7×** |
| list | ms | 0.347 (p95 0.394) | 0.086 (p95 0.106) | **4.0×** |
| daemon 内存（10 个终端） | MB | 117 | 9.40 | **12.4×** |
| 每个 worker 内存 | MB | 77.9 | 6.00 | **13.0×** |
| daemon 空闲 CPU / 10 s（10 终端） | ms | 70 | 10 | **7.0×** |
| 10 个 worker 空闲 CPU / 10 s | ms | 160 | 0 | → 低于 `ps` 分辨率 |
| 20 MiB 输出墙钟（无 attach） | s | 0.800 | 0.630 | **1.3×** |
| 20 MiB 输出耗 CPU（daemon + worker） | s | 1.10 | 0.650 | **1.7×** |
| 20 MiB 输出墙钟（有 attach 推流） | s | 0.820 | 0.630 | **1.3×** |
| attach 推流收到 | MB | 20.4 | 20.4 | 持平 |
| attach 推流 gap | 个 | 0 / 0 / 0 | 0 / 3 / 0 | 见第 5 节 |
| read 64 KiB 一页 | ms | 1.52 (p95 4.49) | 0.469 (p95 0.754) | **3.2×** |
| search（运行中，20 MiB） | ms | 8.69 (p95 11.6) | 4.95 (p95 5.82) | **1.8×** |
| history_search（读盘，20 MiB） | ms | 7.45 (p95 12.7) | 4.57 (p95 5.10) | **1.6×** |
| diagnostics（bundle） | ms | 5.58 (p95 5.91) | 2.29 (p95 2.80) | **2.4×** |
| 并发创建 20 个终端 | s | 0.634 | 0.085 | **7.5×** |
| 20 个终端并发 run | s | 0.288 | 0.028 | **10.3×** |
| daemon 内存（30 个终端） | MB | 118 | 14.6 | **8.1×** |
| 重启并接管 30 个终端 | s | 0.279 | 0.054 | **5.2×** |

三轮之间的波动：Rust 延迟类 ±10% 以内（ping 0.017–0.018 ms、create 13.6–13.8 ms）；TS 的 30 终端内存三轮为 148 / 108 / 118 MB，是 V8 GC 时机造成的。

### 怎么读这些数字

- **daemon 自己的开销降了一个数量级。** 每个请求少花 0.2–1 ms，单看不多，但 CLI 一次 `run` 要走 create/send/wait/read 好几个请求，MCP 工具调用更多；20 个终端并发操作快 7–10×，重启后接管 30 个终端从 0.28 s 到 0.05 s。
- **内存是最直观的收益。** Node 每个进程至少要 70–80 MB（V8 堆 + JIT），worker 一个终端一个进程，10 个终端就是近 900 MB；Rust 整套 69 MB。长期挂 20–30 个终端的机器上这是 1.5–2 GB 的差别。
- **空闲不再耗电。** TS 的 10 个 worker 空闲时每 10 s 合计 160 ms CPU（定时器 + GC），Rust 测不出（`ps` 分辩率 10 ms）。
- **大块输出** 受 macOS PTY 1024 字节缓冲限制，两边墙钟差距 1.3×，但 Rust 少用 40% CPU；这部分的排查过程见 [archive/RUST_REWRITE_REPORT.md 第 4 节](archive/RUST_REWRITE_REPORT.md#4-大块输出排查与优化)。
- **run → wait_run 只快 2×**：这 19 ms 里大部分是 zsh 自己执行命令和 precmd 钩子的时间，daemon 那份已经接近为零。

## 3. 体积、依赖与安装

| | TS（pre-s2） | Rust（S2 后） |
|---|---|---|
| daemon/worker 运行时 | Node ≥ 22 + `node-pty`（C++ 原生模块，`npm ci` 时按当前 Node ABI 编译，换 Node 版本要重编）+ `@xterm/headless` | `termbridged` 7.2 MB + `termbridge-worker` 4.7 MB，静态链接，与 Node 版本无关 |
| `package.json` dependencies | 5（含 `node-pty`、`@xterm/headless`） | 3（`@modelcontextprotocol/server`、`smol-toml`、`zod`，全是 CLI/MCP 用） |
| `node_modules` | 121 MB（`node-pty` 占 62 MB） | 58 MB |
| `postinstall` 脚本 | 有（修 `spawn-helper` 执行位） | 无 |
| TS 产品代码 `apps/` + `packages/` | 18 671 行 / 76 文件 | 8 089 行 / 46 文件（CLI、MCP、客户端库） |
| 其中 `apps/daemon` + `apps/worker` | 7 268 行 | 0（已删除） |
| Rust 代码 `native/*/src` | 15 923 行 | 16 896 行（+973，多为迁入的单元测试） |
| Windows 专用代码 | 在主树 | 移入 `attic/`（1 056 行，不参与编译） |
| 安装产物 | `bin/` 包装脚本指向 `dist/*.js` | `libexec/termbridged` + `libexec/termbridge-worker` 复制到 `$TERMBRIDGE_HOME`，仓库移动后仍可用 |
| 构建 | `tsc` | `tsc` + `cargo build --release`（需要 Rust 工具链） |

安装时的两个具体变化：`termbridge install` 不再有"找不到原生二进制就退回 Node daemon"的分支，缺二进制直接报错并给出构建提示；LaunchAgent 的 `WorkingDirectory` 改为 `$TERMBRIDGE_HOME`，避开 `~/Desktop` 等受 TCC 保护目录下 `getcwd()` 被系统拦住的问题（第 5 节）。

## 4. 测试与质量

| 套件 | pre-s2 | S2 后 | 说明 |
|---|---|---|---|
| Rust `cargo test` | 49（common 8 / daemon 21 / worker 20） | **86**（10 / 45 / 31），0 失败 | 原 TS 白盒单测（状态机、registry 迁移、activity 游标、pump 背压、任务计划、worker 契约、环境清洗）逐条迁入 |
| `cargo clippy -D warnings` | 通过 | 通过 | |
| `tests/unit` | 232（231 通过 / 1 跳过） | **117 / 117** | 删掉只测 TS daemon/worker 内部的用例；剩下的测 CLI、MCP、协议、安装 |
| `tests/integration` | 110 | **103 / 103**（312 s） | 全部改为黑盒：只经 IPC socket、worker socket 和 `TERMBRIDGE_HOME` 里的文件观察；放弃 3 个只能靠注入内部对象复现的用例，Windows 用例移入 `attic/` |
| `tests/conformance` | 15 | **14 / 14** | 删 TS↔Rust 切换用例（不再有 TS daemon） |
| API 形状对比 `parity.ts` | 81 步 | **81 步，0 差异** | 以 TS daemon 的响应为金样，键顺序、JSON 类型、`ok/code/status` 全部一致；Rust 新增的 `config_updates`、`retention`、`attach_clients` 三个诊断字段在允许列表里 |
| `tsc --noEmit` | 通过 | 通过 | |

迁移明细（每个删掉的 TS 用例对应哪个 Rust 测试、哪些用例被放弃及原因）见 [tests/MIGRATION.md](../tests/MIGRATION.md)。

### 这轮对照顺带修掉的问题

对照测试反复跑的过程中暴露了三个之前没被发现的问题，都在 Rust 侧修了并加了测试：

1. **Ctrl+C 紧跟输入的竞态。** 软停止时 worker 把 `^C` 字节紧跟在刚输入的命令后面写入 PTY，zsh 还在读那一行时收到 INTR，tty 驱动清掉未读输入，zsh 的行编辑器不再重画提示符，后续 `terminal.run` 报 `RUN_NOT_READY`。集成测试约一半概率失败。现在 `^C` 按最近一次输入的长度等待 25–200 ms 再写（`worker.rs` `ctrl_c_settle_ms`），相同测试连续通过。
2. **LaunchAgent 下 daemon 首个请求卡死。** daemon 在 `~/Desktop` 下的仓库目录启动时，每个请求都调 `getcwd()`，macOS TCC 会为受保护目录弹授权，launchd 下没有人点，请求永久挂起。现在启动时取一次工作目录并缓存（`daemon.rs` `startup_cwd`），LaunchAgent 的工作目录也改到 `$TERMBRIDGE_HOME`。
3. **worker 启动时误删同伴的 socket**（Phase 1 期间发现）：两个 worker 同时启动，一个在 `bind` 与 `listen` 之间被另一个探测到 `ECONNREFUSED` 就当成死 socket 删掉。现在要求同一 inode 上相隔 150 ms 两次拒绝才删，有单元测试钉住。

## 5. 已知差异与尾延迟

- **send → wait 的 p95。** Rust p50 0.64 ms（TS 2.3 ms），但 40 个样本里约 4 个落在 26 ms。原因：worker 对 `terminal.seq` 通知限速 25 ms 一次（TS 同样限速），Rust 因为落盘快，命令回显和命令输出常常成为两个独立的持久化事件，第二个被推到 25 ms 窗口末尾；TS 的落盘慢，两者通常合并成一个事件，反而没有这条尾巴。这是限速策略的固有性质而非 bug，可以改成允许每窗口 2–3 次突发来消掉（未改，见文末建议）。
- **attach 推流 gap。** 20 MiB 洪泛时 Rust 三轮里有一轮出现 3 个 `terminal.gap`。gap 是 Phase 1 加的显式信号：worker 在 daemon 落后时跳过的通知不再静默丢失，客户端可按 seq 补读；三轮推流收到的字节数都是完整的 20.4 MB。
- **Windows。** TS 版含 ConPTY 与 Windows 登录任务，Rust 版不含；相关包与测试在 `attic/`，安装时 Windows 自启动报告为跳过。见 [attic/README.md](../attic/README.md)。
- **单元测试总耗时** 从 8 s 变成 43 s，全部来自 `macos-platform.test.ts` 里一个调用 `tmutil`/`mdutil` 的用例（本次 38 s，基线 4 s），是系统命令本身的耗时波动，与改动无关。

## 6. 复现方法

```bash
# 1. 准备 TS 端（一次性）
git worktree add /tmp/tb-pre-s2 pre-s2
(cd /tmp/tb-pre-s2 && npm ci && npx tsc && chmod +x node_modules/node-pty/prebuilds/*/spawn-helper)

# 2. 构建 Rust 端
npm run build:native

# 3. 交替跑三轮
for i in 1 2 3; do
  npx tsx scripts/bench-daemon.ts --label typescript --root /tmp/tb-pre-s2 > /tmp/ts-$i.json
  npx tsx scripts/bench-daemon.ts --label rust --bin native/target/release/termbridged > /tmp/rust-$i.json
done
npx tsx scripts/bench-daemon.ts --report /tmp/ts-1.json /tmp/rust-1.json   # 单轮对比表

# 4. 质量门
cargo test --workspace --manifest-path native/Cargo.toml
npm run lint:native && npm test && npm run test:integration && npm run test:conformance && npm run test:parity
```

## 建议的后续

- `terminal.seq` 限速改为小突发（每 25 ms 允许 2–3 次），消掉 send → wait 的 26 ms 尾延迟；改动在 `native/worker/src/worker.rs` `note_seq`，需回归 `bench-daemon` 与 `command-runs` 集成测试。
- 长期运行的 LaunchAgent 上观察 24 h 的 RSS 曲线，确认 Rust daemon 没有缓慢增长。
