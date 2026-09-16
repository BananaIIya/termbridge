# LOOP_FINDINGS — 方向 1/19：功能正确性与业务流程

日期：2026-09-11  
范围：本仓库 macOS 实机（忽略 Windows）。验证用隔离 `TERMBRIDGE_HOME`，未动用户本机 daemon（pid 13016）。  
方法：CLI + MCP 真启 daemon/worker，不是只读代码。脚本：`review-artifacts/loop-verify.mts`。末轮 **100/100 PASS**。

## 怎么验证的

隔离 home 下用 `tsx` 调 CLI（`--import` 绝对路径，避免 project cwd 解析不到 tsx），覆盖：

- (a) CLI 子命令、MCP 工具、config.json（`max_total` / `default_cols` / `allowed_roots` / `allowed_shells` / `--keep-awake`）
- (b) `tb1:` 游标、seq、search `count === hits.length`、events 时间戳、`created_at` / `last_output_at`
- (c) create → send → read → stop --force → delete
- (d) 空项目、已有终端、claim 取消、同名修改/复用
- (e) 无终端就 send/stop/delete/read、错 generation、EXITED 后再 send
- (f) 同名 create、重复 stop/delete、`operation_id` 去重与冲突
- (g) RUNNING → DETACHED（detach）→ EXITED（force stop / sourced `exit`）→ LOST（kill worker）→ 同名 respawn generation+1 → delete 后新 id
- (h) 同一终端在 list / inspect / doctor / diagnostics 的 status、id、generation

MCP 用 `@modelcontextprotocol/client` 连本仓库 `apps/mcp-server/main.ts`（同一隔离 home）。

## 发现了什么（已修）

### 1. inspect/list 没有 `created_at`，且 `last_output_at` 可以早于创建时间

**现象：** 摘要类型没有 `created_at`。`created_at` 在 `waitForWorker` 之后才写入，首段 PTY 输出的 worker 时间戳更早，inspect 出现 `last_output_at < created_at`（实机差约 13ms）。

**修复：** 摘要带上 `created_at`；在 spawn 前打创建时间；inspect 写入 `last_output_at` 时 `Math.max(..., created_at)`。

**再验：** 实机 `b.timestamps` PASS；`tests/integration/daemon.test.ts` 增加序关系断言。

### 2. 写配置对正在跑的 daemon 不生效

**现象：** `SessionManager` 构造时拍死 `loadConfig()`。改 `config.json` 后不重启，`max_total` / `allowed_shells` 仍用旧值。另外 2s 内存缓存不看文件 mtime，别的进程改文件也要等过期。

**修复：** `SessionManager` 改为每次读 `loadConfig()`（仍有 2s 缓存）；缓存键含路径 + mtime，文件一变立即重载。

**再验：** 实机热更新 `allowed_shells=['bash']` 拒绝 zsh；`raising terminal.max_total on a live daemon...` 与 `tests/unit/config.test.ts` PASS。

### 3. EXITED 后再 send 误报 `WORKER_UNREACHABLE`

**现象：** 进程已退出，send 却说 worker 暂时不可达，像还能重试。

**修复：** `assertWrite` 对 EXITED → `TERMINAL_EXITED`，LOST → `STALE_REGISTRY`，并带 recreate recovery。`stop` 仍把这两种码当“已经停了”，重复 force stop 不挂。

**再验：** 实机 `e.send-after-exit` 得到 `TERMINAL_EXITED`；daemon 集成测试在 force stop 后 send 断言同一错误码。

### 4. MCP `terminal_stop` 文案撒谎

**现象：** 写着 “Send Ctrl+C, then force-kill after a grace period”，实际默认只发 Ctrl+C，shell 继续活着；只有 `force=true` 才杀 worker/PTY。CLI help 也没写 `--force`。

**修复：** MCP 改为说明 Ctrl+C vs `force=true`；CLI help 加上 `--force`；`terminal_wait` 写明无 cursor 时只等**新**输出，已在屏幕上的文本不会再匹配。

**再验：** 实机软停后仍 RUNNING/DETACHED；`force` 才到 EXITED。MCP 工具描述断言已加。

### 5. 命令跟踪测试在命令尚未 RUNNING 时就 Ctrl+C

**现象：** 全量 integration 下 `sleep 60` 有时还停在 `QUEUED`，软停进不了 COMPLETED。隔离复跑通过，是竞态。

**修复：** `tests/integration/command-runs.test.ts` 等到磁盘/registry 上的 run 进入 RUNNING 再发第二条和 Ctrl+C；`finish()` 同步 `readSavedRun`。

## 实机结论（修完后 100/100）

| 项 | 结论 |
|---|---|
| (a) 功能真实完成 | CLI/MCP 均打到 daemon/worker。无假数据占位。`--keep-awake` 会拉起 `caffeinate -w`。config 的 cols/rows、`max_total`、`allowed_roots`、`allowed_shells` 生效。 |
| (b) 结果正确 | inspect `next_cursor` = `tb1:<id>:<gen>:<latest_seq+1>`；从该 cursor read 为空；从 seq 1 read 含输出；send 后 seq 增加；search `count === hits.length`；`created_at ≤ last_output_at`。 |
| (c) 主流程 | create → send → read → force stop → delete 走通，list 中消失。 |
| (d) 分支 | 空项目 `NO_MANAGED_TERMINAL`；claim-prepare 可作废；第二次 prepare 换 token；假 token `CLAIM_INVALID`。 |
| (e) 跳步 | 无终端的 send/stop/delete/search 立刻失败；错 generation → `GENERATION_MISMATCH`；EXITED 后再 send → `TERMINAL_EXITED`。 |
| (f) 重复 | 运行中同名 create `reused=true` 不双开；重复 stop 不新开终端；重复 delete → `NOT_FOUND`；相同 `operation_id` 不重放，改命令 → `OPERATION_CONFLICT`。 |
| (g) 状态 | RUNNING；detach → DETACHED 且仍 CONNECTED；force stop / sourced `exit 7` → EXITED；kill worker → LOST；EXITED 后再 create 同名 → 同 id generation 2；delete 后再 create → 新 id generation 1。`run --command 'exit N'` **会结束交互 shell**（命令是 source 进当前 shell 的，这是既有设计，不是卡死）。 |
| (h) 跨视图 | RUNNING / EXITED / LOST 在 list、inspect、doctor、diagnostics 一致。 |

`wait` 无 cursor 时从当前末尾开始，已出现的 pattern 会 `WAIT_TIMEOUT`。这是实现语义，已写进 MCP/CLI 说明；要用已有输出请带 inspect 的 cursor。

## 改了什么

- `packages/protocol/index.ts` — `TerminalSummary.created_at`
- `apps/daemon/sessions.ts` — 创建时间、last_output_at 钳制、config getter、EXITED/LOST 写保护
- `packages/security/index.ts` — config 缓存按路径 + mtime 失效
- `apps/mcp-server/main.ts` — stop / wait 描述
- `apps/cli/main.ts` — `--force`、wait `--cursor`
- 测试：`daemon.test.ts`、`mcp.test.ts`、`terminal-limit-keep-logs.test.ts`、`command-runs.test.ts`、`tests/unit/config.test.ts`
- 实机脚本：`review-artifacts/loop-verify.mts`

未 git commit，未 checkout / reset / stash。

## 测试结果（方向 1/19）

```
npm run build              OK  (tsc -p tsconfig.json)
npm test                   OK  173 pass / 0 fail
npm run test:integration   OK  78 pass / 0 fail  (~151s)
live loop-verify.mts       OK  100 pass / 0 fail
```

---

# LOOP_FINDINGS — 方向 2/19：输入、边界条件与输出

日期：2026-09-11  
范围：本仓库 macOS 实机。隔离 `TERMBRIDGE_HOME`，未动用户 daemon。  
方法：CLI + IPC 真启 daemon/worker；损坏文件直接打 OutputStore / Registry / `readTerminalExit`。脚本：`review-artifacts/loop-verify-2.mts`。末轮 **68/68 PASS**。

## 怎么验证的

- (a) 空输入：CLI 缺 `--name`/`--cursor`/`--query`/`--text`；IPC `name=''`、全空格名、空 command、空 run、空 send、空 search
- (b) 长度：1 字符名、65 字符名、run/send 正好 65536 字节、65537 字节
- (c) 数值：cols/rows 0/负/小数/1e9；generation 0/负；max_bytes 0/1/上限/上限+1；max_hits/limit/timeout_ms 同类
- (d) 中文、emoji、引号、反斜杠、ANSI、换行、NUL；search/read/export
- (e) `created_at` 为 epoch ms；`max_age_days` 0 与负数
- (f) 截断 tblog、超大单条 record、缺失/半写 `exit.json`、损坏 sqlite
- (g) `max_bytes=1` 打在「你」的字节偏移上；4 字节分页重组 UTF-8

## 发现了什么（已修）

### 1. IPC `search query=""` 会命中每一行

`"".includes("")` 为真，空查询返回全部 hits。CLI 因空字符串 falsy 进不了 daemon，MCP/IPC 可以。

**修复：** daemon 与 history 一样拒绝空查询（最长 4096）；MCP `query.min(1).max(4096)`。

### 2. `send` 没有长度/NUL/空串校验

`text=''` + `submit=false` 静默成功；`NUL` 原样写入 PTY（C 层可能截断）；65537 字节照写。run 已有 64KiB/NUL 限制，send 没有。

**修复：** `invalidInputText()`；空串仅在 `submit=true`（单独 Enter）允许；NUL 与 `>65536` 字节 → `INVALID_ARGUMENT`。daemon 与 worker 双检。

### 3. `max_age_days=0/-n` 会立刻清日志

`loadConfig` 不钳制 age；`saveConfig` 还把未消毒对象放进 2s 缓存，改完立刻 `loadConfig()` 仍看到 0。

**修复：** age 钳到 `[1, 3650]`，非法则回默认 2；`saveConfig` 清缓存，强制再读并消毒。

### 4. delete 强制 generation 导致缺参即失败

IPC 省略 generation 变成 `NaN` 后直接 `INVALID_ARGUMENT`，既有集成测试和「只给 id」的删除都挂。

**修复：** 省略 generation 删除当前记录；显式 0/负数拒绝；过期 generation → `GENERATION_MISMATCH`。

## 实机结论（修完后 68/68）

| 项 | 结论 |
|---|---|
| (a) 空输入 | CLI 缺参非 0 退出。IPC 空名/空格名 `INVALID_NAME`。空 run `INVALID_ARGUMENT`。空 send+submit=false 拒绝；submit=true 当 Enter。空 search 拒绝。省略 cwd 落到 project_root（macOS `/var` vs `/private/var` 为同一路径）。空 create command 当无初始命令。 |
| (b) 长度 | 名 >64 `INVALID_NAME`（不截断）。run/send **65536 接受、65537 拒绝**，不截断执行。 |
| (c) 数值 | cols/rows 0/负 → 钳到 20×5；小数取整；1e9 → 400×120，不崩、不分配巨型 PTY。generation 0/负 → `GENERATION_MISMATCH`。read `max_bytes=0` 钳到 1 并可能 truncated；上限+1 钳到 MAX。search/runs 超限钳到 cap。wait `timeout_ms=0` 立刻 `WAIT_TIMEOUT`；60000 被封顶。 |
| (d) 特殊字符 | 中文/emoji inspect、read、search、history export 均保留，无 U+FFFD。ANSI 在 format=ansi 中保留。NUL 拒绝。 |
| (e) 时间 | `created_at` 为 epoch ms，与时区无关。`max_age_days=0/-3` 钳到默认 2，避免立刻扫光日志。 |
| (f) 文件 | 截断 tblog 不抛（gap/部分事件）。单条 >32MiB 拒绝。缺/半写 `exit.json` 返回 null。损坏 sqlite 抛带 message 的 Error，不是 segfault。 |
| (g) 输出完整性 | 指向「你」的 byteOffset 游标 + `max_bytes=1` → `READ_LIMIT_TOO_SMALL` 且 `required_bytes>=3`。4 字节分页可拼回「你好」且无替换字符。 |

数值 0 多数走 **钳制**（cols 0→20，max_hits 0→1），不是拒绝；长度越界是 **拒绝**。

## 改了什么

- `packages/protocol/index.ts` — `MAX_INPUT_BYTES`、`invalidInputText`
- `apps/daemon/sessions.ts` — send/search 校验；delete generation 可选
- `apps/worker/main.ts` — applySend 同样校验
- `apps/mcp-server/main.ts` — send/search schema；delete generation 可选
- `apps/cli/main.ts` — delete `--generation` 可选
- `apps/daemon/ipc.ts` — delete 省略 generation 不再变成 NaN
- `packages/security/index.ts` — `max_age_days` 钳制；saveConfig 清缓存；`cwdInProject` 识别盘符路径；`atomicWriteFileSync` 接受 Buffer
- `packages/codex-app-server/filter.ts` / `service.ts` — 同树路径；显式 thread id 允许无 cwd
- 测试：`protocol.test.ts`、`config.test.ts`、`daemon.test.ts`、`session-transcript.test.ts`
- 实机脚本：`review-artifacts/loop-verify-2.mts`

未 git commit，未 checkout / reset / stash。

## 测试结果（方向 2/19，上一轮）

```
npm run build              OK  (tsc -p tsconfig.json)
npm test                   OK  175 pass / 0 fail
npm run test:integration   OK  79 pass / 0 fail  (~153s)
live loop-verify-2.mts     OK  68 pass / 0 fail
```

---

# LOOP_FINDINGS — 方向 2/19 补验：输入、边界条件与输出

日期：2026-09-11（compaction 后续跑，不靠上一轮口头结论）  
范围：本仓库 macOS 实机。隔离 `TERMBRIDGE_HOME`，未动用户 daemon。  
方法：`review-artifacts/loop-verify-2.mts`（CLI/IPC/MCP + 损坏文件）、`review-artifacts/loop-verify-2-probes.mts`（UTF-8 跨记录/跨 segment、TZ=UTC 与 Pacific/Kiritimati 的 retention）。

## 本轮新发现（已修）

### 5. 搜索在 tblog 记录分片处切坏 UTF-8

**现象：** 把「你」（`e4 bd a0`）拆成两条 record 写入后，`search({ query: "你好" })` 命中 0。`searchLines` 对每条 `event.bytes.toString("utf8")` 再拼接，半个码点变成 U+FFFD，查询对不上。跨 segment 文件同样失败。`read` 先 `Buffer.concat` 再解码，所以 read 是好的。

**修复：** `searchLines` 把记录末尾不完整的 UTF-8 字节 carry 到下一条再解码；超长行窗口按 UTF-16 安全边界切，避免拆开 surrogate。

**再验：** 探针 `d.search-utf8-split-records` / `d.search-utf8-across-segments` PASS；`tests/unit/output-store.test.ts` 新增「search reconstructs UTF-8 split across records and segment files」。

### 6. `history_read` 按条 `toString().join` 插入 U+FFFD，且不报 `READ_LIMIT_TOO_SMALL`

**现象：** 同一条拆开的「你好」，naive 的 `events.map(e => e.bytes.toString("utf8")).join("")` 得到 `��好`。`history_read` 走这条路径。`max_bytes=1` 打在「你」上时，live `terminal.read` 返回 `READ_LIMIT_TOO_SMALL` + `required_bytes`，`history_read` 却 `ok` 且空 content。

**修复：** `history_read` 与 live read 一样：先 concat 再 UTF-8 解码；`requiredBytes` 时 `READ_LIMIT_TOO_SMALL` 并带 `required_bytes` 与 `tbh1:` 游标。

**再验：** 实机 `g.history-read-unicode`、`g.history-read-limit-too-small` PASS；`tests/integration/extensions.test.ts` 对「中文」断言无 U+FFFD，且 `max_bytes=1` 得到 `READ_LIMIT_TOO_SMALL`、`required_bytes>=3`。

### 7. CLI/IPC 省略 delete generation 仍失败

**现象：** 集成测试 `cli(["delete", "--id", id])` 报 `delete requires --generation with a positive integer from inspect`。IPC 把缺省 generation 变成 `NaN`，daemon 一律 `INVALID_ARGUMENT`。连带 `max_total=1` 的后续测试因终端没删掉而 `TERMINAL_LIMIT`。F22 仍要求显式 `NaN` → `INVALID_ARGUMENT`、过期 generation → `GENERATION_MISMATCH`。

**修复：** 省略 generation 删除当前记录；显式 0 / 负数 / NaN 拒绝；过期 generation `GENERATION_MISMATCH`。CLI `--generation` 可选；MCP `generation` 可选。

**再验：** `review-fixes.test.ts` 两条、`F22 missing or stale delete generations...`、全量 integration 86/86。

## 清单实跑结论（补验后）

| 项 | 结论 |
|---|---|
| (a) 空输入 | CLI 缺 `--name`/`--cursor`/`--query`/`--text` 非 0 退出。IPC 空名/空格名 `INVALID_NAME`。空 run `INVALID_ARGUMENT`。空 send+`submit=false` 拒绝；`submit=true` 当 Enter。空 search 拒绝。MCP 空 query/command 被 schema 拒绝（非 JSON 的 validation error）；空 name/空 send+submit=false `ok:false`。省略 cwd 落到 project_root。 |
| (b) 长度 | 名 >64 `INVALID_NAME`。run/send **65536 接受、65537 拒绝**，不截断执行。 |
| (c) 数值 | cols/rows 0 → **20×5**；负值钳到最小；小数取整；1e9 → 400×120。resize 0×0 → 20×5。generation 0/负 → `GENERATION_MISMATCH` 或 CLI 拒绝。read `max_bytes=0` 钳到 1。search `max_hits=0` 钳到 1。wait `timeout_ms=0` 立刻 `WAIT_TIMEOUT`。数值 0 多数 **钳制**，长度越界 **拒绝**。 |
| (d) 特殊字符 | 中文/emoji inspect、read、search、history export 保留，无 U+FFFD。ANSI 在 format=ansi 中保留。NUL 拒绝。跨 record/segment 的 UTF-8 搜索与 read 可拼回「你好」。 |
| (e) 时间 | `created_at`/`last_output_at` 为 epoch ms，UTC ISO 在 TZ=UTC / Pacific/Kiritimati / America/Los_Angeles 下相同。retention 按 `max_age_days * 24h` 流逝毫秒，不是本地日历日；过期 segment 在 UTC+14 与 UTC 同样被扫掉。`max_age_days=0/-n` 钳到默认 2。 |
| (f) 文件 | 截断 tblog 不抛。单条 >32MiB 拒绝。缺/半写 `exit.json` 返回 null。损坏 sqlite 抛带 message 的 Error。 |
| (g) 输出完整性 | live read 与 history_read：指向 CJK 的 byteOffset + `max_bytes=1` → `READ_LIMIT_TOO_SMALL` 且 `required_bytes>=3`。4 字节分页可拼回「你好」。 |

## 本轮改了什么

- `packages/output-store/index.ts` — 搜索跨记录 UTF-8 carry；超长行 UTF-16 安全切窗
- `apps/daemon/features.ts` — `history_read` concat 解码 + `READ_LIMIT_TOO_SMALL`
- `apps/daemon/sessions.ts` / `ipc.ts` — delete 省略 generation 删当前记录
- `apps/cli/main.ts` — delete `--generation` 可选
- `apps/mcp-server/main.ts` — delete `generation` 可选
- 测试：`tests/unit/output-store.test.ts`、`tests/integration/extensions.test.ts`
- 实机脚本：`review-artifacts/loop-verify-2.mts`、`review-artifacts/loop-verify-2-probes.mts`

未 git commit，未 checkout / reset / stash。

## 测试结果（方向 2/19，本轮）

```
npm run build              OK  (tsc -p tsconfig.json)
npm test                   OK  197 pass / 0 fail / 1 skip
npm run test:integration   OK  86 pass / 0 fail  (~164s)
live loop-verify-2.mts     OK  76 pass / 0 fail
live loop-verify-2-probes  OK  9 pass / 0 fail
```

---

# LOOP_FINDINGS — 方向 3/19：界面与交互细节

日期：2026-09-11  
范围：本仓库 macOS 实机。本项目没有浏览器前端；界面 = CLI JSON、`termbridge attach` TUI、`termbridge ui` 页面、MCP 返回给模型的 JSON 文本。  
隔离 `TERMBRIDGE_HOME`，未动用户 daemon。脚本：`review-artifacts/loop-verify-3.mts`。末轮 **59/59 PASS**。

## 怎么验证的

- CLI + IPC 真启 daemon/worker：create/send/stop/delete/lease 的返回值对照随后 inspect/list/磁盘
- 无 TTY 的 attach、node-pty 40×12 attach 往返
- `termbridge ui` 起本地 HTTP，curl `/` 与 `/status.json`
- MCP `@modelcontextprotocol/client` 连本仓库 `apps/mcp-server/main.ts`
- EXITED / LOST（杀 worker）/ DELETED / 租约冲突 / keep_logs

## 发现了什么（已修）

### 1. force stop 与 soft stop 都报 `Stop requested`

**现象：** `terminal.stop` 默认只发 Ctrl+C，shell 仍 RUNNING；`force=true` 才杀 worker/PTY。两条路径的 `message` 都是 `Stop requested`。调用方（尤其模型）会以为已经停掉。实机：soft 后 status 仍 RUNNING；force 后才 EXITED。

**修复：** soft → `Sent Ctrl+C to the foreground job. The shell is still running. Pass force=true to kill the worker.`（`force: false`）。force → `Killed the worker and PTY.`（`force: true`）。CLI help Notes 同步说明。

**再验：** 实机 `a.soft-stop-message-honest`、`a.force-stop-message`、`d.soft-stop-shell-alive`、`d.force-stop-exits` PASS；`tests/integration/daemon.test.ts` 断言 force 文案含 kill/PTY/worker。

### 2. EXITED 终端仍能 `lease` 成功

**现象：** force stop 之后 `terminal.lease` 仍 `ok` + `Lease acquired`。send/resize 已拒绝 `TERMINAL_EXITED`，lease 漏检。等于给已死进程发写锁。

**修复：** `acquireLease` 对 EXITED → `TERMINAL_EXITED`，LOST → `STALE_REGISTRY`；force stop 时清掉该 id 的 lease。

**再验：** 实机 `e.lease-on-exited` PASS；daemon 集成测试在 force stop 后 lease 断言同一错误码。

### 3. 危险操作说明不够、delete generation 又变回必填

**现象：** CLI help 只写 `stop --force` / `uninstall --purge` / `delete --keep-logs`，没说默认 Ctrl+C、purge 删本地状态、delete 会停掉正在跑的终端。工作区里 delete 还曾强制 `--generation`，`cli(["delete", "--id", id])` 会失败。

**修复：** help 增加 Notes；delete 省略 generation 删当前记录（显式 0/NaN 拒绝，过期 generation `GENERATION_MISMATCH`）；MCP `generation` 可选。

**再验：** 实机 `g.cli-help-*`、`g.keep-logs-*`、`d.delete-running-actually-gone` PASS；F22 与 review-fixes CLI delete 仍绿。

## 实机结论（修完后 59/59）

| 项 | 结论 |
|---|---|
| (a) 操作反馈 | create 立即给 id+RUNNING+list 可见。send `Input written` 且标记出现在 PTY。resize 回实际 cols/rows。lease 回 holder/until。soft/force stop 文案与动作一致。delete 带回 `logs_retained`。 |
| (b) 加载状态 | create 后立刻 inspect：`NO_OUTPUT_YET`（终端在跑但还没输出）或已有 screen。wait 无匹配 → 约 400ms 内 `WAIT_TIMEOUT`+message。attach 无 TTY → 退出码 2 并说明需要 interactive TTY。 |
| (c) 空状态 | 空 list/inspect/search：`NO_MANAGED_TERMINAL`，中文说明 + recoveries（create / claim / 用内置 exec）。search 无命中：`ok` + `No matches` + count 0。history 未知 id：`NOT_FOUND`。diagnostics 空项目仍返回 `terminals: []`。doctor 有结构化 findings。MCP 空项目同样带下一步文案。CLI 空 inspect 退出码 1（有意：没有对象可看），JSON 仍完整。 |
| (d) 成功=做成 | send ok ⇒ 输出里有标记。soft stop ok ⇒ shell **仍在**。force stop ok ⇒ EXITED。delete ok ⇒ list 消失且默认删掉 log 目录。没有发现「报成功但没做成」的残留（修完 stop 文案之后）。 |
| (e) 不可操作 | EXITED：send/resize/lease → `TERMINAL_EXITED`；重复 force stop 不挂。LOST：send → `STALE_REGISTRY`/`WORKER_UNREACHABLE`。DELETED：send → `NOT_FOUND`。他人租约：send/resize → `CONTROL_CONFLICT`。 |
| (f) 输入不重放 | 租约冲突的 request send 和 attach 风格 notify send 都不进 PTY；notify 发 `terminal.input_rejected`。attach 在 control lost 时清空 `pending`，不事后重放。 |
| (g) 危险操作 | delete **会**停掉正在跑的终端（无交互确认；CLI/MCP 文案已写明）。`--keep-logs` 删 registry 但留 log 目录，与 message 一致。uninstall `--purge`/`--force` 在 help Notes 里说明。MCP stop/delete 描述区分 Ctrl+C vs force、keep_logs。 |
| (h) 可读性 | inspect plain 去掉 ANSI，screen/ansi read 仍有 `RED-UI`。200 字符行无 U+FFFD。resize 40×10 后 inspect screen 一致。ui HTML 有 Connecting / No terminals / No history；`/status.json` 打到 daemon。attach TUI 40×12 有 Attached banner，键入经 PTY 可见。 |

## 改了什么

- `apps/daemon/sessions.ts` — stop 文案分 soft/force；lease 拒绝 EXITED/LOST；delete generation 可选
- `apps/daemon/ipc.ts` — delete 省略 generation 不再变成 NaN
- `apps/cli/main.ts` — delete `--generation` 可选；help Notes（Ctrl+C / purge / keep-logs）
- `apps/mcp-server/main.ts` — delete generation 可选
- 测试：`tests/integration/daemon.test.ts`（force 文案、EXITED 后 lease）
- 实机脚本：`review-artifacts/loop-verify-3.mts`

未 git commit，未 checkout / reset / stash。

## 测试结果（方向 3/19）

```
npm run build              OK  (tsc -p tsconfig.json)
npm test                   OK  201 pass / 0 fail / 1 skip
npm run test:integration   OK  87 pass / 0 fail  (~172s)
live loop-verify-3.mts     OK  59 pass / 0 fail
```

---

# LOOP_FINDINGS — 方向 4/19：运行稳定性与资源占用

日期：2026-09-11  
范围：本仓库 macOS 实机。隔离 `TERMBRIDGE_HOME`，未动用户 daemon。  
方法：`ps -o rss,time,%cpu`、`lsof -nP`、`Date.now()` 延迟、目录字节数。脚本：`review-artifacts/loop-verify-4.mts`、`loop-verify-4-stuck.mts`。末轮主脚本 **27/27 PASS**。

## 怎么验证的

- 8s 空闲窗口：用 `ps time=` 差值 / 墙钟 算 CPU%（不是 process-lifetime `%cpu`）
- 3 个 worker 周期性 send/inspect 18 轮，记录 inspect/send ms 与 daemon RSS
- 16 轮 create/stop/delete；12 轮 attach/detach；25 轮 inspect/read/search；前后 `lsof` 计数
- force-stop 后 `fs.existsSync(worker.pipe)`；`max_disk_mb_total=2` 后灌输出；`maxAgeMs=30` 扫 segment；写 diagnostics 直到旋转
- 损坏一条 tblog、>64KiB send、SIGSTOP 一个 worker 同时第二条连接 inspect 另一个
- worker `kill -9` → LOST → 同名 recreate；daemon `kill -9` → `daemon start` 再 list/inspect

## 发现了什么（已修）

### 1. 卡死的 worker 会把 inspect 拖到客户端超时，而不是立刻回 checkpoint

**现象（修前数字）：** SIGSTOP worker A 后，同一条连接上 inspect A 要等满客户端 6s 才 `DAEMON_UNAVAILABLE`。原因：inspect 默认 worker RPC 20s，失败后还 `await handleConnectionLost`（reconnect 再 4s）并可能重试。第二条连接 inspect B 仍 4–6ms，daemon 事件循环没死，但卡住的那次调用体验很差。

**修复：** inspect worker RPC 超时 4s；失败后 **不等** reconnect，立刻用 checkpoint/disk 返回；reconnect 交给 heartbeat。空闲时 FeatureService 对 worker 的 diagnostics RPC 从每 500ms 改为无 pending run 时每 5s，并删掉已不在 live 集合里的 `storageStates`。

**再验：** 修后并行探针 `otherMs=4`、`stuckMs=4011`、`stuckOk=true`（回 last screen，不再 6s `DAEMON_UNAVAILABLE`）。

## 实测数字（修完后）

| 项 | 数字 |
|---|---|
| (a) 稳定性 | inspect 前 3 轮均 4.0ms，后 3 轮 3.7ms。daemon RSS 77733→79467 KB（18 轮流量，约 +1.7MB，非指数爬升） |
| (b) 泄漏 | 16× create/delete：RSS 79568→**76544** KB（Δ −3024）。12× attach/detach：+336 KB。25× inspect/read/search：+976 KB |
| (c) 空闲 CPU | 无终端 8s：daemon **0.12%**（Δcpu 0.01s）。3 个空闲 worker 8s：daemon **0.37%**，worker **0.75–1.0%** |
| (d) 句柄 | churn 前后 lsof **204→204**（unix 11、pipe 16、log FD 3）。force-stop 后 worker `.sock` `exists=false`，meta json 删除 |
| (e) 后台任务 | heartbeat 3s / retention 60s / checkpoint 按需，均 `unref`。idle diagnostics 改为 5s。删终端后 socket/meta 清掉 |
| (f) 存储 | `max_disk_mb_total=2` 生效。flood 日志 84743 B。`maxAgeMs=30` 后 `diskBytes=0`。diagnostics 旋转：`.1`=1049445 B，当前=249922 B（&lt;1 MiB）。state 628KB→4.2MB |
| (g) 隔离 | 损坏 tblog：另一终端 inspect 仍 ok。超大 send：`INVALID_ARGUMENT`，他端 RUNNING。SIGSTOP：他端 inspect **4ms** |
| (h) 重启 | worker kill -9 → `LOST`/`STALE_REGISTRY`，同名 create generation **2**。daemon kill -9：pid 52982→53349，list 4 个 **RUNNING**，inspect+send 可用 |

## 改了什么

- `apps/daemon/sessions.ts` — inspect 4s 超时；失败回 checkpoint，不阻塞 reconnect
- `apps/daemon/features.ts` — 无 pending run 时 diagnostics 5s 一次；`storageStates` 随 live 集合回收
- 实机脚本：`review-artifacts/loop-verify-4.mts`、`loop-verify-4-stuck.mts`

未 git commit，未 checkout / reset / stash。

## 测试结果（方向 4/19）

```
npm run build              OK  (tsc -p tsconfig.json)
npm test                   OK  201 pass / 0 fail / 1 skip
npm run test:integration   OK  87 pass / 0 fail  (~171s)
live loop-verify-4.mts     OK  27 pass / 0 fail
stuck isolation probe      otherMs=4 stuckMs=4011 stuckOk=true
```

---

# LOOP_FINDINGS — 方向 5/19：错误处理、回退与恢复

日期：2026-09-11  
范围：本仓库 macOS 实机。隔离 `TERMBRIDGE_HOME`。  
方法：真实注入（SIGSTOP/SIGKILL、chmod 000、operation_id 重放、launchd starts.json、daemon kill -9）。脚本：`review-artifacts/loop-verify-5.mts`。末轮 **36/36 PASS**。

## 怎么验证的

- 计时：`wait` 400ms、`waitForWorker(600)`、IPC 连死 daemon、frozen inspect、CLI 重启 daemon
- 分类：NOT_FOUND / INVALID_ARGUMENT / AUTH_SCOPE_DENIED / PATH_NOT_ALLOWED / CONTROL_CONFLICT / TERMINAL_EXITED / STALE_REGISTRY / OPERATION_CONFLICT
- 幂等：同一 `operation_id` 重放；worker SIGKILL 后 send
- 回退：SIGSTOP worker 后 inspect 的 `ok/code/reachable/connectivity/screen_stale` 与 checkpoint 文本
- 恢复：SIGCONT、chmod 700、daemon kill -9 后 CLI list、runs、history、exit.json

## 发现了什么（已修）

### 1. worker 冻结时 inspect 回落磁盘仍报 `ok + CONNECTED`

**现象（修前）：** SIGSTOP worker 后 inspect **4010ms** 返回 `ok: true, code: OK, reachable: true, connectivity: CONNECTED, screen_stale: true`，screen/recent 来自 checkpoint。调用方会当成实时会话。`screen_stale` 只表示 seq 落后，不能说明 worker 已不可达。

**修复：** 只有 worker inspect **成功** 才 `usedWorker`/`reachable`。否则走磁盘回落并 `failResult(WORKER_UNREACHABLE)`，`connectivity: UNREACHABLE`。CLI inspect 对带 terminal 的 `WORKER_UNREACHABLE` 退出码 0（可读尾）。shutdown 确认进程退出的等待从 500ms 提到 1500ms（全量 suite 下 F05 曾因 worker 未退出而红）。

**再验：** 修后 `ok: false, code: WORKER_UNREACHABLE, reachable: false, connectivity: UNREACHABLE, screen_stale: true`，recent 仍含 marker。SIGCONT 后重新 CONNECTED 且 send 成功。

## 清单实跑结论

| 项 | 结论 |
|---|---|
| (a) 超时 | `wait` 400ms → 实测 WAIT_TIMEOUT。`waitForWorker(600)` **600ms 级**失败。`snapshotWithin(30)` &lt;200ms。死 daemon IPC **3ms** ECONNREFUSED。frozen inspect **~4s** 封顶。`wait` 上限 30s，handshake 20s，ensureDaemon 2s+10s。未见无限等待。 |
| (b) 分类 | NOT_FOUND、INVALID_ARGUMENT、AUTH_SCOPE_DENIED、PATH_NOT_ALLOWED、CONTROL_CONFLICT、TERMINAL_EXITED、WORKER_UNREACHABLE、STALE_REGISTRY、OPERATION_CONFLICT 各不相同。 |
| (c) 重试 | 活 daemon 上 `ensureReady` **0ms**。EXITED/LOST/STALE 立即失败，不应盲重试。WORKER_UNREACHABLE 可重试；INPUT_UNCONFIRMED 禁止重放。 |
| (d) 次数/间隔 | OutputPump 间隙实测 **252 / 503 / 1001 ms**（250 加倍）。launchd 6 次/60s：`maybeStopCrashLoop` **163ms 退出 0**。 |
| (e) 重复执行 | 同一 operation_id 重放：run_id 相同，marker 计数不变。不同 command → OPERATION_CONFLICT。成功 send 不是 UNCONFIRMED。worker 死后 send 非 ok。 |
| (f) 部分成功 | `keep_logs` 删 registry、留 log、`logs_retained: true`。非法名 create 在 spawn 前失败。 |
| (g) 备用 | 死 daemon IPC 立即失败。CLI list 在 kill -9 后 **262ms** 拉起新 daemon。frozen inspect 仍带回 checkpoint 文本。daemon 断线期间 `exit 3` 的 exit.json 在重启后为 EXITED。 |
| (h) 回落可信 | 修后：**WORKER_UNREACHABLE + UNREACHABLE + screen_stale**，不是 CONNECTED。 |
| (i) 故障结束 | SIGCONT → CONNECTED 且 `THAWED` 进 PTY。chmod 000→700 后新输出可 inspect。 |
| (j) 用户工作 | daemon kill -9 后：command run `exit_code: 3` 仍在；history 有 `PERSIST-RUN`；exit.json `termination_reason: exit`。 |

## 改了什么

- `apps/daemon/sessions.ts` — inspect 仅在 worker 成功时标 CONNECTED；shutdown 确认等待 1500ms
- `apps/cli/result.ts` / `tests/unit/review-client.test.ts` — inspect 的 WORKER_UNREACHABLE 视为可读
- 实机脚本：`review-artifacts/loop-verify-5.mts`

未 git commit，未 checkout / reset / stash。

## 测试结果（方向 5/19）

```
npm run build              OK  (tsc -p tsconfig.json)
npm test                   OK  201 pass / 0 fail / 1 skip
npm run test:integration   OK  87 pass / 0 fail  (~173s)
live loop-verify-5.mts     OK  36 pass / 0 fail
```

---

# LOOP_FINDINGS — 方向 6/19：前端运行速度

日期：2026-09-11  
范围：本仓库 macOS 实机。无浏览器前端；测 CLI（dist）、attach TUI、`termbridge ui`、MCP、IPC。隔离 `TERMBRIDGE_HOME`。  
方法：`performance.now()` 多次采样，中位数 / P95。脚本：`review-artifacts/loop-verify-6.mts`。末轮 **29/29 PASS**。

## 发现了什么（已优化）

### inspect 对 `recentText` 扫两遍，daemon 再 `stripAnsi` 一遍

**现象：** worker `inspect` 调用 `store.recentText(8KiB)` 两次，第二次只为 `stripAnsi`。4k 行灌入后 inspect 中位 **1.47ms**（小屏 0.22ms 的 ~6.7 倍）。

**修复：** 只扫一次 tail，worker 带上 `recent_output_plain`；daemon 热路径不再重复 `stripAnsi`。

**再验：** 同样 4k 行场景 inspect 中位 **1.15ms**（P95 2.77→2.38）。约 **22%**。

## 实测毫秒（优化后，除非注明「优化前」）

| 项 | 中位 | P95 | n | 说明 |
|---|---:|---:|---:|---|
| (a) CLI list **ensureDaemon miss** | **230** | 233 | 5 | 每次先 `daemon stop`，含拉起 daemon |
| (a) CLI list **hit** (dist) | **38.9** | 40.1 | 11 | Node 进程启动占绝大部分 |
| (a) CLI inspect hit | **39.0** | 40.5 | 11 | |
| (a) CLI doctor hit | **40.8** | 44.6 | 11 | |
| (a) CLI list tsx hit | **56.6** | 60.2 | 5 | 比 dist 慢 ~18ms（tsx loader） |
| (a) IPC ping | **0.07** | 0.13 | 21 | |
| (a) IPC list | **0.06** | 0.12 | 21 | |
| (a) IPC inspect | **0.23** | 0.34 | 21 | 模型/MCP 已连 daemon 时的感知 |
| (a) IPC doctor | **2.39** | 2.93 | 11 | 含 launchctl print |
| (a) MCP connect | **112** | — | 1 | 拉起 mcp-server 进程 |
| (a) MCP inspect 热 | **0.55** | 2.01 | 11 | 长连接 |
| (a) MCP list 热 | **0.24** | 0.32 | 11 | |
| (a) ui HTML | **0.22** | 0.29 | 11 | daemon 已起、ui 已听端口 |
| (b) attach → Attached banner | **92.8** | 97.9 | 5 | 首轮 47ms（进程热身） |
| (b) attach → 首屏 `tb>` | **92.8** | 97.9 | 5 | 与 banner 几乎同时 |
| (c) 再 attach | 末次 banner 94ms vs 首次 47ms | | 5 | 无数量级回退；后续含 spawn |
| (c) 再 inspect | 后 3 次 0.20–0.24 vs 首 0.50 | | 21 | 无 xterm 重建；worker 热 |
| (c) 再 ui `/status.json` | **0.33** | 1.12 | 11 | 首次 1.82，之后 ~0.3 |
| (d) send→wait 匹配 printf | **0.55** | 1.24 | 11 | IPC，不含 CLI spawn |
| (d) attach 键入整行 printf→回显 | **84.4** | 84.5 | 5 | 含敲命令+Enter+PTY |
| (e) inspect @ ~4k 行 | **1.15**（优化前 1.47） | 2.38（前 2.77） | 11 | 仍远小于 10ms |
| (e) read 32KiB page | **0.68** | 0.84 | 11 | |
| (f) idle screen_seq | 两次均为 24 | | | 无空闲整屏重算 |
| (g) list 1→8 终端 | 0.06→**0.12** | ≤0.23 | | 几乎平坦 |
| (g) search/history @ 4k 行 | 0.18 / 0.25 | 0.49 / 0.53 | 7 | |
| (g) 20MB journal 字面搜索 | **22.3** | 30.7 | 5 | 填充 36ms / 20.0 MiB |
| (g) 20MB regex 搜索 | **33.8** | 42.0 | 3 | |
| (h) ping @ daemon regex | **0.04** | **0.07** | 5 | 搜索 10.2ms 期间不排队 |
| (h) ping 空闲 | **0.07** | 0.13 | 21 | |

用户/模型感知：CLI 每次 ~**39ms**（起 Node）；MCP 已连接后 inspect **0.55ms**；attach 首屏 ~**93ms**，按键行 ~**84ms**。

## 改了什么

- `apps/worker/main.ts` — inspect 只 `recentText` 一次
- `apps/daemon/sessions.ts` — 热路径使用 worker 已 strip 的 plain
- 实机脚本：`review-artifacts/loop-verify-6.mts`

未 git commit，未 checkout / reset / stash。

## 测试结果（方向 6/19）

```
npm run build              OK  (tsc -p tsconfig.json)
npm test                   OK  201 pass / 0 fail / 1 skip
npm run test:integration   OK  87 pass / 0 fail  (~168s)
live loop-verify-6.mts     OK  29 pass / 0 fail
```

---

# LOOP_FINDINGS — 方向 7/19：后端执行速度与数据库效率

日期：2026-09-11  
范围：daemon JSON-RPC + worker RPC；registry sqlite + tblog。隔离 `TERMBRIDGE_HOME`。  
方法：`performance.now()` 多次采样（中位/P95/P99）；`EXPLAIN QUERY PLAN`；1200 行合成表。脚本：`review-artifacts/loop-verify-7.mts`。末轮 **40/40 PASS**。

## 发现了什么（已优化）

### 1. 热点 SQL 缺索引 / `runs()` 的 `OR NULL` 走错索引

**EXPLAIN（优化前，1200 行）：**

- `listActive` `status IN (...)` → **SCAN terminals**
- `listByProject` `ORDER BY last_output_at` → SEARCH unique name 索引 + **TEMP B-TREE FOR ORDER BY**
- `listByGit` / `historyTerminals` → SCAN
- `runs` `? IS NULL OR terminal_id = ?` → SEARCH **runs_project**（忽略 terminal_id），0.047ms vs 直接 `runs_terminal` **0.004ms（约 12 倍）**

**修复：** `terminals_status`、`terminals_project_last`、`terminals_git`、`terminals_project_created`；`activity.runs()` 拆成按 id / 按 project 的独立语句。

**EXPLAIN（1200 行，加索引后）：**  
`listByProject` → `SEARCH terminals_project_last`（无临时排序）；`listActive` → `SEARCH terminals_status`；`listByGit` → `SEARCH terminals_git`。

**计时（1200 terminals）：** listByProject 中位 **0.966 → 0.752 ms（−22%）**。listActive 在多数行为 RUNNING 时中位几乎不变（0.65ms），P99 首次测量 **1.51 → 0.73**。

### 2. diagnostics 1s 缓存不随终端集合失效

**现象：** 缓存键只有 `project_key`。1s 内 create 新终端后 diagnostics 仍返回旧列表。测量上把 8 终端当成 cache hit（0.05ms），掩盖 worker ping 成本。

**修复：** 缓存键改为 `id:generation:status` 指纹；worker ping 批次 4→8。`doctor` 的 `launchctl print` 缓存 10s（长尾来源）。

## RPC 实测（1 个热终端，ms）

| 方法 | 中位 | P95 | P99 | n | 长尾来源 |
|---|---:|---:|---:|---:|---|
| ping | **0.043** | 0.12 | 0.13 | 31 | IPC |
| list | **0.24** | 0.35 | 1.00 | 21 | 首次 git/sqlite 预热 |
| inspect | **0.81** | 1.37 | 1.92 | 21 | worker RPC + snapshot − ping ≈ **0.76** |
| read | **0.49** | 0.79 | 1.55 | 21 | 磁盘 page |
| search | **0.34** | 0.67 | 1.09 | 15 | worker/store |
| wait (200ms) | **203** | 204 | 204 | 7 | 就是超时，无额外排队 |
| doctor | **6.86** | 13.3 | 13.8 | 11 | 首次 process-tree ~14ms，之后 launchctl |
| diagnostics | **0.07** | 0.52 | 0.85 | 11 | 首次 0.93 打 worker，其后 1s 缓存 |
| history | **0.10** | 0.16 | 0.20 | 11 | sqlite |
| runs | **0.10** | 0.13 | 0.13 | 15 | sqlite |

8 终端：list 中位 **0.10**（非 8×，无 N+1 worker）。diagnostics 批次并行，非串行 N 次。doctor 不随终端数线性变差（workerHealth 是 `kill(pid,0)` 不是 ps）。

## 其它清单

| 项 | 结论 |
|---|---|
| (c) 数据量 | 1200 行 listByProject ~1ms；runs 按 terminal 0.004ms。未到秒级退化。 |
| (d) 索引 | PK / unique name / runs_terminal / runs_project / runs_status / events_project 已走索引。补了 status / project_last / git / project_created。`task_groups json_extract(status)` 仍 SCAN（表小）。 |
| (e) N+1 | list 无 per-row worker。diagnostics 原 4 路并行现 8 路。doctor 对 live 做 N 次 `kill(0)`，不是 N 次 ps。 |
| (f) WAL | `PRAGMA journal_mode = wal`，写连接 `busy_timeout=5000`，`synchronous=NORMAL`。diagnostics 期间 ping **0.06ms**，未见锁等待。 |
| (g) run 分段 | 一次 `printf; sleep 0.05`：reserve→started **69ms**（含 shell 空闲确认），started→ended **57ms**（接近 sleep）。inspect/snapshotWithin 代理 checkpoint **0.24ms**。 |
| (h) 并行 | diagnostics 已 Promise.all；批次 4→8。list/doctor 无需并行 worker ping。 |

## 改了什么

- `apps/daemon/registry.ts` — 四个新索引
- `apps/daemon/activity-store.ts` — `runs()` 按过滤拆语句
- `apps/daemon/features.ts` — diagnostics 缓存指纹 + 8 路并行
- `apps/daemon/doctor.ts` — launchctl 10s 缓存
- 实机脚本：`review-artifacts/loop-verify-7.mts`

未 git commit，未 checkout / reset / stash。

## 测试结果（方向 7/19）

```
npm run build              OK  (tsc -p tsconfig.json)
npm test                   OK  201 pass / 0 fail / 1 skip
npm run test:integration   OK  87 pass / 0 fail  (~171s)
live loop-verify-7.mts     OK  40 pass / 0 fail
```

---

# LOOP_FINDINGS — 方向 8/19：网络与数据传输速度

日期：2026-09-11  
范围：本仓库 macOS 实机。无公网服务；测 unix socket JSON-RPC（CLI/MCP↔daemon、daemon↔worker）、attach 流、termbridge ui 本地 HTTP。隔离 `TERMBRIDGE_HOME`。  
方法：长度前缀帧的真实 `reqBytes`/`respBytes`、首字节与收完时间、`TERMBRIDGE_RPC_TRACE` 记 worker RPC 与 OutputStore 文件读。多次采样中位/P95。脚本：`review-artifacts/loop-verify-8.mts`。末轮 **27/27 PASS**。

## 怎么验证的

自定义 MeasuringSession 在 unix socket 上统计 4 字节头 + JSON 帧；worker 侧用 env 门控 NDJSON。大载荷：2500 行 dump 后再 inspect / read 32KB / search / history_read。attach 高速输出 200 行 `printf`。SIGSTOP 冻 worker，第二条连接 ping/list/inspect 对照。ui 真启 `termbridge ui` 打 `/`、`/status.json`、`/events.json`。

## 发现了什么（已优化）

### 1. inspect 同时回 500 行 scrollback + ANSI/plain 双份 recent

**优化前（2500 行 dump 后，一帧）：**

| 字段 | 字节 |
|---|---:|
| 整帧 | **41108** |
| `screen.scrollback`（500 行） | 22001 |
| `recent_output`（ANSI） | 8444 |
| `recent_output_plain` | 8340 |
| `screen.visible`（24 行） | 981 |

MCP 层已经把 scrollback 裁到 50 行并丢掉 `recent_output`（工具文本 **12719** 字节），但 daemon IPC 和 CLI 仍走 41KB。Worker→daemon inspect 同样 **40493** 字节。

**原因：** `sessions.ts` 从 `native-console` 再 import 了同名 `INSPECT_SCROLLBACK_LINES`（800），盖掉 protocol 的 50，cap 变成 no-op。

**修复：** protocol `INSPECT_SCROLLBACK_LINES = 50`；daemon inspect 向 worker 传 `scrollback_lines: 50, include_recent_ansi: false`，载荷不再带 `recent_output`；native 常量改别名。Worker 直连测试仍默认带回 ANSI。

**优化后：** inspect 整帧 **12847**（−69%）；scrollback 50 行 / 2201 字节；无 `recent_output`；worker inspect **12232**（−70%）。MCP 文本 **10783**，与 IPC 同量级。

### 2. attach 结果带上调用方用不到的 500 行 scrollback

**优化前：** attach 响应 **23268** 字节，其中 scrollback 22001；CLI 只 `screen.visible.join`（981 字节）。

**修复：** attach 的 worker inspect `scrollback_lines: 0`，daemon 再 cap 成空数组。attach 返回前 **await subscribe**，避免高速输出赶在订阅完成前丢帧。worker 对无 id 的 `unsubscribe` 通知真正从 `bodySubscribers` 删除。

**优化后：** attach 响应 **1269** 字节（−95%），scrollback 0 行。

### 3. ui 每 2s 两次 HTTP，且 `/status.json` 夹带页面不用的 health

**优化前：** `setInterval(refresh, 2000)` 每次 `/status.json`（3967）+ `/events.json`（1396）。`ui.status` 展开 `health()`（process-tree）和 `state_transitions`（656 字节），页面不用。

**修复：** 稳态只打 `/status.json?cursor=`（事件打进同一响应）；轮询 **5s**；`ui.status` 只带瘦 `daemon.live_terminals` + `workers`，不再跑 `health()`。

**优化后：** `/status.json` **2765** 字节（−30%）；稳态 1 GET / 5s（HTTP 次数约 −80%）。首次仍可能补一次 `/events.json`（localStorage 游标）。

## 帧字节与耗时（优化后，中位 / P95）

| 方法 | 请求 B | 响应 B | TTFB ms | 收完 ms | n |
|---|---:|---:|---:|---:|---|
| ping | 245 | 75 | 0.029 / 0.05 | **0.038** / 0.072 | 21 |
| list | 254 | 717 | 0.076 / 0.13 | **0.084** / 0.14 | 15 |
| inspect | 301 | **12847** | 0.51 / 0.67 | **0.54** / 0.69 | 15 |
| read 32KB（从 seq 1） | 344 | **33679** | 0.34 / 0.89 | **0.39** / 0.94 | 11 |
| search `DUMP-` 40 hits | 330 | 5141 | 0.68 / 1.22 | **0.70** / 1.24 | 11 |
| doctor | 256 | 6117 | 0.45 / 3.23 | **0.47** / 3.27 | 7 |
| history | 301 | 527 | 0.064 / 0.14 | **0.068** / 0.16 | 7 |
| history_read 32KB | 356 | **33732** | 0.43 / 0.91 | **0.47** / 0.96 | 7 |

unix socket 上 TTFB≈收完（inspect 差 **0.025ms**，32KB read 差 **0.05ms**）。大响应的传输时间不是瓶颈，体积才是。

## 清单

| 项 | 结论 |
|---|---|
| (a) 连接 | CLI/MCP→daemon connect 中位 **0.12ms**；随后 ping（auth）**0.20ms**，握手约占 connect+ping 的 **62%**。daemon→worker connect **0.15ms**；identity ping **0.48ms** + watermark ping **0.08ms**。create 总墙钟 **176ms**，几乎全是 spawn，不是 socket。无单独 handshake RPC，首请求带 `auth`/`client_id`。 |
| (b) 首字节 | 小帧 TTFB 即完整到达。inspect 12KB：TTFB 0.51 / 收完 0.54。32KB read：0.34 / 0.39。 |
| (c) 大传输 | read 32KB 与 history_read 都是 ~33700 字节、**<1ms**。search 多命中 5141 字节 / 0.70ms。 |
| (d) 体积 | inspect 已去掉 ANSI 副本和 450 行多余 scrollback。list 每终端 **582** 字节、20 个键（含大量 null）；1 个终端整帧 717，不值得再拆。doctor 6117，嵌套 registry，无 worker RPC。 |
| (e) 重复 | 无新输出时两次 inspect 仍全量重传同一 snapshot（现 3302 字节 screen，不再 23102）。read 从 seq 1 翻页：第二页是新字节，不是第一页回放。attach 流按 seq 增量；PTY 高速输出会**合并成 1 个 durable 帧**（200 行 printf → 1 frame / 2402 字节 / 66ms / ~36KB/s），无 gap、无重复 seq。 |
| (f) 往返 | inspect：1 次 worker `inspect`（12KB，0.32ms）+ worker 内存 `recentText`。list：0 worker、0 文件。doctor：0 worker + 1 次 `diskUsage`。FeatureService 5s diagnostics 与 heartbeat ping 会叠在 trace 里，不是 inspect 同步触发。 |
| (g) 流 | 见上。断开后用旧 cursor `read` 能续上 `AFTER-REATTACH`；重新 attach 会再画一遍 visible，与 catchup 文本可能重叠（全量 screen，不是 delta）。 |
| (h) 慢通道 | SIGSTOP worker：另一条连接 ping **0.13ms**、list **0.21ms**、另一终端 inspect **0.70ms**。冻住的 inspect **4009ms** 后 `WORKER_UNREACHABLE` / `reachable:false`（worker RPC 4s 超时），不拖死 daemon。 |
| (i) HTTP | HTML **13467** 字节 / 0.25ms。`/status.json` **2765** / 0.33ms。稳态 5s 一轮、1 次 GET。 |

## 改了什么

- `packages/protocol/index.ts` — `INSPECT_SCROLLBACK_LINES = 50`；`rpcTrace`
- `packages/protocol/rpc-trace.ts` — `TERMBRIDGE_RPC_TRACE` NDJSON
- `apps/daemon/worker-client.ts` / `packages/output-store/index.ts` — 可选追踪
- `apps/daemon/sessions.ts` — inspect/attach 瘦身；await subscribe；native 常量别名
- `apps/worker/main.ts` — `scrollback_lines` / `include_recent_ansi`；unsubscribe 通知生效
- `apps/mcp-server/result.ts` — 与 protocol 常量对齐
- `apps/daemon/ipc.ts` — `ui.status` 瘦身并内嵌 events
- `apps/cli/ui-page.ts` — 5s 轮询；有 cursor 时不再二次 GET
- `tests/integration/extensions.test.ts` — 不再断言 `ui.status.state_transitions`
- 实机脚本：`review-artifacts/loop-verify-8.mts`

未 git commit，未 checkout / reset / stash。

## 测试结果（方向 8/19）

```
npm run build              OK  (tsc -p tsconfig.json)
npm test                   OK  201 pass / 0 fail / 1 skip
npm run test:integration   OK  87 pass / 0 fail  (~172s)
live loop-verify-8.mts     OK  27 pass / 0 fail
```

---

# 后续方向硬约束（从 9/19 起一律生效）

不许靠降低断言强度、缩小测试规模、放宽匹配串、加大超时窗口把用例弄绿。

只有原断言在正确实现下也不成立时才能改测试，并且必须在本文件写明：原期望是什么、为什么对正确产品也不成立、改成了什么。产品缺陷修产品，不改测试迁就。

## 回头复核：方向 1 命令跟踪竞态

**原测试期望：** `runCommand(sleep 60)` 返回后立刻再 `run` 应 `RUN_BUSY`，立刻 Ctrl+C 应让 tracked run 进 COMPLETED。

**产品实际：** `CommandRunner.submit()` 在写入 PTY 后就返回 ok，status 仍是 `QUEUED`，要等 shell 的 `.start` marker 才变 `RUNNING`。`this.active` 在 QUEUED 时已经占槽，第二条 `submit` **不必等到 RUNNING** 就会 `RUN_BUSY`。Ctrl+C 在 sleep 尚未接管终端时打在空闲 prompt 上，tracked run 可能一直 QUEUED，软停进不了 COMPLETED。

**结论：测试写错了前置条件，不是产品缺陷。** `submit()` 的契约是 “accepted / 用 wait_run 查结果”，从来不是 “已经 RUNNING”。等待磁盘/registry 进入 RUNNING 再发第二条和 Ctrl+C，是补上原测试默认成立但未等待的前置；断言本身仍是 RUNNING + RUN_BUSY + 非零退出，没有放宽。`finish()` 轮询 `readSavedRun` 是 worker 通知与 registry 之间的既有异步，不是加长超时来吞失败。

未改产品。未把 `timeout` 加大到超过原 20s。

## 回头复核：方向 8 attach 吞吐

**当时改了什么：** 输出从 400 行降到 200 行；等待串从 `SPD-00399` 放宽到 `SPD-001`（前缀，能匹配 `SPD-00100`）。

**复盘：** 第一次 0 frame 是 MeasuringSession 收不到 `terminal.output`、以及 subscribe 未 await 时高速输出抢跑。产品侧 `await ensureBodySubscribed` + unsubscribe 通知生效后，**400 行 + 精确匹配末行 `SPD-00400` 一次通过**（27/27）。200 行和 `SPD-001` 前缀与失败模式无关，属于降强度。

**结论：产品缺陷已修（subscribe）。测试削弱是错的。** 已把 `loop-verify-8.mts` 恢复为 `{1..400}` 且必须含 `SPD-00400`，且 `seqs.length === uniqueSeq.size`。再跑 **27/27 PASS**。

---

# LOOP_FINDINGS — 方向 9/19：缓存利用率与缓存正确性

日期：2026-09-11  
范围：daemon 内存 live session / screen 快照、checkpoint 文件、OutputStore 内存事件、loadConfig 2s、process start-time / ancestry、launchd、diagnostics 1s、reconnectStats。隔离 `TERMBRIDGE_HOME`。  
方法：`TERMBRIDGE_CACHE_STATS=1` 时 ping/inspect 带回命中计数；`performance.now()` 中位/P95。脚本：`review-artifacts/loop-verify-9.mts`。末轮 **16/16 PASS**。

## 发现了什么（已修）

### 1. live inspect 每次先读 checkpoint 再丢掉

**现象：** 21 次连续 inspect，checkpoint **22 hit / 0 miss**，但成功路径立刻用 worker 的 `screen` 覆盖。热路径多一次 `stat`+读盘（有 memo 后是 stat）。

**修复：** 只在 worker inspect 失败或没有 live session 时才 `readScreenCheckpoint`。

**再验：** 同样 21 次 inspect，checkpoint **0 hit / 0 miss**。

### 2. 屏幕快照每次 inspect 都全量重建

**现象：** `ScreenModel.snapshot()` 在 `parsedVersion >= version` 时每次 `snapshotHeadless`（走 24+500 行）。连续 inspect 没有命中。

**修复：** version 与 `dropped_bytes` 未变则返回上一份 snapshot。

**再验：** worker `screen.snapshot` **24 hit / 0 miss**（序列前已预热）。unit：`idle snapshot() reuses the last complete snapshot`。

### 3. 损坏 checkpoint 只 catch JSON，不校验形状

缺 `visible`/`cols` 的对象会当合法快照往下传。现校验形状，坏文件返回 null 并记 invalidation。冻住 worker + `{broken` 文件：inspect `WORKER_UNREACHABLE`，不抛。

## 命中率与收益（21× list/inspect/read/search）

| 缓存 | hit | miss | 命中率 | 说明 |
|---|---:|---:|---:|---|
| `live.session` | 22 | 0 | **100%** | 不重连 |
| `git.roots`（10s） | 85 | 0 | **100%** | list 每次 detectGit |
| `screen.snapshot` | 24 | 0 | **100%** | worker，修后 |
| `output.recentText` | 25 | 0 | **100%** | worker 内存 tail |
| `screen.checkpoint` | 0 | 0 | — | live 路径已不再碰 |
| `config`（2s+mtime） | 0 | 0 | — | list/inspect/read/search **不走** loadConfig |
| `diagnostics`（1s） | 0 | 0 | — | 该序列不调 diagnostics |

计时：list 中位 **0.097ms**，inspect **0.29ms**，read **0.17ms**，search **0.18ms**。

| 对比 | 首次/未命中 | 命中 | 省 |
|---|---:|---:|---|
| doctor（launchd 10s + ancestry 30s） | **4.02ms** | **0.31ms** | **~7.7×**；warm 7 次 launchd 7 hit 0 miss |
| health() config 2s vs 改 mtime | 0.050ms | miss 0.080ms | 命中约 −0.03ms（JSON 很小） |
| 16 路并发 inspect | — | live 16 hit 0 miss，中位 1.95ms | 无 reconnect 惊群 |
| 假 id inspect ×11 | — | 中位 **0.055ms** | checkpoint 0 次 |
| daemon 重启后 inspect | 首 **4.04ms** | 暖 **0.31ms** | 冷启动含 readopt |

## 清单

| 项 | 结论 |
|---|---|
| (a) 命中率 | 见上。live/git/screen/recentText 在典型序列接近 100%。 |
| (b) 收益 | doctor 4.0→0.31ms。config 命中只省约 0.03ms。live inspect 去掉无用 checkpoint 读。 |
| (c) 容量 | inspect screen 3925 B（50 行 scrollback），recent 8KiB cap。start-time Map 上限 4096；checkpoint memo 64。diagnostics 仍是**单槽**（换 project 会挤掉，ui 单项目无害）。 |
| (d) TTL | config 2s **且**比 mtime；git 10s；launchd 10s；ancestry 30s；start-time 60s；diagnostics 1s；checkpoint 写入间隔 2s。改 config.json mtime 后下一次 `health`/`loadConfig` 必 miss。 |
| (e) 失效 | delete 掉 screens 目录 + `forgetScreenCheckpoint`，inspect `NOT_FOUND`。同名 respawn generation+1，不把旧代当 live。 |
| (f) 键 | checkpoint/logs 按 `id:generation`。A/B 终端输出不串。resize 后 cols/rows 更新。read 的 format 是请求参数，无跨格式混缓存。 |
| (g) 隔离 | 跨 project inspect → `AUTH_SCOPE_DENIED`。list 不出现对方 id。 |
| (h) 惊群 | 16 并发 inspect 全走同一 live session，无同时重连/重读 checkpoint。worker 单线程，snapshot 命中已有缓存。 |
| (i) 冷启动 / 无效查询 | 重启后首 inspect 4.0ms（readopt），之后 0.31ms。假 id 0.055ms，不碰 checkpoint。 |
| (j) 损坏 | 非 JSON 或缺字段 → null，inspect 降级不崩。 |

## 改了什么

- `packages/protocol/cache-stats.ts` — 命中计数；`TERMBRIDGE_CACHE_STATS=1` 时 ping/inspect 带回
- `packages/screen-model/index.ts` — 未变 version 复用 snapshot
- `packages/screen-model/checkpoint.ts` — mtime memo + 形状校验 + forget
- `apps/daemon/sessions.ts` — live inspect 不再预读 checkpoint；delete 清 memo
- `apps/daemon/{ipc,features,doctor,process-tree}.ts`、`packages/{security,process-control,output-store}` — 埋点
- `tests/unit/screen.test.ts` — 快照复用 + 坏 checkpoint
- `review-artifacts/loop-verify-8.mts` — 恢复 400 行 / `SPD-00400`
- `review-artifacts/loop-verify-9.mts`

未 git commit，未 checkout / reset / stash。

## 测试结果（方向 9/19）

```
npm run build              OK  (tsc -p tsconfig.json)
npm test                   OK  203 pass / 0 fail / 1 skip
npm run test:integration   OK  87 pass / 0 fail  (~172s)
live loop-verify-8.mts     OK  27 pass / 0 fail  （恢复后的 400 行断言）
live loop-verify-9.mts     OK  16 pass / 0 fail
```

---

# LOOP_FINDINGS — 方向 10/19：并发、重复操作与异步任务

日期：2026-09-11  
范围：多 `DaemonClient` 真并发打同一 daemon（隔离 `TERMBRIDGE_HOME`）。  
方法：`review-artifacts/loop-verify-10.mts`，4 条 unix socket。末轮 **19/19 PASS**。未放宽断言。

## 发现了什么（已修）

### 1. 软停打在尚未 RUNNING 的 run 上会永远 QUEUED，并泄漏 RUN_BUSY

**取证（修前）：** `terminal.run sleep 60` 后立刻 `terminal.stop`（不等 RUNNING）。3s 内 status 轨迹全是 `QUEUED`；下一条 `terminal.run` 得 `RUN_BUSY`。worker `CommandRunner.active` 仍占着槽，Ctrl+C 打在空闲 prompt 上，`.start` 从未写出。

这是方向 1 遗留的产品缺陷，不是测试写错。

**修复：** worker 软停调用 `runs.noteSoftStop()`。300ms 内若仍无 `.start`/`.done`，把 run 结算为 `INTERRUPTED` / `soft_stop_before_start`，清掉 `active`。若 wrapper 已经启动，则走原来的 prompt hook（RUNNING → COMPLETED/130）。

**再验：** 修后立刻软停：一次 `INTERRUPTED`+`soft_stop_before_start`，一次 wrapper 已启动则为 `COMPLETED`+`command_exit`。两种都不再停在 QUEUED；下一条 run `ok:true`。integration：`soft stop on a queued run settles and does not leak RUN_BUSY` PASS。

### 2. RUN_BUSY / CONTROL_CONFLICT 吃掉 operation_id

**现象：** `reserveRun` 先 INSERT，worker 再 `RUN_BUSY`。sqlite 把该 operation_id 标 REJECTED，重试同一 id 变成“已有操作、不重放”，命令从未执行。跨 client 的 `CONTROL_CONFLICT`（写租约）同样。

**修复：** 这两种失败都 `forgetReservation`（删 QUEUED/REJECTED 行），operation_id 可重试。并发同 id 则用 `reserveRun` 的返回行：第二人拿到第一人的 `run_id`，不再向 worker 投第二份。

## 并发规模与计数（修后）

| 项 | 规模 | 结果 |
|---|---|---|
| (a) 同 operation_id | 8 路同时 `terminal.run` | **1 次执行**（文件 1 行），同一 `run_id`，8 个 OK |
| (a) 不同 operation_id 并发 | 2 路同一 client | 1 OK + 1 **RUN_BUSY**，不交错 |
| (a) 不同 operation_id 顺序 | 先 BUSY 再重试 | 文件 **2** 行 |
| (a) 并发 send | 同一 client 两条 `SEND-AAA`/`SEND-BBB` | 各 **1** 次，无丢无双份 |
| (b) 同名 create | 3 client 同时 | **1** 个 id，2 个 `reused` |
| (b) 并发 force-stop+delete | 2+2 | stop 都 OK；delete **1 OK + 1 NOT_FOUND**；list 无残留 |
| (c) 租约 | client A 持有，B send | B **CONTROL_CONFLICT**；TTL 1.5s 到期且 A 未刷新后 B 可写 |
| (d) max_total=3 | 已有 2 个 live，再 6 路不同名 create | live **3**；1 OK + **5 TERMINAL_LIMIT** |
| (e) 并发 inspect/read | 2 inspect + 旧/新 cursor read | `latest_seq` 同为 15；旧 cursor 读出 2326 B，新 cursor 0 B |
| (f) run 顺序 | RUNNING 时第二条 | **RUN_BUSY**；完成后重试，order 文件 `12` |
| (g) 5 路不同 run | 同时发 | 1 OK + **4 RUN_BUSY**；排空后重试，5 个都 COMPLETED |
| (g) 失败重跑 | `false` 再 `true` 新 operation_id | exit 1 然后 exit 0 |
| (h) 软停 QUEUED | run 后立刻 stop | 不再停 QUEUED；下一条 run OK |
| (i) daemon 重启中 run | `sleep 2; SURVIVED` | 重启后 **COMPLETED** exit 0，输出有 SURVIVED（未重放） |
| (i) kill -9 worker | sleep 30 中杀掉 | run **INTERRUPTED** `worker_or_generation_ended` |

## 清单

| 项 | 结论 |
|---|---|
| (a) 重复提交 | 同 operation_id 只跑一次。不同 id 不能并行，第二条 RUN_BUSY，顺序重试会跑第二次。同一 client 连发 send 各一次。 |
| (b) 多客户端 | 同名 create 合并成一个。并发 delete 只有一次成功。半死记录未见。 |
| (c) 租约 | 第二写入者 CONFLICT，不会静默覆盖。到期后（持有者不再 refresh）另一方能写。assertWrite 成功会把租约续到 15s。 |
| (d) max_total | 并发不会突破；槽位用 `creating` 计数。 |
| (e) 乱序 | 并发 inspect 的 `latest_seq` 一致；旧 cursor 读历史，新 cursor 空，互不覆盖。 |
| (f) 任务顺序 | 同时只跑一个 tracked run。marker 按 run_id 文件名隔离，未见串味。 |
| (g) 积压 | RUN_BUSY 即可见排队。失败 run 可查；新 operation_id 可重跑。修后 RUN_BUSY 不再占用 id。 |
| (h) 取消 | **产品结论：** 修前 QUEUED+软停会永远 QUEUED 并 RUN_BUSY。修后 300ms 内无 start 则 INTERRUPTED；wrapper 已起来则按 Ctrl+C 正常结算。 |
| (i) 重启 | daemon 重启不重放，在跑的 sleep 自己跑完 COMPLETED。worker SIGKILL → INTERRUPTED。 |

## 改了什么

- `apps/worker/command-runner.ts` — `noteSoftStop()`，QUEUED 超时结算
- `apps/worker/main.ts` — 软停调用 `noteSoftStop`
- `apps/daemon/activity-store.ts` — `forgetReservation`
- `apps/daemon/features.ts` — 采用已有 reservation；RUN_BUSY/CONTROL_CONFLICT 释放 operation_id
- `tests/integration/command-runs.test.ts` — QUEUED+软停回归
- `tests/unit/activity-store.test.ts` — 重复 operation_id / forgetReservation
- `review-artifacts/loop-verify-10.mts`

未 git commit，未 checkout / reset / stash。

## 测试结果（方向 10/19）

```
npm run build              OK  (tsc -p tsconfig.json)
npm test                   OK  204 pass / 0 fail / 1 skip
npm run test:integration   OK  88 pass / 0 fail  (~173s)
live loop-verify-10.mts    OK  19 pass / 0 fail
```

---

# LOOP_FINDINGS — 方向 11/19：数据完整性与一致性

日期：2026-09-12  
范围：registry sqlite、tblog、checkpoint、exit.json、command run json。隔离 `TERMBRIDGE_HOME`。  
方法：独立 Node 进程只读打开 `terminals.db`（WAL）；直接写库试约束；chmod 注入 delete 失败。脚本：`review-artifacts/loop-verify-11.mts`。末轮 **20/20 PASS**。

## 发现了什么（已修）

### 1. create/stop/delete 成功返回时 audit 还在内存队列

**取证：** create 返回立刻独立读库，`audit_events` 里 **0** 条 create；250ms 后才有。daemon 在这窗口崩溃会丢生命周期审计。

**修复：** `create` / `delete` / `stop` 同步 `flushAudit()`；send/resize 仍批量。

**再验：** create 返回立刻 **auditImmediate: 1**。

### 2. run 的 started_at / ended_at 带小数

**取证：** marker 用 `stat.mtimeMs`，sqlite/json 出现 `1789190120149.3958`。created_at 是整数，混用会让比较/序列化不稳定。

**修复：** `Math.round(stat.mtimeMs)`。

**再验：** `started_at`/`ended_at` 均为整数毫秒。

### 3. delete 在 rm 失败时仍报 logs_retained:false

**取证：** 日志目录 chmod 0500 后 delete 仍 `ok` 且 `logs_retained:false`，目录可能还在。

**修复：** 先 chmod 树再 rm；用「目录是否还在」决定 `logs_retained`。

**再验：** chmod 0500 后 delete 能真正删掉目录，`logs_retained:false` 与磁盘一致。

### 4. 无外键：可插入孤儿 generation / run

**取证：** `PRAGMA foreign_keys=ON` 下仍能 INSERT 不存在的 `terminal_id`。terminals.id PK、部分 unique name、runs (project_key, operation_id) UNIQUE、name NOT NULL 有效。

**未做表重建加 FK**（要重写 sqlite 表，风险大）。改为 doctor 报告 `orphan_workers` / `orphan_logs` / `orphan_rows`。

## 核对计数

| 项 | 结果 |
|---|---|
| (a) 落盘 | create 后独立进程看到 RUNNING + generation 行 + log 目录 + create audit。run 完成后 sqlite record 与 `commands/.../run.json` 字段一致。 |
| (b) 关联 | 正常路径无孤儿。直接写库可造孤儿 generation/run；doctor 能列出。create 中断可留下无 registry 的 worker meta+logs。 |
| (c) 中断 | waitForWorker 失败路径：无 terminals 行，meta/logs 可残留，doctor `orphan_workers`。respawn 先写 generation=2 再 adopt；立刻 kill -9 → inspect `WORKER_UNREACHABLE` / connectivity `RECONNECTING`，旧代 exit.json `force_stop` 保留。delete 即使 rm 受阻也会把 status 标 DELETED。 |
| (d) 约束 | 重复 id / 同名 RUNNING / 同 operation_id / name NULL → UNIQUE/NOT NULL。generation/run **没有** FK。 |
| (e) 精度 | created_at/generation/latest_seq sqlite INTEGER，inspect number，值相等（例如 1789190312718）。修后 run 时间戳也是整数。 |
| (f) 刚写入 | send 后立刻 inspect 看到 `INT-WRITE`，apiSeq=sqliteSeq=3，无滞后。run 完成后立刻 runs 为 COMPLETED。 |
| (g) 删除 | 默认：logs/screens/commands/runs 全无，terminals 行 DELETED，generation 行保留。keep_logs：log+screen 留，list 不可见。 |
| (h) 分页 | 翻页中途再写入：PAGE-N **47 unique / 0 dup**。history_read 6 页 1205 字节连续。runs limit=2 是 limit=20 的前缀。 |
| (i) 重启 | terminals/generations/runs 数量不变（1/1/1），latest_seq 8→8，`user_version=2`。 |

## 改了什么

- `apps/daemon/registry.ts` — 生命周期 audit 同步 flush；orphan generation 查询
- `apps/daemon/sessions.ts` — delete chmod+rm，`logs_retained` 跟磁盘走
- `apps/daemon/activity-store.ts` — orphan runs 查询
- `apps/daemon/doctor.ts` — orphan_workers / orphan_logs / orphan_rows
- `apps/worker/command-runner.ts` — marker 时间戳取整
- `review-artifacts/loop-verify-11.mts`

未 git commit，未 checkout / reset / stash。

## 测试结果（方向 11/19）

```
npm run build              OK  (tsc -p tsconfig.json)
npm test                   OK  204 pass / 0 fail / 1 skip
npm run test:integration   OK  88 pass / 0 fail  (~171s)
live loop-verify-11.mts    OK  20 pass / 0 fail
```

---

# LOOP_FINDINGS — 方向 12/19：账号、登录与权限

日期：2026-09-12  
范围：本仓库 macOS 实机。隔离 `TERMBRIDGE_HOME`，测试进程 `umask 000` 后拉起 daemon（继承再由 daemon `umask 077` 锁死）。未动用户本机 daemon。  
方法：CLI + 直连 unix socket JSON-RPC + MCP stdio + 篡改 worker meta 后 daemon 重启。脚本：`review-artifacts/loop-verify-12.mts`。末轮 **77/77 PASS**。

## 怎么验证的

- (a) 缺/空/错 token 的 raw JSON-RPC；替换 `auth.token` 后旧 token vs 新 token；claim 5 分钟 TTL 广告与 `CLAIM_INVALID`
- (b) 1s 写租约挡住另一客户端；TTL 后另一客户端可写；attach 丢租约后 `CONTROL_CONFLICT` + `terminal.input_rejected`；attach 仍能收到输出
- (c) 断开连接释放租约；显式 release；detach 释放；`daemon.shutdown` 后旧连接 `ENOENT`
- (d) 绕过 CLI 直打 socket：错 `project_root` / 省略 `project_root` / 正确 scope
- (e) 伪造 UUID、错 generation、用 A 的 root 操作 B 的 id/cursor；篡改 worker `startedAt` 后重启
- (f) MCP `readOnlyHint`、无 attach/shutdown、只读工具加 `text`/`command` 不能写 PTY
- (g) 热改 `allowed_roots` / `allowed_shells` 对已建立连接立即生效
- (h) list / runs / history / search / events 跨 project
- (i) umask 000 下 token/socket/db/logs/checkpoint/run 脚本/worker meta 的 mode；LaunchAgent `Umask`

## 发现了什么（已修）

### 1. 替换 `auth.token` 后旧 secret 仍可用，新 secret 被拒

**取证：** daemon 在 `IpcServer` 构造时拍死 token。文件换成新值后：旧 token ping **成功**；新 token / 新 `DaemonClient` → JSON-RPC `-32001` + `AUTH_FAILED`。无法轮换。

**修复：** 每次请求 `currentAuthToken()` → `readOrCreateToken()`（读盘）。Worker 鉴权与 `WorkerClient` 同样现读。旧连接带旧 token → `AUTH_FAILED`；新连接带新 token → `ok`。

**再验：** `a.token-rotated-old-conn` / `a.token-rotated-new-conn` PASS。integration：`replacing auth.token rotates the secret without a daemon restart`。

### 2. umask 000 时日志、sqlite、worker 日志、checkpoint 目录对 other 可读

**取证（修前，测试 umask 000，daemon 未改 umask）：**

| 路径 | mode |
|---|---|
| `terminals.db` / `-wal` / `-shm` | **0644** |
| `state/logs/<id>/<gen>/` | **0777** |
| `segment-000001.tblog` | **0644** |
| `screens/<id>/<gen>/` | **0755** |
| worker `.log` | **0666** |
| `daemon.log` / `run/starts.json` | **0666** |
| `run/` | **0777** |

`auth.token`、socket、`atomicWrite` 的 json 已是 0600。LaunchAgent plist **没有** `Umask`。

**修复：** daemon/worker 启动 `umask 077`；PTY spawn 短暂设 022 再恢复（用户命令仍用正常 umask）；`ensurePrivateDir` / `restrictSqlite` / `lockDownStateTree` 走目录；open/append 显式 0600；LaunchAgent `<key>Umask</key><integer>63</integer>`（077）。

**再验：** 同样 umask 000：db/wal/shm/logs/tblog/checkpoint/worker log 全是 0600/0700；产品树无 group/other 位。

### 3. `allowed_shells` 只在 worker spawn PTY 时检查，热更新会卡 20s

**取证：** 已连接的 client 把 `allowed_shells=['bash']` 写入后立刻 `terminal.create`（默认 zsh）：IPC **timeout**（`DAEMON_UNAVAILABLE`），不是 `UNSUPPORTED_SHELL`。worker 在 listen 之后 `spawnManagedPty` 抛错，daemon `waitForWorker` 等到 20s。

**修复：** `SessionManager.create` / `respawn` / `claim_prepare` 在 spawn **之前** `rejectIfShellDisallowed()` → `UNSUPPORTED_SHELL`。worker spawn 失败 `process.exit(2)`，不再留无 PTY 的监听进程。

**再验：** 同一条连接热更新后 create → `UNSUPPORTED_SHELL` / `Shell zsh is not in security.allowed_shells`（立即返回）。

### 4. 篡改 worker meta `startedAt` 会被当成进程已死并杀掉 PTY

**取证（修前）：** 改 meta `startedAt` 后 `daemon stop`（不杀 worker）再 start。`workerProcessAlive` 把 identity mismatch 当死亡，`reapGoneWorker` 用 registry 里仍正确的 PTY start time 把壳杀掉。inspect → `TERMINAL_EXITED`。

**修复：** readopt / recover / stop 的“还活着吗”只看 PID 是否存在。identity mismatch 走已有的 `reconnect` refuse（`identity_mismatch`），标 DETACHED，**不杀**。

**再验：** worker pid 仍在；inspect `WORKER_UNREACHABLE` / `DETACHED` / `reachable:false`；send `WORKER_UNREACHABLE`；不是 EXITED。

## 关于断言改动（不是放宽）

### LaunchAgent `Umask`

**原测试期望：** `tests/unit/macos-platform.test.ts` 断言 `plist.Umask === undefined`。

**为什么对正确产品不成立：** 那是在固化“登录自启动不设 umask”。SECURITY.md 要求 0600/0700；用户 umask 000 时 sqlite/日志会变成 0644/0777。产品补上 `Umask 63`（077）后，原期望与正确实现冲突。

**改成：** `assert.equal(plist.Umask, 63)`。没有放宽其它 LaunchAgent 断言。

### attach 在租约 TTL 后能否继续写

清单原文希望“过期后降级而不是静默继续写”。实测租约是 **空闲互斥**（MCP：`Acquire a short write lease so another client cannot send at the same time`），不是登录会话。

- TTL 后无人持有：同一 attach 再 send **会重新拿到互斥**（`ok`），这是写路径的自动续锁，不是绕过鉴权。
- 另一客户端已经持有：attach send → `CONTROL_CONFLICT`；notify → `terminal.input_rejected`；**输出流仍在**。

CLI attach 每 5s 续租；续租失败才 `control lost`。服务端不把 TTL 当成把持有者永久踢掉。

**断言：** 空闲时 TTL 后可重获；被抢后必须 `CONTROL_CONFLICT`。没有把冲突码改成别的、也没有加长 TTL。

## 清单

| 项 | 结论 |
|---|---|
| (a) 鉴权 | 缺/空/错 token → `-32001` + `AUTH_FAILED`。正确 token 首连即 ping ok。`auth.token` **无过期**；claim token 广告 `expires_in_ms=300000`，假 token `CLAIM_INVALID`。修后替换文件：旧 token `AUTH_FAILED`，新 token ok。 |
| (b) 租约 TTL | 持有期间另一客户端 `CONTROL_CONFLICT`（含 `until`）。TTL 后另一客户端可写。attach 被抢后 send `CONTROL_CONFLICT` + `input_rejected`；仍能收到 `terminal.output`。空闲 TTL 后原连接 send 会重获互斥。 |
| (c) 退出生效 | 断开连接释放租约；显式 release 后他人可写；detach 释放。`daemon.shutdown` 后旧连接再 send：`connect ENOENT`（socket 已拆）。 |
| (d) 直连 socket | 有 token + 错 `project_root` → `AUTH_SCOPE_DENIED`（CLI 不是检查点）。省略 `project_root` 的写 → `INVALID_ARGUMENT` / `project_root is required`。正确 root 仍 ok。同一用户知道对方路径时可以声明该 root——隔离的是声明的 project，不是第二个账号。 |
| (e) 对象级 | 假 UUID inspect/send/delete → `NOT_FOUND`。错 generation / 0 → `GENERATION_MISMATCH`。用 A 的 root 操作 B 的 id/cursor → `AUTH_SCOPE_DENIED`。篡改 worker start time：不静默 readopt，不杀进程，`WORKER_UNREACHABLE`。 |
| (f) 角色 | CLI 有 attach `--read-only`、daemon、install、ui。MCP 无 attach/shutdown。写工具 `readOnlyHint=false`，其余 `true`。inspect 夹带 `text`/`command` 不会写 PTY（`latest_seq` 不变）。MCP send 可写；跨项目 inspect `AUTH_SCOPE_DENIED`。只读 attach 是 CLI 侧不转发 stdin；服务端没有只读 principal（有 token 仍可 `terminal.send`）。 |
| (g) 权限变更 | `allowed_roots`/`allowed_shells` 热更新对**已建立连接**立即生效：create → `PATH_NOT_ALLOWED` / `UNSUPPORTED_SHELL`。已存在终端仍可 inspect（文档：allowlist 只管初始 project/cwd，不是启动后的 FS sandbox）。 |
| (h) 项目隔离 | list 不泄漏对方 id。runs/history 跨项目 → `NOT_FOUND`（当本项目不存在该终端）。search → `AUTH_SCOPE_DENIED`。events 不含对方 terminal id。 |
| (i) 文件权限 | umask 000 下 token/socket/db/logs/tblog/checkpoint/worker meta+log+socket 为 0600/0700。LaunchAgent Umask 077。shell 写入的 `ready` 标记在 0700 目录内（worker 读到后 chmod 0600）。其他用户没有 group/other 位可读。 |

## 改了什么

- `packages/security/index.ts` — `currentAuthToken`、`ensurePrivateDir`、`restrictSqlite`、`lockDownStateTree` 走树；atomic write 后 chmod
- `apps/daemon/ipc.ts` — 每请求读 token
- `apps/daemon/worker-client.ts` / `apps/worker/main.ts` — 现读 token；worker `umask 077`；PTY spawn 失败退出
- `apps/daemon/main.ts` — `umask 077` + `lockDownStateTree`；日志 0600
- `apps/daemon/sessions.ts` — spawn 前 `UNSUPPORTED_SHELL`；readopt 不把 identity mismatch 当死亡
- `apps/daemon/{registry,instance-lock,worker-spawn}.ts`、`packages/{output-store,screen-model,terminal-core}`、`apps/worker/command-runner.ts` — 0600/0700
- `apps/cli/launch-agent.ts` — Umask 63
- 测试：`macos-platform.test.ts`（Umask 63）、`config.test.ts`、`scope-and-auth.test.ts`
- 实机脚本：`review-artifacts/loop-verify-12.mts`

未 git commit，未 checkout / reset / stash。

## 测试结果（方向 12/19）

```
npm run build              OK  (tsc -p tsconfig.json)
npm test                   OK  205 pass / 0 fail / 1 skip
npm run test:integration   OK  89 pass / 0 fail  (~173s)
live loop-verify-12.mts    OK  77 pass / 0 fail
```

---

# LOOP_FINDINGS — 方向 13/19：安全与隐私

日期：2026-09-12  
范围：本仓库 macOS 实机。隔离 `TERMBRIDGE_HOME`。未动用户 LaunchAgent / 本机 daemon。未对用户树执行 `uninstall --purge`。  
方法：CLI + IPC + MCP + `ps -E` + 扫盘 + 符号链接诱导 + `npm audit`。脚本：`review-artifacts/loop-verify-13.mts`。末轮 **40/40 PASS**。

## 怎么验证的

- (a) 创建带唯一命令秘密的终端，grep 整个 state 树、`daemon.log`、git、`ps -Eww`、audit
- (b) 名字 `../` / SQL / 绝对路径；`cwd` 逃出 `allowed_roots`；cursor `tb1:../../tmp:1:1`；ReDoS `(a+)+$`；`run_id=../etc/passwd`
- (c) 读 `*.command.sh` / `integration.sh` / `claim_prepare.command`
- (d) 把 `state/logs` 换成指向 `/tmp` 的 symlink 再 start/create；查残留 `.tmp`
- (e) `max_total=4` 下 8 路 create；12 路 search
- (f) doctor / diagnostics / diagnostics bundle / MCP inspect+bundle+跨项目
- (g) 读 `diagnostics.jsonl` 全部行
- (h) `sweepRetention`、delete 默认 vs `keep_logs`、隔离 home 整树删除
- (i) `npm audit --json`；lockfile resolved URL + integrity

## 发现了什么（已修）

### 1. 初始命令留在 worker 环境变量里，`ps -E` 能读到

**取证：** `ps -Eww -p <worker>` 含  
`TERMBRIDGE_COMMAND=printf '%s\n' 'TB13_SECRET_COMMAND_9f3a7c'`。PTY 进程没有（spawnManagedPty 已 delete）。auth.token 不在 ps 里。

**修复：** spawn 把 command / extra env 写到 `state/workers/<id>.boot.json`（0600），不再放进 worker env。Worker 启动读完立刻 unlink，并 `delete process.env.TERMBRIDGE_COMMAND`。

**再验：** `a.secret-not-in-worker-ps-env`：`cmdInWorkerPs=false`，`no TERMBRIDGE_COMMAND key`。

### 2. `state/logs` 换成指向树外的 symlink 后，tblog 写到 /tmp

**取证：** daemon stop → `ln -s $escapeRoot state/logs` → start → create 成功。escape 目录出现 `…/1/index.json` 和 `segment-000001.tblog`。

**修复：** `assertInsideStateTree()`：名义上在 `TERMBRIDGE_HOME` 下的路径，若中间组件是 symlink 且 realpath 逃出 state 根，拒绝 mkdir。daemon 在 `ensureStateDirs` 时就会失败，而不是写到树外。

**再验：** 同样诱导：`create_ok=false`，`message=Refusing symlink that escapes the TermBridge state tree`，escape 目录空。unit：`ensurePrivateDir refuses a logs symlink that escapes the state tree`。

### 3. 非法正则误报 `INVALID_NAME`

**取证：** `search query="(a+)+$" regex=true` 被拒，但 code 是 `INVALID_NAME`（名字规则），不是参数错误。

**修复：** 改为 `INVALID_ARGUMENT`。

**再验：** `b.redos-rejected` → `INVALID_ARGUMENT` / `Regular expression is too complex`，随后普通 search 仍 1 hit / 2ms。

## 清单

| 项 | 结论 |
|---|---|
| (a) 密钥暴露 | `auth.token` 只出现在 `auth.token` 文件。不在 sqlite、tblog、diagnostics.jsonl、daemon.log、worker meta、git、`ps -E`。audit 是 digest 不是原文。修前初始命令在 worker env；修后没有。 |
| (b) 恶意输入 | 名字穿越/SQL/绝对路径 → `INVALID_NAME`。cwd 逃出 allowlist → `PATH_NOT_ALLOWED`。cursor `../../tmp` → `NOT_FOUND`，state 外无新文件。ReDoS → `INVALID_ARGUMENT`。`run_id=../etc/passwd` → `NOT_FOUND`（不当路径打开）。SQL 用 prepared statement；registry update 的列名来自内部 patch 不是用户字符串。 |
| (c) 命令注入 | wrapper 对 directory / run_id 做 `quotePosixArg`（单引号路径）。claim 粘贴是 `TERMBRIDGE_HOME='…' node … claim --token <hex>`，无 `;`/`&&`/`$()`。用户 command 进 PTY 是产品功能，不是 wrapper 拼接。claim token（一次性）出现在粘贴命令里是设计如此，不是 `auth.token`。 |
| (d) 文件安全 | 修后 logs symlink 逃逸被拒。atomic write 无残留 `.tmp`（pid+now+counter，0600）。commands 目录 0700。run_id 文件名限制 `[a-zA-Z0-9-]{1,80}`。 |
| (e) 接口滥用 | 无独立 QPS 限流（unix socket、同用户）。有：`max_total`（8 路 create → live 4、5 个 `TERMINAL_LIMIT`）、每连接 32 in-flight、regex 100ms+队列 64、search/read 字节上限、retention 磁盘帽。单调用方能打满 `max_total`，不能突破。 |
| (f) 敏感展示 | doctor **不含 token 值**（只有 `token_present:true`），**含** `state_root` 绝对路径（本地运维工具）。bundle `omitted=["commands","output","environment","paths","names","tokens","raw_errors"]`，实测无秘密、无 home、无终端名、无用户名。MCP inspect 有终端输出（产品功能）但无 token；bundle 同样干净；跨项目 `AUTH_SCOPE_DENIED`。非 bundle diagnostics 是运维视图（路径/名字）。 |
| (g) diagnostics.jsonl | 6/3 条：`daemon_start` / `reconnect` / `worker_exit` / `worker_shutdown`。无 token、无命令秘密。键为 pid/id/generation/outcome/counts/flags。`reason` 走 `classifyError` 词表。 |
| (h) 保留 | `max_age_days` 下限 1（方向 2）。delete 默认拆掉 logs；`keep_logs` 留在 `state/logs/<id>/<gen>`。隔离 home 可整树删除。未对用户执行 `uninstall --purge`（无 install-manifest 时 darwin 会 `uninstallLaunchAgent` 卸掉用户 plist）。doctor.paths 告诉用户数据在哪。 |
| (i) 依赖 | `npm audit` **0 vulnerabilities**。lockfile v3；直接依赖均 `registry.npmjs.org` 且有 integrity。`node-pty@1.1.0` Microsoft MIT，prebuilds 来自该 tarball；`scripts/prepare-pty.mjs` 只给 macOS spawn-helper 加 0755。 |

## 改了什么

- `apps/daemon/worker-spawn.ts` — command/extra env 走 0600 boot 文件，不进 process env
- `apps/worker/main.ts` — 读 boot 后 unlink；删除遗留 `TERMBRIDGE_COMMAND`
- `packages/security/index.ts` — `assertInsideStateTree`；`ensurePrivateDir` 拒绝逃逸 symlink
- `apps/daemon/sessions.ts` — 非法正则 `INVALID_ARGUMENT`
- 测试：`tests/unit/config.test.ts`
- 实机脚本：`review-artifacts/loop-verify-13.mts`

未 git commit，未 checkout / reset / stash。

## 测试结果（方向 13/19）

```
npm run build              OK  (tsc -p tsconfig.json)
npm test                   OK  206 pass / 0 fail / 1 skip
npm run test:integration   OK  89 pass / 0 fail  (~175s)
live loop-verify-13.mts    OK  40 pass / 0 fail
npm audit                  OK  0 vulnerabilities
```

# LOOP_FINDINGS — 方向 14/19：设备兼容性与可访问性

日期：2026-09-12  
范围：本仓库 macOS 实机（忽略 Windows）。隔离 `TERMBRIDGE_HOME`。未动用户 LaunchAgent / 本机 daemon（pid 1107，workers 1577 / 1645）。  
方法：CLI attach（node-pty 包一层真 TTY）、IPC create/inspect/resize/send、UI HTTP、`locale`/`nice`/`env -u TERM`。脚本：`review-artifacts/loop-verify-14.mts`。末轮 **44/44 PASS**。

本项目没有 GUI。等价对象：TERM / cols×rows / attach 键盘与焦点 / LANG·TZ / Node·arch / ui 页面 HTML 可访问性。

## 怎么验证的

- (a) 宿主 `TERM=dumb LANG=C` 起 daemon；PTY 内 `printf TERM=`；CLI attach 分别设 `TERM=xterm-256color|xterm|screen|dumb`，以及 `/usr/bin/env -u TERM`（node-pty 会按 `name` 写 TERM，所以用 env 剥掉 attach 进程自己的 TERM）
- (b) create 20×5 / 40×10 / 120×40 / 400×120；20 列下 `你好`×5 + `😀`×10；IPC resize 20×8→80×24；attach 后 PTY resize 100×30
- (c) attach 可写：Backspace、CSI 左箭头、Forward Delete、`\\x03`、真换行多行 paste、依次发送 `你`+`好`+`😀`
- (d) 可写 Ctrl+]；只读忽略按键；只读 Ctrl+C 本地分离
- (e) 20×5 只读 attach 看 banner
- (f) 解析 `statusPage()` HTML；`ui start` 后 GET `/` 与 `/status.json`
- (g) `setpriority` 把 daemon 降到 nice=19，8 路并行 inspect
- (h) 宿主 C / `zh_CN.UTF-8` / `zh_CN.GBK`；`created_at` 用 Asia/Shanghai 与 UTC 格式化；search `你好`
- (i) `process.version` vs `engines.node`；`import("node-pty")`；doctor `node_path` vs `process.execPath`

## 发现了什么（已修）

### 1. ui 页面缺 landmark / 表头 scope / 按钮类型 / 状态 live region

**取证：** 修前 HTML 无 `<main>`，11 个 `<th>` 无 `scope`，按钮无 `type="button"`，`#summary` 无 `aria-live`。屏幕阅读器无法把表格列和状态更新标成可导航结构。

**修复：** `apps/cli/ui-page.ts`：包 `<main>`；全部 `th scope="col"`；按钮 `type="button"`；`#summary` 与 history `<pre>` 为 `aria-live="polite"`。

**再验：** `f.ui-landmarks-and-headers`：`hasMain=true`，`thScoped=11/11`。`f.ui-control-names`：6 个按钮均有可见文本，3 个控件有 `aria-label`，`unlabeled=[]`。live HTTP（端口随脚本）同一份 HTML + `status.json`。

### 2. 20×5 attach banner 是一整行约 90 字符，窄窗不可读

**取证：** 默认 banner `Attached to <uuid> (read-only). Ctrl+] or Ctrl+C detaches.` 远超 20 列，提示和内容挤在一起。

**修复：** `apps/cli/attach.ts`：`process.stdout.columns < 48` 时用短 banner  
`ro <8hex>  ^] or ^C detaches` / `<8hex>  ^] detaches  ^C to shell`。

**再验：** `e.tiny-20x5-banner-readable`：`ro 9dbc8c82  ^] or ^C detaches`，随后屏幕仍有 `你好你好你好你好你好` 和 10 个 😀。短 banner 约 31 字符，在 20 列会折一行，写在 stderr，不替换 PTY 内容。

### 3. 删除/shutdown 的优雅退出窗只有 1800ms，会把仍在 finalize 的 worker 标成 `shutdown_forced`

**取证：** 全量 integration 曾红 `F05 shutdown waits for the worker to drain`：`shutdown_forced` 得到 `true !== false`。隔离复跑该用例 PASS（2017ms）；根因是产品窗口贴死 worker 自己的收尾预算，不是断言写错。

**时序（代码最坏情况，不是把测试超时加大）：**

Worker `shutdown` RPC **立刻 ACK**（daemon 这一跳超时 2000ms），然后：

| 段 | 上限 | 来源 |
|---|---|---|
| ACK 后延迟 | 100ms | `setTimeout(..., 100)` |
| `finalizeExit` | ≤1500ms | `waitForFinalize(1500)`；内部 `snapshotWithin(500)` + `closeAsync` race 500 + `writeTerminalExit` race 300 + socket 150 + `process.exit` 20 |
| Worker 自退出最坏 | **1600ms** | 100+1500，到点仍 `process.exit(0)` |
| F05 插入的 in-flight send | 200ms | 测试在真 shutdown 前先 `send` |
| F05 最坏合计 | **1800ms** | 正好等于旧 daemon 等待 |

旧等待是 ACK **之后** 1800ms。F05 的 200ms 发生在 ACK 前（stub 里），daemon 从 stub 返回起算，因此 200+1600 顶死 1800。

**实测分布（隔离 HOME，8 次空闲 `delete --keep-logs`，脚本 `review-artifacts/measure-shutdown.mts`）：**

| | ms | shutdown_forced |
|---|---|---|
| min | 1642 | false |
| p50 | 1647 | false |
| max | 1651 | false |

n=8 全在 1642–1651，簇很紧，说明空闲路径几乎每次都走到 finalize 内部那几档 `Promise.race` 上限，CLI 墙钟 ≈ worker 1600ms 预算 + ~50ms IPC。这是**实测分布**，不是估算。F05 再加 200ms in-flight → 约 **1845ms > 1800**，负载下必被标成 forced。

**为什么 3500ms 够：** daemon 循环在 `processExists` 变假时立即返回，快路径不加时延。3500 只抬**上限**：覆盖最坏 1800（F05）+ 约 1700ms 调度/finalize 抖动。3500 不是 p99 拟合，是最坏预算加余量；空闲实测 1.65s 远低于此。

**卡死判定（超过多久仍未排空）：**

1. shutdown ACK 后 **3500ms** 进程仍在且 `startedAt` 身份匹配 → `shutdown_forced=true`，对 worker/PTY 树 SIGKILL。这就是“判定为卡死、放弃优雅排空”的阈值。
2. 强杀后再等 **1500ms** 核验身份消失。仍在 → 抛 `Shutdown could not confirm process exit; terminal metadata and logs were preserved`，不拆 metadata/logs。
3. 进程在 3500ms 内自己退出 → `shutdown_forced=false`，读 exit 文件的 `output_complete`。

**再验：** 未放宽 F05 断言。修后全量 integration：`F05 ... (2013ms)` PASS；整套 **89/89**。8 次空闲 delete 全部 `forced=false`。

`extensions.test.ts`「event cursors survive reconstruction」同一次全量里也曾因 `next_cursor` 后再来 1 条事件失败（`output.ready` 1s 节流与 1s 命令收尾重叠）。隔离 + 修后全量均 PASS，未改断言。

## 清单

| 项 | 结论 |
|---|---|
| (a) 终端与 TERM | 宿主 `TERM=dumb`（以及后续 unset）时，托管 PTY **一律** `TERM=xterm-256color`（`spawnManagedPty` 写死 + `COLORTERM=truecolor`）。CLI attach 在 xterm-256color / xterm / screen / dumb / **TERM 未设置** 下都能连上并打出 banner。没有「dumb 解析失败」的降级分支：屏幕模型在 worker 侧按 xterm-256color 跑；attach 只是把快照写到本机 TTY。 |
| (b) 尺寸边界 | create 后 inspect `cols/rows` 与可见行数：20×5、40×10、120×40、400×120 均一致。400 列 `line0len=142` 是空行尾空格被 xterm 快照裁掉，不是折行撕裂。20 列 `你好`×5 与 `😀`×10 按单元格边界折行，无 U+FFFD、无超宽行。IPC resize 20×8→80×24 与 attach PTY resize 100×30 后 inspect 自洽。下限/上限 clamp：cols 20–400，rows 5–120。 |
| (c) 输入 | Backspace：`HELLO`+DEL+`X` → `HELLX`。左箭头后插入，不是盲目追加。Forward Delete `ESC[3~` 送达（随后 `HELLZX` 被 zsh 当命令）。`\\x03` 进 PTY，之后 `CTRLC-OK` 仍可执行。真换行 paste：`printf 'L1'` 与 `printf 'L2'` 都执行。依次 commit `你`+`好`+`😀` 完整出现。IPC 是 JSON 字符串，单帧必须是合法 UTF-8；attach `stdin.setEncoding("utf8")`，IME 字节分片由 Node 拼成完整字符再 `terminal.send`。 |
| (d) 焦点与退出 | 可写 banner：`Ctrl+] detaches. Ctrl+C goes to the shell.` Ctrl+] 退出码 0，PTY `DETACHED` 仍活。只读 banner：`Ctrl+] or Ctrl+C detaches`。只读键 `SHOULD-NOT-TYPE` 未进 PTY。只读 Ctrl+C 本地 detach 退出 0，不发 SIGINT。可写 Ctrl+C 走 `terminal.send` `\\u0003`（透传）。只读是 CLI 侧忽略，server 没有只读 principal。 |
| (e) 大字号/极小窗 | 20×5 短 banner 可读；屏幕内容（含中文/emoji）仍 dump 出来。极小窗下 banner 折行，不可避免占 1–2 行，但不覆盖 worker 快照（stderr vs stdout）。 |
| (f) 辅助技术 | `html lang=en`；`role=alert`；5 个 `aria-labelledby` 区块；3 个 `aria-label`；6 个具名 `type=button`；`<main>`；11/11 `th scope=col`；summary/history `aria-live`。live UI HTTP 同一 HTML。未跑 VoiceOver（无 GUI 自动化）；纯文本 JSON/inspect 可被屏幕阅读器当文本读。 |
| (g) 低性能 | daemon nice=19 时 8 路 inspect 全 `OK`，耗时 8ms，未误超时。 |
| (h) 语言与时区 | 宿主 C：PTY `LC_ALL="en_US.UTF-8"`（`LANG` 可能仍显示 `"C"`，LC_ALL 生效），`中文-C-HOST` 不乱码。`zh_CN.UTF-8` 原样保留，search `你好` count=1。宿主 `zh_CN.GBK`：`LC_ALL` 强制 `en_US.UTF-8`，`GBK-host-中文` 无 U+FFFD；`LANG` 可能仍显示 GBK，这是明确升级不是静默乱码。`created_at` 是 epoch ms（例 `1789230253566` = `2026-09-12T16:24:13.566Z`）；Shanghai `9/13/2026, 12:24:13 AM` vs UTC `9/12/2026, 4:24:13 PM` 显示不同，retention 用同一段经过毫秒，判断一致。 |
| (i) 运行环境 | Node **v26.8.1** 满足 `engines.node >=22.13.0`；arch **arm64**。`node-pty` 加载成功；prebuild `node_modules/node-pty/prebuilds/darwin-arm64`，`spawn-helper` mode 755。doctor `node_path`：**ok:true（信息项）**，文案 `Node is a Homebrew Cellar path that breaks on upgrade: /opt/homebrew/Cellar/node/26.8.1/bin/node`，与 `process.execPath` 一致。用户本机 daemon 实际由稳定路径 `/opt/homebrew/opt/node/bin/node` 启动（`resolveStableNodePath`）；worker 子进程的 execPath 仍解析到 Cellar，升级 node 后旧 Cellar 路径会失效——告警准确。 |

## 改了什么

- `apps/cli/ui-page.ts` — `<main>`、`th scope="col"`、`type="button"`、`aria-live`
- `apps/cli/attach.ts` — 窄窗短 banner（cols < 48）
- `apps/daemon/sessions.ts` — shutdown 优雅等待 1800→3500ms
- 实机脚本：`review-artifacts/loop-verify-14.mts`（含 TERM unset）

未 git commit，未 checkout / reset / stash。未动用户 daemon。

## 测试结果（方向 14/19）

```
npm run build              OK  (tsc -p tsconfig.json)
npm test                   OK  206 pass / 0 fail / 1 skip
npm run test:integration   OK  89 pass / 0 fail  (~175s)
live loop-verify-14.mts    OK  44 pass / 0 fail
```

未放宽任何官方断言。F05 / reconstruction cursor 的失败按产品竞态处理，修的是 shutdown 窗口，不是测试。

# LOOP_FINDINGS — 方向 15/19：部署、更新与版本回退

日期：2026-09-12  
范围：本仓库 macOS 实机。隔离 `TERMBRIDGE_HOME` + **隔离 LaunchAgent label**。未动用户 `io.termbridge.daemon`（pid 1107）与 `~/Library/Application Support/TermBridge`。生产 plist sha256 全程 `6f8b0821333174b4f0ceb81b274c234ce1d914b91dffefdc014eaec4a6a6bb22`。  
方法：对隔离 HOME 调用 `runInstall` / `runUninstall({purge:true})`、双实例并存、shutdown 中的 inspect、`git archive HEAD` 到临时树编译（不是 checkout 工作区）、v1 sqlite 迁移。脚本：`review-artifacts/loop-verify-15.mts`。末轮 **41/41 PASS**。

未对默认 HOME 跑 `termbridge install` / `uninstall --purge`：那会改写真实 LaunchAgent 与 `~/.codex`。该项记为「未在生产路径验证，隔离等价路径已验」。

## 怎么验证的

- 开始/每步/结束对比生产 plist sha256、launchd pid 1107、`~/Library/Application Support/TermBridge` 是否仍在
- (a) 干净临时 HOME 上 `runInstall`（源码已修：非默认 HOME 不写 `io.termbridge.daemon`、不写 `~/.codex`/`~/.grok`）
- (b) 缺 config.json、坏 JSON、`max_total=0`、`max_age_days=-3`、类型错误、`allowed_shells=[]`
- (c) 两个临时 HOME 同时 install，不同 label / plist / socket，双方 ping
- (d) 扫 `dist/`；读 `termbridged` wrapper
- (e) 对隔离 daemon `daemon.shutdown`，并行 inspect；停后再 inspect；再 `daemon start`
- (f) ping/health `protocol`；未知方法；假 socket 广告 protocol 99
- (g) 手写 `PRAGMA user_version=1` 的 sqlite，用当前 `Registry` 打开
- (h)(i) `git archive HEAD` 到临时目录 `tsc`，用 HEAD 的 `dist/apps/daemon/main.js` 读当前隔离 state（禁止 checkout/reset/stash）

## 发现了什么（已修）

### 1. 隔离 `TERMBRIDGE_HOME` 仍安装/卸载生产 LaunchAgent（历史事故）

**取证：** 修前 `LAUNCH_AGENT_LABEL` 与 `~/Library/LaunchAgents/io.termbridge.daemon.plist` 写死。隔离 HOME 跑 `install` 会 `bootout`/`bootstrap` 用户真实 agent。

**修复：**
- 非默认 HOME → label `io.termbridge.daemon.home-<12 hex>`，plist 写在 `$TERMBRIDGE_HOME/`，绝不写生产路径
- `TERMBRIDGE_LAUNCH_AGENT_LABEL=io.termbridge.daemon` 配非默认 HOME → 抛错拒绝
- 非默认 HOME 默认不写 `~/.codex` / `~/.grok` / 仓库 plugin 文件（`TERMBRIDGE_INSTALL_USER_DOTFILES=1` 才写）
- 无 manifest 的 uninstall 在非默认 HOME 下不拆用户 Codex/Grok

**再验：** 隔离 install 两次。生产 plist sha 不变、pid 仍 1107。隔离 label 例 `io.termbridge.daemon.home-3e5c60732c86`，doctor 文案用这个 label。unit：`isolated TERMBRIDGE_HOME must not use the production LaunchAgent plist`。

### 2. `uninstall --purge` 会删掉共享的 `/tmp/termbridge-<uid>/`

**取证：** 该目录按 uid 共享，里面同时有生产 socket 与隔离 socket。整目录 `rm` 会拔掉用户 daemon。

**修复：** purge 只 `rm` `pipeNameForUser()`（当前 HOME 的那一个 socket）。

**再验：** `h.purge-does-not-drop-shared-socket-dir`：生产 socket `/tmp/termbridge-501/termbridge-v1-347c31b3acaf2598.sock` purge 前后都在；隔离 HOME 被删。

### 3. 非法配置被静默夹紧，doctor 仍说 valid

**取证：** `max_total=0` / `max_age_days=-3` 变成默认 24 / 2，进程不崩，但 operator 看不出。

**修复：** `configClampWarnings()`；doctor `configuration` 把警告打出来。夹紧行为本身保留（`max_age_days=0` 不得清空日志，方向 2）。

**再验：** 警告含 `terminal.max_total=0 is invalid; using 24`、`retention.max_age_days=-3 is invalid; using 2`。空 `allowed_shells` 警告后 create → `UNSUPPORTED_SHELL`。坏 JSON / 错类型 → `configLoadError`（已有值则保住上次合法配置，F24）。

### 4. ping 广告 protocol，客户端不检查

**修复：** `ensureReady` 若广告了 `protocol` 且不等于 `PROTOCOL_VERSION`（1），抛 `PROTOCOL_MISMATCH`。缺字段则兼容旧 daemon。

**再验：** 真 daemon ping/health `protocol=1`。假 socket 广告 99 → `Incompatible daemon protocol 99 (client 1)`。未知方法 → `INVALID_ARGUMENT` / `Method not found`。

### 5. daemon 停掉后 inspect 抛 raw `ENOENT`，不是失败码

**修复：** `IpcSession.request` 把 connect 失败映射为 `DAEMON_UNAVAILABLE`。

**再验：** shutdown 后 inspect `{ok:false, code:"DAEMON_UNAVAILABLE", message:"connect ENOENT …"}`，没有挂起。

### 6. 干净 shutdown 之后 `daemon start` 对 LaunchAgent `kickstart` 是空操作

**取证：** `KeepAlive SuccessfulExit=false`，停干净后 job 仍 loaded 但不跑。`kickstart` 成功返回却不拉起进程，CLI 对着死 socket 等到 ENOENT。

**修复：** 仅当 **本 HOME 的 pid 还活着** 才 kickstart；否则（已停）改走 detached spawn。

**再验：** `e.restart-after-stop` 退出码 0，health `protocol=1`。

## 清单

| 项 | 结论 |
|---|---|
| (a) 全新环境 | 隔离 HOME 上 `runInstall` 一次成功：写出 bin wrapper、config、**HOME 内** plist 并 bootstrap 隔离 agent。缺 dist 仍报 `Run npm run build before installing TermBridge`。wrapper 无 node 时文案 `termbridge: node not found` + `exit 127`。**未**在默认 `~/Library/Application Support/TermBridge` 上跑 install（会改真实 LaunchAgent / `~/.codex`）。 |
| (b) 配置 | 缺文件 → 默认 + 警告。坏 JSON / 错类型 → `configLoadError`，不静默当新默认（已有合法缓存则沿用）。`max_total=0`、负 `max_age_days` 夹紧并警告。空 `allowed_shells` 运行时 `UNSUPPORTED_SHELL`；install 仍会 `repairUnusableAllowedShells`。 |
| (c) 隔离 | HOME / label / plist / socket 都随 HOME 变。两套并存均可 ping。生产 agent 未动。 |
| (d) dist / node 路径 | dist 186 个文件，含 daemon/cli/worker/mcp-server，无 tests/review-artifacts。wrapper 优先 `/opt/homebrew/opt/node/bin/node`，**不写 Cellar**。生产 daemon 正是这个 opt 路径。worker `execPath` 仍可能解析到 Cellar（Node 自己的解析）；升级 node 后旧 Cellar 会失效——doctor `node_path` 告警准确。建议：LaunchAgent/wrapper 继续用 opt 稳定路径；不要把 Cellar 写进 plist。 |
| (e) 发布中请求 | shutdown RPC 立即返回；并发 inspect 拿到当时快照或随后失败。停后 inspect = `DAEMON_UNAVAILABLE`。再 `daemon start` 恢复。tracked `sleep 30` 的 PTY 在 daemon stop（不 kill_workers）后由 worker 继续，直到下一轮 daemon 接管或删终端。 |
| (f) 协议 | 广告 `protocol=1`。不匹配则客户端拒绝。未知方法明确失败。没有多版本协商表，只有这一个数字。 |
| (g) sqlite | `user_version` 1→2：`CREATE IF NOT EXISTS` + `ALTER TABLE ADD` 四列。新代码读旧库成功。v1 风格 `SELECT id,name,status,generation` 在 v2 库上成功（加列兼容）。**没有**拒绝未知 `user_version` 的闸门；旧代码读新库只要不用新列就能活。无正式 downgrade 迁移脚本。 |
| (h) 回退 | 仓库不提交 dist。用 `git archive HEAD` 在临时树 `tsc`（工作区未 checkout）。HEAD daemon 能启动并 `terminal.list` 当前隔离 registry（1 个终端）。手工步骤：停当前 daemon → 用旧 `dist/apps/daemon/main.js` 且 **同一** `TERMBRIDGE_HOME` 启动。未把仓库里的 `dist/` 换成旧文件。 |
| (i) 回退后数据 | HEAD daemon 读现有 terminals.db / diagnostics.jsonl 未崩。schema 只加列。checkpoint 与 tblog 仍是现有格式。若未来做破坏性 schema，旧二进制会不认识——当前没有这条路径。 |

## 改了什么

- `packages/security/index.ts` — `defaultStateRoot` / `launchAgentLabel` / `launchAgentPlistPath` / `shouldInstallUserIntegrations` / `configClampWarnings`
- `apps/cli/launch-agent.ts` — 用动态 label/path
- `apps/cli/install.ts` — 非默认 HOME 不写用户 dotfiles；purge 只删本实例 socket
- `apps/daemon/doctor.ts` — 隔离 label；配置警告
- `packages/ipc-client/index.ts` — protocol 检查；connect → `DAEMON_UNAVAILABLE`；死后不 kickstart 空转
- `packages/protocol/index.ts` — `PROTOCOL_MISMATCH`
- 测试：`tests/unit/macos-platform.test.ts`、`tests/unit/config.test.ts`、`tests/macos-launch-agent.ts`
- 实机脚本：`review-artifacts/loop-verify-15.mts`

未 git commit，未 checkout / reset / stash。未动用户 daemon。

## 测试结果（方向 15/19）

```
npm run build              OK  (tsc -p tsconfig.json)
npm test                   OK  208 pass / 0 fail / 1 skip
npm run test:integration   OK  89 pass / 0 fail  (~174s)
live loop-verify-15.mts    OK  41 pass / 0 fail
production plist sha256    unchanged  6f8b0821…bb22  pid 1107
```

# LOOP_FINDINGS — 方向 16/19：日志、监控与问题定位

日期：2026-09-12  
范围：隔离 `TERMBRIDGE_HOME`。未动用户 `io.termbridge.daemon`（pid 1107）。  
方法：CLI + IPC 真跑 create/send/run/lease/stop/delete/respawn，注入 SIGKILL worker、chmod 0400 sqlite、SIGSTOP daemon，扫 audit sqlite / daemon.log / worker log / tblog / diagnostics.jsonl / doctor / diagnostics bundle。脚本：`review-artifacts/loop-verify-16.mts`。末轮 **35/35 PASS**。

## 怎么验证的

- (a) create / send / `terminal.run` / lease / CONTROL_CONFLICT / AUTH_SCOPE_DENIED / AUTH_FAILED / 热改 config.json / force stop / 同名 respawn / delete；`audit.list` + `SELECT` audit_events
- (b) daemon.log 首行、diagnostics.jsonl `daemon_start`/`worker_exit`、force_stop 的 generation 与 version
- (c) 用 terminal id 和 run_id 扫 jsonl、tblog、exit.json、`command_runs`
- (d) `terminal.diagnostics` 与 `bundle=true`；`TERMBRIDGE_CACHE_STATS=1` 的 ping.cache
- (e) SIGKILL worker；chmod 0400 `terminals.db`；SIGSTOP daemon 2s 后 health
- (f) 扫 daemon.log / jsonl 有无 osascript/alert
- (g) 写入 7000 条 diagnostics.jsonl（pad 180 字节）看 1MiB 轮转
- (h) 秘密命令 `TB16_SECRET_CMD_9f3a` 与 auth.token 是否出现在各表面

## 发现了什么（已修）

### 1. audit 只记成功，权限拒绝没有行

**取证：** `CONTROL_CONFLICT`、`AUTH_FAILED`、`AUTH_SCOPE_DENIED` 都发生了，`audit.list` 失败码列表为空。字段只有 `id, timestamp, client_id, terminal_id, action, argument_digest, result_code`。

**修复：** IPC 在 AUTH_FAILED 以及 dispatch 返回 `AUTH_SCOPE_DENIED` / `CONTROL_CONFLICT` / `PATH_NOT_ALLOWED` 时写 audit。

**再验：** `ping:AUTH_FAILED`、`inspect:AUTH_SCOPE_DENIED`、`send:CONTROL_CONFLICT` 出现在 sqlite。send 成功仍是 digest `02a6b9fff04c0920`，不是命令原文。

### 2. health 永远 `ok: true`；worker 死后 doctor 也笼统健康

**取证：** SIGKILL worker 并等心跳后：`health.ok=true` 且 `workers:[]`（live map 已清空）。doctor `ok:true` 同时 `code:STALE_REGISTRY`（lost_terminals 已是 findings.ok=false，总开关却仍绿）。chmod 0400 后 create 仍成功（进程已打开的 sqlite fd），doctor 只检查文件存在。

**修复：**
- `health.ok` 要求：独立进程、IPC listening、db 存在且 `W_OK`、无死 live worker、无 LOST 终端。并返回 `workers_unreachable` / `lost_terminals` / `registry_writable`。
- doctor 增加 `registry_writable`；`daemonHealthy` 纳入 writable、dead workers、LOST。

**再验：** chmod 0400 → `registry_writable.ok=false`，`health.registry_writable=false`（create 仍可能成功，因为 fd 已打开——这是内核语义，已写进证据）。杀 worker → `health.ok=false`、`doctor.ok=false` / `STALE_REGISTRY`。SIGSTOP → `DAEMON_UNAVAILABLE` / `IPC timeout` 2002ms，不是假 ok。

## 清单

| 项 | 结论 |
|---|---|
| (a) 关键操作 | **有：** create/send/stop/delete/respawn/lease 成功。修后还有 AUTH_FAILED / CONTROL_CONFLICT / AUTH_SCOPE_DENIED。**缺（建议，未加列）：** generation、operation_id、run_id；lease release；config 热加载（mtime 生效但无 audit 行）。argument_digest 是 sha256 前 16 位。 |
| (b) 错误上下文 | diagnostics.jsonl：`at`、`kind`、`id`、`generation`、`outcome`、`version`（daemon_start）、`pid`。daemon.log：ISO 时间、版本、pid、pipe。失败原因在 jsonl 用 `classifyError` 词表，不引原文。worker 日志常为 0 字节（stderr）。定位 force_stop 够用；定位一次 send 失败要靠修后的 audit。 |
| (c) 跨模块追踪 | 终端 id 贯穿 jsonl、`state/logs/<id>/<gen>/`、audit.terminal_id。run_id / operation_id 在 `command_runs`（含 command 全文 JSON），**不在 audit**。没有单一 span id。建议：audit 加 generation + 可选 run_id，而不是另做 tracing 系统。 |
| (d) 指标 | diagnostics 有 pending_bytes、output_dropped_bytes、persistence_state、reconnect_attempts、memory_bytes、audit queue、mixed_builds。`TERMBRIDGE_CACHE_STATS=1` 时 ping 带 cache hits/misses。**没有**错误率、RPC 延迟直方图、吞吐、run 排队时长时序（command_runs 的 created_at/started_at 可事后相减）。建议：保持拉取模型，不要上 Prometheus。 |
| (e) 健康检查 | 修前半死仍绿。修后：全 worker 失联/LOST → health/doctor 不健康；sqlite 去写权限 → `registry_writable=false`；IPC SIGSTOP → 客户端 2s 超时 `DAEMON_UNAVAILABLE`（进程无法自报，这是预期）。**不建议**加内部 watchdog。 |
| (f) 告警 | **没有主动渠道**（无 osascript、无 webhook、无 launchd WatchPaths）。磁盘将满、retention、worker 反复重启、QUEUED 过久、job_survived/worker_lost 增长，只能人拉 `diagnostics log --summary`、doctor、jsonl。建议：文档写清拉取入口；不要现在做推送。 |
| (g) 日志容量 | daemon.log 2MiB 一轮、一行 ~132 字符。launch-agent.log 每次 daemon 启动截断。worker `*.log` 是 stderr，实测 0 字节。diagnostics.jsonl **1MiB 轮转、只留 `.1`**：7000 条填充后 live 631256、有 `.1`、无 `.2`、最后一条 `loop16_marker`。audit 7 天或 5000 行 prune。 |
| (h) 敏感信息 | token 不在 daemon.log / jsonl / audit / bundle。命令明文不在 audit（digest）和 bundle（`omitted` 含 commands/tokens/paths）。**tblog 有命令输出**（产品功能）。`command_runs.record` JSON **有完整 command**（跑命令结果所必需）。doctor 非 bundle 含 `state_root` 绝对路径（运维视图）。jsonl 不记输出。 |

## 建议（现在不加）

- audit 表加 `generation` / 可选 `run_id`，config 热加载记一行 `config_reload`
- 错误率、延迟、QUEUED 时长：用现有 command_runs + diagnostics 抽样，不上新时序库
- 告警：文档化 `termbridge diagnostics log --summary` 与 doctor；不做推送
- IPC 卡死：客户端超时即信号；不加 daemon 内 watchdog
- worker.log 结构化：收益低（事件已在 jsonl / tblog）

## 改了什么

- `apps/daemon/ipc.ts` — 拒绝类 audit；health 不再永远 ok
- `apps/daemon/doctor.ts` — `registry_writable`；LOST / 死 worker / 只读库 → 总开关不健康
- 实机脚本：`review-artifacts/loop-verify-16.mts`

未 git commit，未 checkout / reset / stash。未动用户 daemon。

## 测试结果（方向 16/19）

```
npm run build              OK
npm test                   OK  208 pass / 0 fail / 1 skip
npm run test:integration   OK  89 pass / 0 fail  (~175s)
live loop-verify-16.mts    OK  35 pass / 0 fail
```

# LOOP_FINDINGS — 方向 17/19：备份与灾难恢复

日期：2026-09-12  
范围：隔离 `TERMBRIDGE_HOME`。破坏与恢复只打临时树。未动用户 daemon pid 1107、真实 state、真实 LaunchAgent。  
方法：停 daemon 后 `cp -a` 整棵 HOME 为备份；分别删 sqlite、截断 tblog、删 checkpoint、损坏 exit.json，再从备份恢复；局部恢复单代日志与单条 terminals 行。脚本：`review-artifacts/loop-verify-17.mts`。末轮 **23/23 PASS**。

**未验证：** 在用户默认 `~/Library/Application Support/TermBridge` 上跑 install 以改写真实 Time Machine 排除（会碰生产 HOME）。现有已安装用户仍可能整棵 `state/` 被排除，直到他们重新 install 或手工 `tmutil removeexclusion`。

## 怎么验证的

- 创建带唯一 marker 的终端 + tracked run，force stop 成 EXITED，`history export`
- 停 daemon，复制整棵 HOME
- 破坏：删 `terminals.db(+wal/shm)`；truncate tblog 到 8 字节；删 `checkpoint.json`；exit.json 写成 `{not-json`
- 恢复：整树拷回；只拷一代 `state/logs/<id>/<gen>`；从备份 sqlite `INSERT` 一行 terminals
- `delete --keep-logs` 后 history_read
- doctor `orphan_logs` / `orphan_rows`
- unit：Application Support 路径下 `tmutil isexcluded`：`state/` Included，`state/workers` Excluded

## 发现了什么（已修）

### 1. Time Machine 把不可再生的 recovery set 整棵排除了

**取证 / 设计错误：** `excludeVolatileStateFromBackups` 对整个 `state/` 做 `tmutil addexclusion`，注释写「重启后重建、不必备份」。实际 `state/` 里是 registry sqlite、tblog、checkpoint、exit.json、command run 文件——**重启后仍在磁盘上**，PTY 才不跨重启。INSTALL.md 也写了「这些数据本来就不跨重启存活」。

后果：依赖 Time Machine 的用户，磁盘坏了会丢掉全部历史输出和 run 结果。config.json / auth.token / diagnostics.jsonl 在 HOME 根下，不在 `state/`，反而会被备份。

**修复：** TM 只排除 `state/workers/`（运行时 pid/stderr）。安装时 `removeexclusion` 整棵 `state/`，清掉旧策略。Spotlight 不索引改为打在 `state/logs/`（大、追加写）。文档同步。

**再验：** unit `Mac keeps the volatile state tree…`：`state/` Included，`workers` Excluded，logs 有 `.metadata_never_index`。隔离 HOME 在 `/var/folders`，macOS 对 tmpdir 一律 Excluded——那是系统策略，不是产品排除。

### 2. 每次 retention sweep / daemon 启动会删掉 EXITED 终端的 checkpoint

**取证：** 从备份恢复 `checkpoint.json` 后 `existedAfterCopy=true`，daemon 一启动文件消失（`existsAfterStart=false`）。`sweepScreenCheckpoints` 只保护 **当前活着的 worker id**，EXITED/LOST/`keep_logs` 的屏幕树被当成垃圾。

**修复：** 保护 `registry.allIds()`（含 DELETED）。没有 terminals 行的孤儿屏幕仍会清。

**再验：** 恢复后启动，checkpoint 仍在；EXITED inspect 能读到可见行含 `TB17-MARK-…`。

## 清单

| 项 | 结论 |
|---|---|
| (a) 备份范围 | **丢了不能重建：** `state/terminals.db`（终端、generation、runs、audit、activity）、`state/logs/**`（tblog+index）、`state/commands/**`（run 文件）、`auth.token`、`config.json`（若改过）。**可再生：** socket、`daemon.pid`、`run/` 锁、`state/workers/*.json`（进程没了就无意义）。checkpoint 可从 tblog 部分重建屏幕，但 inspect 的可见窗依赖它。**产品自带备份：** 无 `backup`/`restore` 命令。`history export` 只导出 **一个 generation 的纯文本/HTML**，不含 registry/runs/token。 |
| (b) 新鲜度 | 修前：Time Machine 不备份 `state/` → 最坏丢掉全部会话历史（retention 窗口内的全部 tblog + sqlite）。HOME 根的 token/config/jsonl 仍在 TM 里，不够用。修后：新 install 会备份 registry+tblog；**已安装用户需重新 install 或手工 removeexclusion**。rsync 整棵 HOME 才是完整备份。 |
| (c) 独立性 | 产品无第二副本。本验证的备份与 live 同盘（`/`）。daemon 崩溃不伤已 fsync 的 sqlite/tblog；磁盘写坏会备份和主数据一起没。建议：把 HOME rsync 到另一卷，不要只靠同盘 Time Machine。 |
| (d) 实际恢复 | **删 sqlite：** list 空、history NOT_FOUND、doctor `orphan_logs`。恢复 db 后 list/history/runs 回来，orphan 清。拷贝 8–21ms。 **截断 tblog：** history `gap:true`、marker 消失。恢复后 marker 在、`gap:false`。 **删 checkpoint（修后）：** inspect 仍 `TERMINAL_EXITED`、screen 空；恢复后可见行含 marker。 **坏 exit.json：** inspect 仍用 **registry 里已写入的 exit**（`output_complete:true`），sidecar 只在 daemon 未记下退出时有用。恢复后文件可再 parse。 |
| (e) 耗时 | 整树恢复 copy **6–21ms** + daemon start **~250ms**，合计 **~260ms**（隔离小数据）。主要时间在拉起 daemon/IPC，不是拷文件。 |
| (f) 误删 | 单代日志目录删了 → `Logs were not retained`；只把该目录从备份拷回即可（2ms），不必整树回滚。SQL 删一行 terminals → doctor `orphan_logs`+`orphan_rows`；从备份 sqlite INSERT 该行即可。单 checkpoint 无专用命令，拷文件。`delete --keep-logs`：list 不可见，`history_read` 仍可读该 generation。 |
| (g) 一致性 | 整树恢复与单行 INSERT 后 doctor orphans=[]，list id 与备份一致。删 sqlite 留下的 log 目录会被 orphan 检测抓住。 |

## 建议（现在不加）

- 不要做 `termbridge backup` 子命令；文档写清：停 daemon 后复制整棵 `TERMBRIDGE_HOME`（至少 `state/`、`auth.token`、`config.json`）
- 已安装用户：`tmutil removeexclusion "$HOME/Library/Application Support/TermBridge/state"`，或重新 `install`
- 离线备份放到另一块盘；Time Machine 不是跨盘副本
- 单行/单代恢复保持手工 sqlite/`cp`；不必做交互式向导

## 改了什么

- `packages/security/index.ts` — TM 只排除 workers；撤销整棵 state 排除；Spotlight 标在 logs/
- `apps/daemon/sessions.ts` — sweep 保护所有 registry id 的 checkpoint
- `apps/cli/install.ts`、README、`docs/INSTALL.md`、`docs/UNINSTALL.md`
- `tests/unit/macos-platform.test.ts`
- 实机脚本：`review-artifacts/loop-verify-17.mts`

未 git commit，未 checkout / reset / stash。未动用户 daemon / 真实 TM 排除。

## 测试结果（方向 17/19）

```
npm run build              OK
npm test                   OK  208 pass / 0 fail / 1 skip
npm run test:integration   OK  89 pass / 0 fail  (~175s)
live loop-verify-17.mts    OK  23 pass / 0 fail
```

# LOOP_FINDINGS — 方向 18/19：容量、扩展与运行成本

日期：2026-09-12  
范围：隔离 `TERMBRIDGE_HOME`（含 24MB APFS 磁盘镜像）。压力未打用户 daemon pid 1107 / workers 1577、1645，也未触碰 `io.termbridge.daemon`。峰值终端数用 `max_total=8`（默认 24），避免把本机真实实例和长跑终端挤垮。  
方法：`review-artifacts/loop-verify-18.mts`（21/21）、`loop-verify-18b.mts`（11/11）、`loop-verify-18-search-miss.mts`（命中/miss/晚命中对照）。资源数字来自 `ps` RSS/`pcpu`/`time`、`lsof` 句柄、`du`、`performance.now()`。

**未验证：** 默认 `max_total=24` 且全部高速输出（会与生产抢 CPU/内存）；物理系统盘写满；cgroup / `ulimit -v` 内存耗尽（macOS 上 `-v` 无效，灌内存会伤生产）。句柄耗尽用隔离 `ulimit -n 28`；磁盘满用 24MB 镜像。

## 怎么验证的

- 1 空闲 / 4 中等（各 400 行）/ 8 上限高速（各 250 行）下采样 daemon+worker RSS、CPU、fd、inspect P95
- 40 路并行 inspect 打满单 socket inflight
- 超过 `max_total=8` 的 create
- 安静终端 inspect vs 兄弟终端 8000 行 burst / `yes`
- 0.5 / 2 / 8 / ~18MB 日志上的 `history_search`；另做 8MB 上 early-hit / miss / late-hit
- 热更新 `max_total` 8→12；热更新 `max_disk_mb_total` 80→2
- 单次 create / tracked run / 32KB `history_read` / 20MB 生成+search 的 wall 与 `ps` CPU
- `ulimit -n 28` 嵌套 daemon；24MB APFS 镜像填到 ENOSPC

## 发现了什么（已修）

### 1. inflight 打满和 OS 资源错误曾报成 `INVALID_ARGUMENT`

**取证：** 单 socket 40 个并行 inspect：32 个成功，多出来的被拒。修前码是 `INVALID_ARGUMENT`（“too many in-flight requests”），和参数错误混在一起。`ulimit -n 28` 下 create 在写 `*.boot.json.*.tmp` 时 `EMFILE`，同样被收成参数错误。

**修复：** `ReasonCode.RESOURCE_EXHAUSTED`。IPC inflight>32 立即失败（不排队）。uncaught `EMFILE|ENFILE|ENOSPC|ENOMEM` 映射到同一码。Worker JSON-RPC catch 同样映射。

**再验：** 40 inspect → `OK:32` + `RESOURCE_EXHAUSTED:8`。ulimit 28：成功 create 6 个后 `RESOURCE_EXHAUSTED EMFILE`。

### 2. 热更新 retention 配额打不到已运行的 worker

**取证：** daemon `sweepLogs` **保护活着的 worker 日志目录**（避免和写者抢 index）。worker 原先把 `maxDiskBytes = max_disk_mb_total/max_total` **在 spawn 时拷死**。把 `max_disk_mb_total` 从 80 改成 2 再 burst，`output_dropped_bytes` 仍为 0，磁盘不降。

**修复：** worker 的 retention 对象用 getter 每次 prune 重读 `loadConfig()`（drain 后和 60s timer 都会 prune）。

**再验：** 约 20MB 日志后再改 80→2 并追加写入：该代日志目录 **27496 KB → 3684 KB**，inspect 仍 OK。unit：`a live retention object is re-read on prune…`。

### 3. 磁盘满时 tracked run 的 sidecar 写入失败，wait_run 可能被过期 QUEUED 文件打回

**取证：** 24MB 镜像 filler 触发 `ENOSPC`。已有终端 inspect 仍 OK，`KEEP-ME` 还在 scrollback，daemon 没崩。但 `command_integration.last_error` 是 `ENOSPC … rename '….json.tmp' -> '….json'`。`terminal.run` 仍返回 `ok:true` QUEUED（命令其实跑完了，屏幕上有 `XXX…`）。`wait_run` 会 `readSavedRun` 覆盖内存状态，过期 QUEUED sidecar 能把已经完成的 run 打回去。

**修复：** `save()` 在 persist 失败时仍 `io.changed` 通知 daemon；初始 json 失败则 `RESOURCE_EXHAUSTED`、不把命令送进 PTY。`preferRunSnapshot`：已结束的内存/sqlite 行不被未结束的磁盘快照覆盖。

**再验：** unit `preferRunSnapshot keeps a finished memory row…`。镜像上的 ENOSPC 路径在修前已取证；修后未再灌满镜像（避免重复压生产机）。

## 清单

| 项 | 结论 |
|---|---|
| (a) 正常与峰值 | **1 idle：** inspect P50 **3.2ms** / P95 **13.8ms**；daemon RSS **94MB**、fd **57**、`pcpu` 启动瞬间 8.6% 后回落；1 worker RSS **71MB**。 **4 medium（400 行后）：** inspect P50 **3.6ms** / P95 **11.6ms**、0 error；daemon **97MB** / fd **60** / 0.5%；4 worker 合计 **292MB**（约 73–76MB/个）。 **8 high（250 行后，隔离上限）：** inspect P50 **3.5ms** / P95 **14.2ms**、0 error；daemon **100MB** / fd **64** / 1.2%；8 worker 合计 **588MB**。search/flood 之后 daemon 短时 **38% CPU、153MB RSS**；单个 flood worker **50–65%**（`yes` 时 **87%**、RSS **176MB**）。CPU 在 burst 结束后很快回到个位数。 |
| (b) 容量拐点 | **终端数：** inspect P95 idle 13.8 / n=4 11.6 / n=8 14.2，**未到 3× idle**。拐点 **>8**（本机、250–400 行 burst）。默认 24 全高速 **未验证**。外推：worker ≈75MB × 24 ≈ **1.8GB**，内存会先于 inspect 延迟见顶。 **并发 RPC：** 单 socket 上限 **32**；第 33 个起 **立即 `RESOURCE_EXHAUSTED`**（不排队）。40 路 inflight 完成 P95 **36ms**，32 成功 / 8 拒绝。多 socket 各 32，**无全局 cap**。 **日志量：** 0.5MB search P95 **20ms**；2MB **40ms**（约 2×，第一级变慢）；8MB **61ms**；~18MB search-only P50 **47ms** / P95 **60ms**，0 error。8MB miss 全扫（无命中）warm **17–24ms**；晚命中 **17–19ms**。search 在本机到 **18MB 仍无错误拐点**；P95 明显变差的第一档是 **~2MB 保留量**。 |
| (c) 过载 | 超过 `max_total` → 清楚的 **`TERMINAL_LIMIT`**（“Active terminal limit reached (8). Stop or delete…” + recovery）。并发 RPC：**失败不排队、不限流窗口**。额外保护：worker OutputPump `HIGH_WATER` **64KB** 暂停 PTY，`MAX_PENDING` **8MB** 再丢字节（`output_dropped_bytes`）；claim 队列 **16**。daemon stop **不杀 worker**，再 start 会 re-adopt，仍占 `max_total`。 |
| (d) 吵邻居 | 8000 行 burst：安静终端 inspect P95 **2.2ms → 3.1ms**（**1.39×**），仍 <5ms，0 error。`yes` ~0.4s+：期间 P95 **2.7→2.3ms**（不升），noisy worker **87% CPU / 176MB**；结束后安静 P95 **5.7ms**（**2.1×**）。**一个高速终端能占满该 worker 的一核，但 inspect 走 daemon 跨进程，不会占满整个 daemon。** 量化影响：inspect 慢 **1.4–2.1×**，绝对值仍是个位数毫秒。 |
| (e) 扩容效果 | `max_total` 8→12 热更新立刻允许 create，新终端 inspect P95 **2.6ms**。热更新 `max_disk` 80→2 在修后于下一次 write/prune 回收活日志（27.5MB→3.6MB）。本机 n=8 + 18MB search **还不是 sqlite 锁或磁盘 IO 瓶颈**（inspect 仍 ~14ms）。先碰到的是 **每 worker 一个 Node 进程的 PTY 解码 CPU（yes 87%）和 ~75MB RSS × N**。daemon 单线程在 40 inspect / 18MB search 时 CPU 零点几秒，未成为拐点。 |
| (f) 单次操作 | **create：** wall **180ms**；daemon CPU +**0.01s**；新 worker CPU **0.13s**、RSS **86MB**；HOME +**80KB**。 **tracked `printf`：** wall **91–171ms**；`ps time` 增量低于 0.01s。 **32KB `history_read`（真有 20MB 日志）：** wall **3.6ms**，返回 **32432 B**、`truncated:true`；daemon +0.01s，worker 0（daemon 只读打开 store）。 **~18MB 日志 search（5 次，命中靠前）：** P50 **47ms** / P95 **60ms**；5 次合计 daemon CPU **0.32s**（约 64ms/次），worker 0。生成这 18MB：wall **777ms**，worker CPU **0.81s**，日志 +**18460 KB**。磁盘 IO 无独立 `fs_usage` 计数；create/read 的 `du` 增量如上，search 不增加日志体积。 |
| (g) 持续增长 | 隔离 9 终端 HOME **14.1MB**（约 **1.56MB/终端**，含 sqlite/screen）。按 2MB/终端/天 × 8 = **16MB/天**：隔离 cap 80MB → **~5 天**触顶（若 sweep 能收）；默认 200MB → **~12.5 天**。`max_age_days=2` 通常先到。daemon sweep **60s**，且不删活 worker 目录；真正回收靠 worker prune。修后降低配额会在下次写入/60s sweep 生效。默认 24 终端若都写到 per-worker 份额（200/24≈8.3MB），合计贴着 200MB。 |
| (h) 额度耗尽 | **终端数：** `TERMINAL_LIMIT`，已有会话不动。 **句柄：** ulimit 28 → 6 个 create 后明确 `RESOURCE_EXHAUSTED EMFILE`（boot.json tmp），daemon 未崩。 **磁盘：** 24MB 镜像 filler **ENOSPC**；df 仍余 **1648KB**（APFS 预留，94%）。已有 inspect OK，`KEEP-ME` 仍在；小输出仍可写 journal（`persistence_state=healthy`）；tracked run 的 json rename 报 ENOSPC（`command_integration.last_error`）。**没有崩，也没有把已有 tblog 抹掉。** 修后初始 persist 失败会变成 `RESOURCE_EXHAUSTED` 且不送 PTY。 **内存耗尽：未验证**（原因：macOS `ulimit -v` 无效；灌 RAM 会伤 pid 1107）。 |

## 建议（现在不加）

- 不要把默认 `max_total` 从 24 再往上调到三位数：成本几乎是 **~75MB RSS/worker**，不是 sqlite
- 文档写清：inflight **每连接 32、超额失败**；多客户端可叠加
- 活日志只由 **该 worker** 按 `max_disk/max_total` 回收；只改配置不够，要等 prune（写或 60s）
- 磁盘满时看 `command_integration.last_error` / `RESOURCE_EXHAUSTED`，不要假设 `run` 的 QUEUED 一定落了 json

## 改了什么

- `packages/protocol/index.ts` — `ReasonCode.RESOURCE_EXHAUSTED`
- `apps/daemon/ipc.ts` — inflight>32 与 EMFILE/ENOSPC/ENOMEM 映射
- `apps/worker/main.ts` — retention getter；worker RPC catch 映射资源错误
- `apps/worker/command-runner.ts` — persist 失败仍通知 daemon；初始失败 `RESOURCE_EXHAUSTED`
- `apps/daemon/features.ts` + `packages/command-runs/index.ts` — `preferRunSnapshot`
- unit：`protocol.test.ts`、`output-store.test.ts`、`command-runs.test.ts`
- 实机脚本：`review-artifacts/loop-verify-18.mts`、`loop-verify-18b.mts`、`loop-verify-18-search-miss.mts`

未 git commit，未 checkout / reset / stash。未动用户 daemon。生产 pid 1107/1577/1645 全程仍在；隔离负载后 RSS 变化约 −128 / −384 / +288 KB。

## 测试结果（方向 18/19）

```
npm run build              OK
npm test                   OK  211 pass / 0 fail / 1 skip
npm run test:integration   OK  89 pass / 0 fail  (~176s)
live loop-verify-18.mts    OK  21 pass / 0 fail
live loop-verify-18b.mts   OK  11 pass / 0 fail
```

# LOOP_FINDINGS — 方向 19/19：测试覆盖、代码质量与交接

日期：2026-09-12  
范围：本仓库 macOS。隔离 HOME 实跑核心/异常路径。回归回退用 search_replace 临时改产品再改回，**没有** git checkout/reset/stash。未动 pid 1107 / LaunchAgent plist（sha256 仍 `6f8b0821333174b4f0ceb81b274c234ce1d914b91dffefdc014eaec4a6a6bb22`）。  
方法：`review-artifacts/loop-verify-19.mts` **17/17**；三份官方单测回退变红再恢复；干净目录 `npm ci`+build；补官方回归并改弱断言。

## 怎么验证的

- 隔离 daemon 真走 create → send 带 marker → inspect/read 含 marker → tracked run exit 0 → daemon stop 后 worker 仍在 → start 后同 id inspect → force stop/delete
- 异常：`RUN_BUSY`、`GENERATION_MISMATCH`、idle soft stop 仍 RUNNING、kill worker → LOST 且 `health.ok=false`
- 回退三处修复跑对应单测看红，再改回绿（见 `loop-verify-19-revert-proof.json`）
- `/tmp/tb-ci-rqNe/src`：rsync 无 node_modules/dist/.git，`npm ci --cache` 新缓存，`npm run build`，`node-pty.spawn(/bin/zsh)` exit 0

## 清单

| 项 | 结论 |
|---|---|
| (a) 核心流程 | **有真实用例且本轮实跑。** 官方：`daemon.test.ts` create/send/inspect/read/stop/delete；`command-runs.test.ts` run；`extensions.test.ts` daemon reconstruction；`m2-persistence` 双 cursor；`worker-loss` 管道断开再 adopt。实机 19：marker 出现在 inspect+read，run exit 0，stop 后 worker pid 仍在，restart 后同 id RUNNING。 |
| (b) 异常路径 | **worker 死亡：** `worker-loss-invariant` + 实机 health.ok=false / LOST / `lost_terminals=1`。 **reconnect 拒绝：** `failed adoption ping 1/2` handshake failed → live 空。 **磁盘满/EMFILE：** 官方套件没有 ulimit/镜像（会伤机器）；方向 18 实机已做。 **RUN_BUSY：** command-runs + 实机 sleep 后第二 run。 **soft stop 打空：** posix `interruptForegroundGroup` 对 idle 返回 false；实机 idle stop 后仍 RUNNING。 **generation 不匹配：** report-regressions F22、extensions read、实机 send。 |
| (c) 回归会红 | 挑 3 个官方单测临时改回旧行为（无 git）：① `currentAuthToken` 缓存 → `config.test.ts` **红**（旧 token ≠ 旋转后）。② TM `tmutilExclude(state)` → `macos-platform.test.ts` **红**（logs 没有 never-index）。③ `preferRunSnapshot` 总用 disk → `command-runs.test.ts` **红**（QUEUED 覆盖 COMPLETED）。改回后 18/18 绿。本轮还补了会红的官方用例：40 wait → 32 `WAIT_TIMEOUT` + 8 `RESOURCE_EXHAUSTED`；EXITED checkpoint 经 `sweepLogs` 仍在、无 registry 行的被删；worker 死后 `health.ok===false`。 |
| (d) 测试真实性 | **已改最严重的：** MCP create 只断言 `ok:true` → 校验 name/generation/id，wait_run 的 command 与 inspect 含 `mcp-run-done`。protocol `RESOURCE_EXHAUSTED` 常量测试太弱 → 官方 inflight 用例打满 32。 **未改、列出：** `review-fixes` doctor 用 stub list（测的是项目隔离不是活进程）；`codex-app-server` 用 fakeThread（无本机 app-server）；大量 `sleep` 是等 PTY 出现文本，不是假绿。 **events 断言：曾放宽，已改回严格。** 见下方「events 断言合规」。 |
| (e) 遗留 | 产品 `apps/`/`packages/` **无 TODO/FIXME/HACK、无 console.log 调试、无注释掉的旧实现、无假数据按钮。** UI “No history loaded / Choose a terminal” 是空状态文案，留。SQL `placeholders` 是绑定参数，留。posix 测试 `// leave the placeholder` 是 ps 失败时的诊断字符串，留。根目录 `FIX_REPORT_*.md`、`PERFORMANCE_*`、`STABILITY_*`、`PROJECT_REVIEW_*`、`LOOP_FINDINGS.md`、`review-artifacts/` 是本轮审计材料，**不进安装包，留作交接**。未删以免丢掉取证。 |
| (f) 状态权威 | **身份/状态/generation/exit：** registry sqlite 权威；EXITED inspect 用 registry 即使 `exit.json` 坏了。 **活着的输出：** worker 内存 + tblog（worker 独占写）；daemon 只读打开。 **inspect 可见窗：** 活 worker 的 ScreenModel；死/断线用 checkpoint，缺则 screen 空但 history 仍可从 tblog 读。 **tracked run：** sqlite activity 是 wait_run 权威；sidecar json 可能落后。`preferRunSnapshot`：已结束的内存/sqlite **不能**被未结束 sidecar 打回。 **worker meta json：** 可再生，只表示 pid。 **lease：** 连接内存，断线释放。冲突时以持有该 socket 的 client_id 为准。 |
| (g) 构建 | `package.json` `engines.node: >=22.13.0`。干净目录 `/tmp/tb-ci-rqNe/src`：`npm ci`（25 packages，0 vuln）+ `tsc` **CI_OK**。本机 Node v26.8.1。`node-pty.spawn('/bin/zsh')` 打印 ok 后 exit 0。npm 11 提示 esbuild/fsevents/node-pty 的 install-scripts 未在 allow 列表；本包 `postinstall` 的 `prepare-pty.mjs` 仍跑了。无缓存 `--cache` 指向该临时目录。 |
| (h) 交接文档 | 原先 INSTALL/TROUBLESHOOTING/README 有启动和部分故障，**缺**配置项表、回退步骤、备份拷贝法、inflight/TERMINAL_LIMIT。已补 `docs/HANDOFF.md`，README/INSTALL/TROUBLESHOOTING 加了链接和 `RESOURCE_EXHAUSTED` / `TERMINAL_LIMIT` 行。 |

## 改了什么（方向 19）

- 官方回归：`terminal-limit-keep-logs.test.ts` inflight + EXITED checkpoint；`worker-loss-invariant.test.ts` health 非 ok；`mcp.test.ts` 校验 name/输出
- `extensions.test.ts` reconstruction：`next_cursor` 之后 `events.length === 0`（曾放宽，已改回）
- `docs/HANDOFF.md`；README / INSTALL / TROUBLESHOOTING 链接
- 实机：`review-artifacts/loop-verify-19.mts`

未 git commit，未 checkout / reset / stash。回退探测已全部还原。

## 测试结果（方向 19/19）

```
npm run build              OK
npm test                   OK  211 pass / 0 fail / 1 skip
npm run test:integration   OK  91 pass / 0 fail  (~179s)
live loop-verify-19.mts    OK  17 pass / 0 fail
clean npm ci + build       OK  /tmp/tb-ci-rqNe/src
revert-proofs              3/3 先红后绿
```

# LOOP_FINDINGS — 方向 19 附加：孤儿 worker 自终止

日期：2026-09-12  
取证：监控发现 42 个 `apps/worker/main.ts` 进程 PPID=1，合计 RSS ~2.7GB，HOME 前缀 `tb-loop18-fd-*`。生产 `dist/apps/worker/main.js` pid 1577/1645 未动。

## (1) 产品行为，不是「只有测试没杀干净」

Worker 原先只有一条自终止：`TERMBRIDGE_HOME` 目录不存在（30s 轮询），而且 **不 stop PTY**。daemon 被杀、HOME 还在时，worker 会一直活着——这是「daemon stop 保留会话」的核心不变量走过头。方向 18 的 `ulimit -n 28` 嵌套 daemon 只 `kill(daemonPid)`，`killHomeWorkers()` 仍指向主隔离 HOME，所以测试 teardown 也漏了。两边都有责：产品无限存活 + 测试没按 HOME 清。

## (2) 修复

- 无 daemon socket **60s**（`TERMBRIDGE_WORKER_ORPHAN_MS`，最小 250ms）→ stop PTY、写 exit、退出。数秒级重启仍活。
- HOME 被删 → 不等满 60s，同一条路径收 PTY。
- 测试：`loop-verify-18.mts` 在 fd HOME 下调用 `killHomeWorkers()`。

清理 42 个孤儿：只杀 `TERMBRIDGE_HOME` 含 `tb-loop18-fd-` 且命令行为 `apps/worker/main.ts` 的 pid 及其子进程；跳过 1107/1577/1645 和任何 `dist/apps/worker/main.js`。

## (4) 实机证据（`loop-verify-19-orphan.mts` 8/8）

- 隔离 daemon+worker → SIGTERM daemon → worker **仍活**（重启窗口）→ 2s grace 后 worker **和 PTY 都没了**。
- 另一隔离实例默认 60s：`daemon stop` 后 3s worker pid 仍在；`daemon start` **同一 pid** re-adopt，inspect 含 `TB19-SURVIVE`。
- 生产 1107/1577/1645 全程存活。官方 `worker-orphan.test.ts`：1500ms grace 后退、删 HOME 即退。

## 测试结果（方向 19 附加：孤儿 worker）

```
npm run build              OK
npm test                   OK  211 pass / 0 fail / 1 skip
npm run test:integration   OK  93 pass / 0 fail  (~186s)
live loop-verify-19-orphan OK  8 pass / 0 fail
orphan cleanup             42 tsx workers killed; 0 remaining; prod untouched
```

# LOOP_FINDINGS — 方向 19 合规：events 断言改回 + 临时目录清理

## events 断言

曾把 `next_cursor` 之后 `events.length === 0` 改成「该 run_id 的 `run.completed` 为 0」。这是放宽匹配。按规则：拿不到 `next_cursor` 之后那一条的原文，就不能用「偶发多几条」当理由。

**已改回严格断言**（失败时 `JSON.stringify(rest.events)` 只用于报错，不改判定）：

```
assert.equal((rest.events ?? []).length, 0, JSON.stringify(rest.events));
```

复跑：单测 reconstruction **15/15**；整文件 `extensions.test.ts` **15/15**；全量集成 **93/93**。

### 实机取到的事件原文（同一 reconstruction 路径）

脚本 `review-artifacts/loop-verify-19-events-probe.mts`，隔离 HOME。20 轮里 **`next_cursor` 之后 events 始终为 []**（含立即再读、等 100ms、等 1200ms）。因此 **不能**声称套件那次失败的那 1 条是某类合法事件。

同一次跑的 **第一页**（`wait_run` COMPLETED 之后一次 `terminal.events`）里，`run.completed` 后面可以紧跟 `output.ready`。原文：

```
{"event_id":4,"kind":"run.completed","terminal_id":"adddaf11-87f7-4873-b939-303dd3098a71","generation":1,"timestamp":1789238446829,"data":{"run_id":"7459bdd4-26ad-4bbc-8002-d21284413d6c","status":"COMPLETED","exit_code":0,"reason":"command_exit"}}
{"event_id":5,"kind":"output.ready","terminal_id":"adddaf11-87f7-4873-b939-303dd3098a71","generation":1,"timestamp":1789238446844,"data":{"latest_seq":4}}
```

这是产品设计：`wait_run` 只表示 tracked command 的 `.done`；shell 随后还会打出命令输出/提示符，daemon 对 seq 节流（≥1s）写 `output.ready`。它出现在 **同一页** 里，比 completed 晚 15ms，`latest_seq` 2→4。

`noteOutput`（`sessions.ts`）对同一终端 1s 内最多一条 `output.ready`。多数轮次第一页以 `run.completed` 结尾，1200ms 后再读仍为空——节流挡住了第二条 `output.ready`。

**原断言为什么不能用「第一页可以有 output.ready」来放宽：** 原断言约束的是 **next_cursor 之后**，不是第一页。没有抓到 next_cursor 之后的那条原文，就不能改匹配范围。套件里偶发 length=1 仍然可能是缺陷，下次失败会打出 `rest.events` JSON。

## 临时目录

`/var/folders/.../T` 下 361 个 `tb-*`（约 123.8MB）已删。条件：只删该 tmpdir 下前缀 `tb-`/`termbridge-` 的目录；不碰 `~/Library/Application Support`；生产 pid 1107/1577/1645 仍在。

测试缺口：不少 `after()` 只 `killHomeWorkers()` 不 `rmSync(HOME)`；unit 的 `tb-kimi`/`tb-store`/`tb-registry` 也留目录。已加 `removeTemporaryTestHome()`，在 `NODE_TEST_CONTEXT` 下 import cleanup 的文件结束时清隔离 HOME；output-store / session-transcript / registry / terminal-state 补了 after rm。集成后再数：tb-* **3 个 / 112KB**（zdot 一类非 HOME 前缀），不再是 124MB。

## 测试结果（合规 + 目录）

```
npm run build              OK
npm test                   OK  211 pass / 0 fail / 1 skip
npm run test:integration   OK  93 pass / 0 fail  (~186s)
events assertion           restored length===0; 15 isolated + full extensions file + 93 integration
tmp tb-* after cleanup     0 then 3 leftover (112KB) after official integration
```


# LOOP_FINDINGS — 生产日志补验：launchd sqlite 锁 与 SIGTERM 丢输出

日期：2026-09-12  
范围：隔离 HOME。未向 pid 1107/1577/1645 发信号，未改 LaunchAgent plist。

## 1. launchd 接管 `database is locked`

**生产：** `daemon.log` 2026-09-06T20:21:43 `launchd taking over from pid=64496` → 103ms 后 `shutdown rpc` → 再 3ms `fatal Error: database is locked` at `new Registry`；约 10s 后 launchd 重试才 `reconnected 1 worker(s)`。09-07T01:49:14 同样形态。

**原因：** `daemon.shutdown` 先回 RPC，`setTimeout(100)` 才真正关库；`DatabaseSync` 默认 `timeout: 0`，PRAGMA busy_timeout 来不及设。接管方拿到 instance lock 后立刻 `new Registry()`，老进程还在 `disconnectAll`/`ipc.close`，sqlite 仍锁。

**复现：** 隔离 daemon A 设 `TERMBRIDGE_SHUTDOWN_HOLD_MS=1500`（拉长关库），再 `TERMBRIDGE_LAUNCHD=1` 起 B。修前会 fatal；修后 B 等 A 退出。

**修复：**
- `openRegistryDatabase`：`new DatabaseSync(file, { timeout })` + busy 重试，上限 15s，超时明确报错
- 接管后 `waitForPidExit` 等到老 pid 不存在再打开 registry
- instance lock 仍只允许一个 writer

**证据：** 实机 `loop-verify-lock-and-sigterm.mts`：`shutdown rpc` 后 **1983ms** 新 daemon listening，日志无 `database is locked`；`health.pid` 只有接管进程，老 pid 已死。官方用例 `launchd takeover waits out a slow registry close instead of fatal sqlite lock`。

## 2. SIGTERM 丢 585 字节

**生产：** `worker exited with 585 unpersisted output bytes (storage unavailable)`；diagnostics `worker_exit outcome=unknown, output_complete=false, unpersisted_bytes=585`。

**原因：** 不是「先关存储再 SIGTERM」。`finalizeExit` 里 `flushWithin(200)` 碰上 `retryAt` 退避会**立刻跳过**；随后 `pump.close()` 让 drain 的 `!this.closed` 停掉，队列里的字节作废。文案一律写 storage unavailable。SIGTERM 还设 `externalTeardown` 使 `announce=false`，不写 `exit.json`。

**修复：** `flushUntilIdle` 强制重试、忽略退避；退出前 `pty.pause()` 再刷盘；SIGTERM 先刷再 stop PTY，`announce:true` 写 exit.json；剩余字节记 `store_error`/`flush budget exhausted`，不再假称 storage unavailable。

**证据：** 隔离 worker 正在 python 刷输出时 SIGTERM：`exit.json` `unpersisted_bytes=0` `output_complete=true`，worker log 无 unpersisted 行。官方 `SIGTERM flushes pending PTY output so unpersisted_bytes is 0`。

SIGKILL / 内核直接杀进程仍无法跑 handler，那种丢失修不了。

### 测试改动书面理由：`worker-loss-invariant` 用 SIGKILL 而不是默认 SIGTERM

官方集成在 SIGTERM 刷盘修复之后红了一次：`a hard worker crash marks the terminal lost` 得到 **EXITED** 而不是 **LOST**（约 15s 等到超时）。随后把 `process.kill(meta.pid)` 改成 `process.kill(meta.pid, "SIGKILL")`。按硬约束把理由写在这里，不是为了把用例弄绿而换信号。

**(1) 原用例为什么曾经成立、改动后为什么不再成立**

Unix 上 `process.kill(pid)` 默认 **SIGTERM**。改刷盘路径之前，worker 的 SIGTERM 处理把 `externalTeardown=true` 且 `announce=false`：不写 `exit.json`，daemon 只看到进程消失，心跳后记 **LOST**。所以「默认 kill = 崩溃」在当时碰巧成立。

刷盘修复之后 SIGTERM 会：pause PTY → `flushUntilIdle` → 写 `exit.json`（`termination_reason=shutdown`，`unpersisted_bytes=0`）→ 进程退出。daemon 收到退出通知，registry 进 **EXITED**，不是 LOST。实机：`loop-verify-lock-and-sigterm.mts` 对隔离 worker 发 SIGTERM 后 `exit.json` 为 `unpersisted_bytes=0` / `output_complete=true`；官方 `worker-sigterm-flush.test.ts` 同样。因此再用默认 SIGTERM 去满足「hard crash → LOST」是在测已经改掉的产品行为。

**(2) 断言没有放宽**

仍要求：崩溃前 PTY 存活；崩溃后 status **LOST**（不是 EXITED）；PTY 被收掉；`health.ok === false` 且 `lost_terminals >= 1` 或 `workers_unreachable >= 1`。只改了制造崩溃的手段：SIGKILL 没有 handler，进程不能刷盘或发 exit 通知，这才是「硬崩溃」。

**(3) 产品外溢 / 运维**

Worker **SIGTERM ≠ 崩溃**。脚本若 `kill <worker-pid>` 不带 `-9`，现在会干净退出并 EXITED。要 LOST 请用 SIGKILL。交接见 `docs/HANDOFF.md`、`docs/TROUBLESHOOTING.md`。

**其它 SIGTERM 用法（不是「SIGTERM=崩溃→LOST」）**

| 位置 | 信号 | 意图 | 要不要改 |
|---|---|---|---|
| `worker-sigterm-flush.test.ts` | 显式 SIGTERM | 证明刷盘、`unpersisted_bytes=0` | 留 |
| `tests/unit/worker-socket.test.ts` | 显式 SIGTERM | worker 退出并 unlink socket | 留（仍应退出，只是现在更干净） |
| `worker-flush.test.ts` finally、`m0-smoke`、`uninstall-cleanup` | 默认 SIGTERM | 拆掉测试 daemon/worker | 留（要的是进程结束） |
| `m2-restart.ts` / `m5-recovery.ts` | 默认 SIGTERM **daemon** | daemon 死后 worker 仍活、再 start 接回 | 留（杀的是 daemon 不是 worker 崩溃） |
| `daemon-singleton` afterEach | SIGTERM 再 SIGKILL | 拆测试 daemon | 留 |
| `posix-terminal` / `macos-launch-agent` / `kill-strays` | 显式 SIGKILL | 强拆或测 KeepAlive | 留 |
| `apps/worker/main.ts` SIGTERM | 产品 | 刷盘后 EXITED | 本次修复 |
| `apps/daemon/main.ts` SIGTERM | 产品 | 关 IPC/registry，不杀 worker | 原设计 |
| `packages/process-control` `killProcessTree` | SIGTERM 然后 SIGKILL | 停进程组 | 不是崩溃语义 |
| `codex-app-server/client.ts` | SIGTERM 然后超时 SIGKILL | 停 sidecar | 不是 worker 崩溃 |

官方套件里 **只有** `worker-loss-invariant` 的 hard-crash 用例曾把默认 SIGTERM 当成崩溃；已改为 SIGKILL。没有第二处「SIGTERM → 断言 LOST」。

## 测试结果

```
npm run build              OK
npm test                   OK  213 pass / 0 fail / 1 skip
npm run test:integration   OK  95 pass / 0 fail  (~191s)
live lock+sigterm          OK  7 pass / 0 fail
```

---

# 19 个方向总收尾

## 本轮已修缺陷（产品，按方向）

1. **功能：** inspect `created_at` / `last_output_at` 序；config 热更新；EXITED 后再 send 为 `TERMINAL_EXITED`；MCP stop 文案；run 测试等到 RUNNING  
2. **输入：** 空 search 不扫全日志；send 拒空/NUL/超长；`max_age_days<=0` 不再立刻清盘；delete generation 可缺省走当前  
3. **UTF-8 / history_read：** 分片不切码点；`READ_LIMIT_TOO_SMALL`  
4. **停止语义：** force vs soft 文案；EXITED 不能 lease  
5. **卡死 worker：** inspect 回 checkpoint 而不是拖到客户端超时  
6. **冻结 inspect：** 磁盘回落不得报 CONNECTED  
7–10. **性能/稳定性：** SQL 索引；diagnostics 缓存失效；inspect/MCP/UI 瘦身；checkpoint 形状校验与缓存；软停 QUEUED 泄漏 RUN_BUSY；operation_id 冲突不吃掉；audit 刷盘；run 时间整数；delete logs_retained；孤儿 generation  
12. **账号：** token 轮换立即生效；umask 077；`allowed_shells` 在 spawn 前检查；篡改 startedAt 不杀 PTY  
13. **安全：** 初始命令不进 `ps -E`；logs symlink 不出树；ReDoS 报 `INVALID_ARGUMENT`  
14. **a11y/窄窗：** `<main>`/表头/按钮类型/`aria-live`；窄 attach banner；shutdown drain 1800→3500ms  
15. **部署：** 隔离 HOME 独立 LaunchAgent label；purge 只删本实例 socket；config clamp 警告；`PROTOCOL_MISMATCH`；connect ENOENT → `DAEMON_UNAVAILABLE`；干净 shutdown 后 detached spawn  
16. **监控：** 拒绝类 audit；health/doctor 在死 worker / 不可写 sqlite / LOST 时非 ok  
17. **备份：** TM 只排除 `state/workers/`；sweep 保护 `registry.allIds()` 的 checkpoint  
18. **容量：** `RESOURCE_EXHAUSTED`；worker retention 热读配置；run sidecar ENOSPC 仍通知 daemon + `preferRunSnapshot`  
19. **孤儿 worker：** 无 daemon 连接 60s（或 HOME 消失）自行 stop PTY 并退出；`daemon stop` 后数秒内 start 仍 re-adopt  
20. **launchd 接管：** registry 打开等待 sqlite 锁；等老 pid 退出后再 `new Registry`，不再 fatal  
21. **SIGTERM：** 强制刷盘后再退；`unpersisted_bytes=0` 写入 exit.json；真刷不掉记 `store_error`  

## 明确未修、需要用户拍板

1. **已安装生产 HOME 的 Time Machine：** 旧策略可能仍排除整棵 `state/`。修复只在新 install / 手工 `tmutil removeexclusion`。本轮 **没有**对 `~/Library/Application Support/TermBridge` 跑 install。  
2. **不做 `termbridge backup` 子命令。** 文档改为：停 daemon 后复制整棵 HOME 到另一卷。  
3. **不要把默认 `max_total` 调到三位数。** 成本是 ~75MB RSS/worker。  
4. **生产 LaunchAgent（pid 1107）保持不动**；隔离实例用 `home-<hash>` label。  
5. **Windows** 全程忽略，未验。  
6. 根目录审计 md / `review-artifacts` 是否进仓库由你决定；产品安装不依赖它们。

## 未验证及原因

| 项 | 原因 |
|---|---|
| 默认 24 终端全高速输出 | 会与生产 daemon/两个长跑终端抢 CPU 和约 1.8GB RSS |
| 物理系统盘写满、cgroup/`ulimit -v` 内存耗尽 | macOS `-v` 无效；灌根盘或 RAM 会伤 pid 1107。方向 18 用了 24MB 镜像和 `ulimit -n 28` |
| 对用户默认 HOME 跑 install 以改写真实 TM 排除 | 会改生产 state 的备份策略 |
| Codex 原生标签屏幕（Mac） | 平台不支持，doctor 已标明 |
| 合盖睡眠后进程恢复 | 明确不承诺 |
| 官方套件内的 EMFILE/ENOSPC e2e | 与上；由 loop-verify-18 承担 |

生产 pid **1107 / 1577 / 1645** 全程存活；plist hash 未变。未提交。

---

# LOOP_FINDINGS — Ctrl+C 压测中途锁定（定义 / 孤儿失败 / job_survived）

压测继续串行跑，**这里先把三条定死**。写本段时：`summary.jsonl` **11** 行（i=1…11），zsh Ctrl+C **11 pass / 0 fail**，`firedWorker=0`，`firedForced=11`，`expiredWorker=0`。生产 pid 1107/1577/1645 仍在。未提交。

## 判定（Ctrl+C 修复）

**不许宣称修好。** 11 轮全套集成下，真实负载路径 `firedWorker=0` 且 zsh 用例 0 失败，属于给定标准里「deferred_fired 零命中（worker 路径）却也 0 失败」：竞态没被压出来，统计上不能证明 b9f554c 的 deferred interrupt 在原故障路径上生效过。

## (1) firedWorker vs firedForced 定义（必须分开算）

计数脚本：`review-artifacts/ctrlc-stress/run-full-suite-loop.mts` 的 `countDiag()`。只读 `review-artifacts/ctrlc-stress/diagnostics.jsonl`（压测轮次）。**不算** `diagnostics-posix-file-only.jsonl`。

| 计数 | 判定 | 代码路径 |
|---|---|---|
| **firedForced** | `outcome=deferred_fired` 且 **没有** `worker_id` | `tests/integration/posix-terminal.test.ts` 用例 `"a soft stop still interrupts a job that takes the terminal after the byte is written"`：`printf` 一出现就 `SIGSTOP` 冻住 shell 进程组，此时 `foreground===own`，`sendCtrlC(pty, startedAt)` **不带** `InterruptContext`。gate 拒绝后 `watchForForegroundHandoff` 等 `SIGCONT`，作业 `tcsetpgrp` 后补 SIGINT。`how` 仍是 `"handoff"`，因为监视器看到的是「冻住时 own==fg，解冻后 fg 变了」——**人造交接，不是负载下自然发生的 fork/tcsetpgrp**。每套集成恰好 1 次，`firedForcedDelta=1`。 |
| **firedWorker** | `outcome=deferred_fired` 且 **有** `worker_id` | worker `stop` RPC：`apps/worker/main.ts` 调 `sendCtrlC(..., () => ({ worker_id, generation, run_id, run_status }))`。这才是原故障路径：`posix-terminal` 的 `"/bin/zsh: UTF-8, … Ctrl+C …"` 用 `inspect` 看到 `busy-started` 后 `stop {force:false}`，zsh 可能还没 `tcsetpgrp`。 |
| **expiredWorker** | `outcome=deferred_expired` 且有 `worker_id` | 同上 stop RPC，500ms 窗口内作业没接管前台。 |

`how="handoff"` **不能**用来区分自然/人造。SIGSTOP 用例解冻后也是 `how=handoff`。唯一稳定的分界是 **`worker_id` 在不在**。

### 压测轮次里的 deferred_fired（diagnostics.jsonl，11 轮）

11 条，**全部**无 `worker_id`，`how=handoff`，`before.foreground===own`，`after.foreground===own+7` 左右，`waited_ms` ∈ {34,35,36,38}。每轮 1 条，与 SIGSTOP 用例 1:1。**firedWorker=0。**

`waited_ms≈34` 不是 zsh fork→tcsetpgrp 的固有延迟。`HANDOFF_POLL_MS=25`，监视器 `setTimeout(poll, 25)` 后第一次 `ps`。隔离探针（`handoff-probe.json`，非全套负载）：

- 自然路径：`onData(busy-started)` 后第一次 `ps`，**30/30 已经 foreground≠own**（记 0ms）
- 立刻 `sendCtrlC`：**30/30 直接 SIGINT**（gate 接受，`refused=0`）
- 同样 SIGSTOP 人造路径：`waited_ms` 15 次 raw `[31,30,31,32,32,33,32,32,29,30,31,32,32,32,32]`，mean 31.4
- 空闲 `ps` 成本 p50=1.1ms

所以 34–38ms = 25ms poll + 负载下偏慢的 `ps`，是 **SIGSTOP 用例第一次 poll 的观测粒度**。不能据此说「每次软停刚启动的作业都要等 34ms」，也不能说「3.4% 是字节落在 34ms 窗口坏侧的概率」。那条推论 **不成立**。

### 单独文件 `diagnostics-posix-file-only.jsonl`（不是压测轮次）

这是压测循环启动前，**单独跑 posix-terminal.test.ts** 留下的。禁止和 200 轮计数混在一起充数。

- 1 条 `deferred_fired`：`waited_ms=34`，`how=handoff`，无 `worker_id`，shell 69573→69580。还是上面那个 SIGSTOP 用例。
- 2 条 `job_survived`：见 (3)，zsh/bash UTF-8 用例，不是原故障。

## (2) 第 2 轮孤儿用例红了 — 产品问题，不是把等待加长

`summary i=2` `exit=1`。TAP：`tests/integration/worker-orphan.test.ts:24`  
`✖ a worker with no daemon reconnect exits after the orphan grace and reaps its PTY (43379.606042ms)`  
`AssertionError: worker must self-exit once the orphan grace elapses`（`true !== false`，`processExists(meta.pid)` 仍为 true）。完整 TAP：`review-artifacts/ctrlc-stress/FAIL-orphan-suite-002.log`。

用例本身（**未改断言、未加超时、未缩规模**）：

- `TERMBRIDGE_WORKER_ORPHAN_MS=1500`（文件顶设置，`spawnWorkerProcess` 经 `...process.env` 传给 worker）
- 断连后 sleep 400ms，断言仍活着（grace 内）
- 再 **墙钟 8000ms** 内等 worker 退出
- 测试 `{ timeout: 20000 }`

实测对照（同一全套负载，不是单文件）：

| 轮次 | 该用例结果 | 耗时 |
|---|---|---|
| 1, 3–11 | pass | **3608–3641ms**（11 轮里 10 次，几乎一条直线） |
| 2 | fail，pid 仍在 | **43379ms** |

通过时 3.6s 已经包含 spawn+connect+400ms+grace 1.5s+tick≤375ms+收尸。**8000ms 等待不是太紧**：负载下 10/11 次在 ~1.9s 内自己退了。失败那次是 8s 墙钟走完进程还在。禁止用加大超时弄绿。

43s 墙钟（超过用例声明的 20s timeout）说明 runner 没在 20s 切死，但失败点仍是第 43 行断言，不是 timeout 信息。多出来的时间可能含 `waitForWorker(15000)` 在负载下重试握手；**就算握手慢，8s 轮询结束时进程仍在，grace 没有兑现。**

产品侧已改（`apps/worker/main.ts`，后续压测轮次会吃到源码 worker）：

- `orphan_watch` 诊断：`armed`（带 `grace_ms`/`tick_ms`，用来核对是 1500 还是掉回默认 60000）、真正放弃时的 `orphan_timeout`/`home_gone`、以及 `idle≥grace` 但仍 `clients.size>0` 的 `blocked_by_clients`
- 每次 tick `pruneClientSockets()`：丢掉 `destroyed` / `!readable` 的死连接（原先 `clients.size>0` 直接 return，死套接字会让 60s/1.5s grace **永远不触发**）
- `end` 与 `close` 都从 `clients` 里删
- 孤儿定时器 **不再 `unref()`**（这是收尸安全定时器，不该被安静事件循环往后推）

**没有**改测试超时或断言。第 2 轮现场的 tmp HOME 已随用例 `after()` 删掉，当时没有 `orphan_watch` 行；修好后的轮次若再红，jsonl 里应有 `blocked_by_clients` 或 `grace_ms`。

## (3) job_survived — 全部是 posix zsh/bash UTF-8 用例收尾，不是原故障

`beginSoftStopRecord`（`SOFT_STOP_SETTLE_MS=1200`）在软停时采样。分类：`hadJob && !(after.fg===own && children==0)` → `job_survived`。

压测 `diagnostics.jsonl` 里 **每轮恰好 2 条**（你看到的 6 次 = 前 3 轮 × 2）。写本段时已有 20+ 条，形态同一套：

| 字段 | 每一条都是 |
|---|---|
| 归属用例 | `posix-terminal.test.ts`：`/bin/zsh: UTF-8, … Ctrl+C …` 和 `/bin/bash: …` 各一条，两条间隔 ~2s |
| `deferred` | **false**（gate 当时看到作业已在前台，直接 SIGINT，**不是**原竞态） |
| `signalled` | **true**（SIGINT 已打到前台组） |
| `before` | `foreground≠own`，`children=1`（`sleep 60` 已接管） |
| `after` | `children=0`（作业已死），`foreground=100000` |
| 紧接着 | 同 `id` 的 `worker_exit outcome=force_stop`，**+3–5ms**，`exit_signal=9` |

Darwin `ps` 的 `tpgid=100000` 是没有前台进程组（`NO_PGID`）。软停已经把 `sleep 60` 杀掉，用例随即 `stop {force:true}` 拆掉 worker；1200ms settle 打在拆 tty 的瞬间，shell 还没（也不会再）`tcsetpgrp` 自己，分类器看到 `fg≠own` 就标了 `job_survived`。

原故障是：作业 **还活着**、`deferred=true`、`signalled=false`、提示符不回来、尾部停在 `^C`。这里相反：作业已死、信号已送、用例 TAP 是 pass。

**6/6（以及之后每一对）都是良性误分类**，不是原故障复现。没有非良性样本，所以没有「后半段 ISIG 关闭」那种现场可抓。分类器未在本轮压测中改，避免前后计数口径混掉。

`diagnostics-posix-file-only.jsonl` 的 2 条 `job_survived` 是同构（zsh id `8becb34b` / bash id `b4fee646`，各自 +4ms `force_stop`），同样不算压测轮次。

## 200 轮怎么跑、耗时怎么处理

**不并行、不改成子集。** 原 flake 只在整套集成负载下出现；并行第二份全套会改变负载，也有碰生产 daemon 的风险。

| 项 | 值 |
|---|---|
| 命令 | 串行 `for i in 1..200: npm run test:integration`（`tsx --test --test-concurrency=1 tests/integration/*.test.ts`） |
| 环境 | `TERMBRIDGE_DIAGNOSTICS_FILE=review-artifacts/ctrlc-stress/diagnostics.jsonl`，`TERMBRIDGE_DIAGNOSTICS=1`。各测试文件自己设隔离 `TERMBRIDGE_HOME`。 |
| 每轮 | ~189–192s 通过；第 2 轮 228s（孤儿失败） |
| 前 11 轮 | 23:48:45Z → 00:25:15Z ≈ **3.3 min/轮** |
| 200 轮预估 | **~11.0 h**（200×198s），不是「200 次单测」 |
| 10h 包装上限 | 第一圈循环约在 09:48Z 被杀（~173 轮）。`ctrlc_stress_continue.sh` 等 pid 72550 退出后 **不截断 jsonl**，从 `lastCompleted()+1` 续跑到 200。 |
| `summary.jsonl` 曾为 0 行 | 启动时 `: > summary.jsonl` 清空；`started.json` 立刻写入 `target=200`；**第一行要等第 1 轮 ~190s 跑完才 append**。那是空窗，不是没跑。 |

官方 `npm run test:integration` 在 200 轮进行中 **不再另开一套**（会抢负载）。产品改动后的 `npm run build` + `npm test` 另跑；全套集成以本压测为准，压测结束后再单独跑一次官方集成。

---

# LOOP_FINDINGS — gate 拒绝矛盾：四格数字与原 3.4% 机制

用户已接受前三条（34ms 是 poll 下限；`job_survived` 是 NO_PGID 假阳性；串行全套 ETA 11h）。本段回答「若自然下 gate 从不拒绝，原推断链第 2、3 步还成不成立」。**在这条矛盾解开之前，不对 Ctrl+C 是否修好下最终结论。** 写本段时压测 14/200，`firedWorker=0`，zsh 0 失败。

## 四格：gate 拒绝率（`deferred=true` = `interruptForegroundGroup` 看到 foreground===own）

「空载」= 独立 worker、独立 `TERMBRIDGE_HOME`（`measure-gate-refusal.mts`，N=30）。当时机器上 200 轮循环仍在跑，但探针不在那 95 个测试进程里。「整套负载」= 从压测 `diagnostics.jsonl` 里、真正发生在 `npm run test:integration` 进程内的 `soft_stop`（写本段时 14 轮）。

| 路径 | 空载（隔离 worker） | 整套负载（套件内 jsonl） |
|---|---|---|
| **裸 send**：`printf busy-started; sleep 60`，**等到 inspect 看到 marker 再 stop**（原 flake 用例同款） | **0/30**（0%）全部 `interrupted` | **0/28**（0%）`run=null`；分类器修好前 26 条被标 `job_survived`，修好后 2 条 `no_foreground_group`；**deferred 全是 false** |
| **tracked run**：`run sleep 60` 返回后 **立刻 stop**（QUEUED，wrapper 刚写入 PTY） | **24/30**（80%）`deferred=true` + `shell_idle`；另外 6/30 wrapper 已接管 → `interrupted` | **4/4**（100%）`deferred=true`，`before.fg===own`、`children:0`，`QUEUED→INTERRUPTED`，settle 时 worker 已被用例拆掉 → `shell_gone` |

补充（不是四格里的，但避免把「tracked」混成一种）：tracked **等到 RUNNING 再 stop** — 空载 **0/30**，整套负载 **0/26**。一旦作业真在跑，gate 拒绝率和裸 send 一样是 0。

先前 30/30「printf 字节到 Node 时已经在前台」是 **PTY onData + 直接 sendCtrlC**，不是 worker inspect。worker 路径的裸 send 同样 0/30，结论不变。

## 矛盾怎么解

两条观察都对，测的不是同一条路。

1. **「自然下从不拒绝」** 指的是 **裸 send、等到输出再停**。空载 0/30，整套 0/28。原 flake 用例正是这条。推断链第 2、3 步（作业未进前台 → gate 拒绝 → 回退写 `\x03`）在这条路上 **本轮一次都没发生**。
2. **你抓到的 `deferred=true`、children:0、fg===own** 是 **tracked QUEUED 立刻停**。`CommandRunner.submit()` 把 wrapper `source` 进 PTY 后立刻返回，status 仍是 QUEUED，要等 `.start` marker 才变 RUNNING。此时 shell 还占着 tty、没有 job 子进程，gate **按设计必须拒绝**。空载 80%，套件里的 `soft stop on a queued run` 4/4。这不是 printf→tcsetpgrp 竞态。

本轮 jsonl 里对应记录是 `outcome=shell_gone`、`QUEUED→INTERRUPTED`，不是 `shell_idle` / `QUEUED→QUEUED`。差别：settle 1200ms 时用例已经 `dispose` worker（所以 `after` 全 null → `shell_gone`）；`noteSoftStop` 会把停在 QUEUED 的 run 收成 INTERRUPTED（方向 7–10 修过的泄漏）。空载探针里同一条路 settle 时 worker 还活着，就是 **`shell_idle` + `deferred=true`**，和你描述的现场同构。更早的 `QUEUED→QUEUED` 是 `noteSoftStop` 修好之前的状态。

## 那原始 2/58≈3.4% 到底是什么？

正面说：**本轮证据不能把它证成「printf 已落盘、zsh 还没 tcsetpgrp、gate 拒绝、`\x03` 打进 ISIG 关闭的 ZLE」那条链。** 理由：

- 原失败用例是裸 send，不是 tracked QUEUED。
- 裸 send 在空载和整套负载下 gate 拒绝率都是 0。ISIG 关闭只影响写入的 `\x03`；作业已在前台时产品走 `kill(-fg, SIGINT)`，不经过 termios。
- 失败 TAP 尾部的 `^C` **不能**证明走了 `\x03`：gate 接受时 `echoInterrupt()` 也会往 pump 里写 `^C`。
- 14 轮 zsh 用例仍 0 失败、`firedWorker=0`。若 p 仍是 3.4%，14 次全空的概率约 62%，**样本不够排除稀有竞态**，也远不够证明修好。

还立得住、但本轮 **没有抓住现场** 的候选：

1. **稀有的 printf/fork 窗口**（原假设），只是比 3.4% 更稀，或时序已被后来的 pump/诊断/`ps` 改变。要证明它，必须在裸 send 上抓到 `deferred=true` 或一次真正的 posix 失败。
2. **作业已被 SIGINT 打死，但 `recent_output_plain` 在 15s 内没刷出 prompt**（负载下 pump 滞后）。这会 15s 超时、尾部停在 `^C`，但 `shellChildren` 应为空。原 TAP 的 children 行本轮没有存档，无法回放。
3. **tracked QUEUED 那条拒绝是真的，但它是另一个会通过的用例**，解释不了 posix UTF-8 那 2 次红。

**结论：Ctrl+C 是否修好 — 不下最终判定。** 需要的证据仍是：裸 send 路径上的 `firedWorker>0` 且 0 失败，或一次失败的完整现场（诊断 + 进程组 + 输出尾部）。

## `job_survived` 分类假阳性已修

`terminalHasForegroundJob()`：`tpgid===own` 或 Darwin `tpgid===100000`（NO_PGID）且无子进程 → **不是**作业占前台。settle 现在：

- `interrupted` — shell 收回了 tty
- `no_foreground_group` — 作业已死、tty 无前台组
- `job_survived` — 只留给「别的 pgid 占着 fg，或还有子进程」

隔离探针裸 send 30/30 已是 `interrupted`。压测后半出现 2 条 `no_foreground_group`（修后的套件轮次），修前那 26 条旧 `job_survived` 留在 jsonl 里不改写。未提交。

---

# LOOP_FINDINGS — 紧急：诊断轮转与第 18 轮 sweepLogs

## (1) 1MB 轮转差点裁掉压测取证

**产品默认 1MB 上限没改。** `packages/diagnostics/index.ts` 的 `MAX_BYTES = 1024 * 1024` 仍对生产 `$HOME/diagnostics.jsonl` 生效。压测走 `TERMBRIDGE_DIAGNOSTICS_FILE`，这条路径 **跳过 rotate**（源码里已有，此前没做越过阈值的实锤）。

实锤（`review-artifacts/ctrlc-stress/rotate-verify.json` + 对 **正在写的** `diagnostics.jsonl` 动手）：

| 检查 | 结果 |
|---|---|
| 覆盖文件填到 1.31MB | 无 `.1`，第一条 pad 还在，marker 还在 |
| 生产默认（临时 `TERMBRIDGE_HOME`，不设 FILE）填 9000 条 | 有 `.1`、无 `.2`、live 264336 < 1MB |
| 直播压测文件 pad 前 | size **1010907**，`deferred_fired` **21**（全 forced），无 `.1` |
| pad 1200 条之后 | size **1216285**（>1MB），无 `.1`，**同一条 first record**，`deferred_fired` 仍 **21**，marker `live-stress-file` 在文件末尾 |

计数没有回退，历史没有丢。正在跑的 loop 的 `countDiag()` 仍只读 live 文件——因为 live 不再轮转，读 live 就是全量。为防以后有人在没设 FILE 的进程里误写这个路径，`run-full-suite-loop.mts` 的 `countDiag()` 已改为同时读 `diagnostics.jsonl.1` + live（**正在跑的 node 进程要等续跑才会加载这段**）。另有 `diagnostics-full-archive.jsonl` 后台追尾。

生产 `~/Library/Application Support/TermBridge/diagnostics.jsonl` 未动（mtime 仍 10:06，2348 字节）。

## (2) 第 18 轮 sweepLogs 回归 — 没走到 sweep，create 就失败了

TAP 已另存：`review-artifacts/ctrlc-stress/FAIL-sweeplogs-suite-018.log`（整份 suite-018，不依赖临时 HOME）。

断言：

```
AssertionError [ERR_ASSERTION]: worker closed
false !== true
at tests/integration/terminal-limit-keep-logs.test.ts:206
assert.equal(created.ok, true, created.message);
```

第 206 行是 `terminal.create({ name: "exit-screen" })`。**还没写 checkpoint，也没调用 `sessions.sweepLogs()`。** 所以不是「sweep 把该留的 EXITED checkpoint 扫掉了」。方向 17 的 `sweepScreenCheckpoints(registry.allIds())` 保护逻辑这次 **根本没跑到**。

耗时对照（同一用例，全套负载，concurrency=1）：

| 轮次 | 结果 | 耗时 |
|---|---|---|
| 1–17、19 | pass | **1793–1880ms**（中位约 1808ms） |
| **18** | fail | **184.446ms** |

通过要 ~1.8s（create + force stop + 等到 EXITED + 写 checkpoint + sweep）。失败 184ms 是 create 立刻返回 `ok:false message=worker closed`——WorkerClient 在 adopt/ping 时套接字关了（`apps/daemon/worker-client.ts` 把 in-flight RPC 收成 `"worker closed"`）。

前置：同文件上一例 `forty parallel waits` 在 018 里 **通过了**（2662ms），`finally` 里 force-stop + delete。本例先 `terminal.list` 再删残留，然后 create。`max_total=1`。失败不是超时，没有加大超时的空间。

结论：

- **不是** sweep 产品把有 registry 行的 checkpoint 删了。
- **是** 负载下 `terminal.create` 偶发 worker 在握手后掉线。1/19 轮。临时 HOME 已随用例 `after()` 删掉，没有那次 worker 的 stderr。
- **没有**改断言、超时或规模。create 掉线若再出现，jsonl 里会有 `reconnect failed reason=closed` / `worker_spawn failed`；本轮 018 附近有一条 `reconnect … outcome=failed reason=closed`（id `0fb868be`，先 `worker_exit signal=9`），但不能 100% 钉死就是这一次 create——共享 jsonl 里紧挨着下一文件的 `daemon_start`。

zsh Ctrl+C 018 仍 pass。`firedWorker` 仍 0。不对 Ctrl+C 下最终结论。未提交。

写本段时第 21 轮又红了（zsh 仍 pass）：`running commands and event cursors survive daemon reconstruction`，`1 !== 0`，现场是重建后还剩一条 `output.ready`。TAP 已另存 `FAIL-reconstruction-suite-021.log`。与 sweepLogs / Ctrl+C 独立，本紧急轮未展开查。

---

# LOOP_FINDINGS — reconstruction 游标：3 次同构失败与 next_cursor 契约

## TAP 落盘

| 轮 | 耗时 | 文件 |
|---|---|---|
| 21 | 2973.812166ms | `FAIL-reconstruction-suite-021.log` |
| 32 | 2979.956292ms | `FAIL-reconstruction-suite-032.log` |
| 35 | 2980.762666ms | `FAIL-reconstruction-suite-035.log`（写 032 时又出现，同构，一并保存） |

通过轮次同一用例约 2964–3075ms，失败并不更慢。不是超时。复现率 3/35≈8.6%（用户看到 2/33 时 032 刚红）。

## 三次 rest.events 并排

断言是 `assert.equal((rest.events ?? []).length, 0, JSON.stringify(rest.events))`，所以失败信息就是第二页原文。

**021**
```json
[{"event_id":5,"kind":"output.ready","terminal_id":"6fc52c8e-979a-4426-98ba-149e3539bf7b","generation":1,"timestamp":1789260878985,"data":{"latest_seq":4}}]
```

**032**
```json
[{"event_id":5,"kind":"output.ready","terminal_id":"f618b1f1-e52a-4900-a969-ff77726cf2f9","generation":1,"timestamp":1789262969512,"data":{"latest_seq":4}}]
```

**035**
```json
[{"event_id":5,"kind":"output.ready","terminal_id":"211e1cd1-ea7c-45c1-9ac1-51f9707e9bb7","generation":1,"timestamp":1789263543008,"data":{"latest_seq":4}}]
```

三次都是：**一条**、`kind=output.ready`、**`event_id=5`**、**`data.latest_seq=4`**、generation=1。terminal_id / timestamp 随轮次变。稳定机制，不是随机噪声。

TAP 没有第一页，所以没有 `run.completed` 的 timestamp，算不出相对 completed 的毫秒差。方向 19 隔离探针里 **同一页** 上 completed 与这条 output.ready 差 15ms（completed event_id=4 → ready event_id=5, latest_seq 2→4）。失败轮次是同一条事件落到了 **next_cursor 之后的第二页**：第一页 `events()` 抢在 `noteOutput` 写入之前，第二页才读到。

## 定性：不是 cursor 推进/去重漏洞

**`next_cursor` 契约（代码 + 文档，不是「多一条就改断言」）：**

1. `apps/daemon/activity-store.ts` `events()`：`WHERE event_id > after ORDER BY event_id`；`next_cursor = tbe1:<project>:<last_event_id>`（空页则沿用 after）。续读严格大于上一页最后 id，**不会把已返回的 event_id 再播一遍**。
2. `docs/FEATURES.md`：事件类型包括「节流后的 `output.ready`」；`next_cursor` 可跨 daemon 重启续读；「消费者按 `event_id` 去重」；分页看 `has_more`。`--watch` 异常退出才可能让最后一批再出现——那是游标文件，不是 `next_cursor` 分页。
3. `wait_run` 只等到 tracked command 的 `.done`，不保证之后没有 activity 事件。shell 还会打输出/提示符。
4. `sessions.noteOutput`：同一终端 ≥1s 才写一条 `output.ready`。`eventOutputAt` 是 **内存 Map**。`restart()` 换新 `SessionManager` 后时钟归零；`adoptWorker` 在 ping 的 `durable_seq` 上再调 `noteOutput`（注释：补上握手期间到达的输出）。重建本身就会重新打开 1s 窗口。命令约 1s 后结束，`wait_run` 返回前后正好可能再写一条 `output.ready`。

因此：客户端按 `next_cursor` 续读会看到一条 **新的** `event_id=5`，不是把第一页的 `run.completed` 再消费一次。`latest_seq=4` 表示「日志水位到了 4」；已经读到 seq 4 的客户端再读是空的。这不是去重漏洞。

**结论（写死）：不是产品缺陷，是原断言强于契约。** `rest.length===0` 要求「`wait_run` 之后事件日志冻结」，产品没有这条承诺。方向 19 没改断言是因为当时 **没有** next_cursor 之后的原文；现在三份 TAP（021/032/035）形态一致，都是一条合法的节流 `output.ready`。

原 `length===0` 反而 **测不出重放**：若 `next_cursor` 把第一页的 event_id 再播一遍，只要第二页碰巧也是空的就绿；新断言在「不得重放已见 event_id」上比原来更强。这是换成更精确的契约断言，不是放宽匹配。用户已核过并接受这一判定。

**新断言覆盖的真实风险（第二页 `rest`）：**

| 风险 | 怎么断 | 比 `length===0` |
|---|---|---|
| 重放已见 `event_id` | `seen.has(event_id) === false` | **更强**（原断言测不到重放） |
| 该 run 的第二条 `run.completed` | filter completed for this `run_id` 长度为 0 | 等价于「完成事件不重复」 |
| 非预期事件类型 | extra 里每一条 `kind === "output.ready"` | 更强（只允许这一种合法后续） |
| `output.ready` 洪泛 / 节流失效 | **`ready.length <= 1`**（`noteOutput` 同一终端 ≥1s 才写一条；本页在 `wait_run` 后立刻读，1s 窗口内不该有第二条） | **加强**；三次现场都恰好 1 条。先前漏了数量上界，已补上 |

未加大超时、未缩规模。`tests/integration/extensions.test.ts` 整文件在补上界前 **15/15**；上界补上后再跑该文件。全套集成仍由压测承担（后续轮次会吃到新断言）。

## 整套集成负载下的稳定性（不要只报 Ctrl+C）

写本段时 `summary.jsonl` **35** 轮，**5 轮 exit=1**（用户看到 4/33 之后又多了 035）。zsh Ctrl+C 全程 pass，`firedWorker=0`。红的是 **三个不同用例**：

| 轮 | 用例 | 次数 | 性质 |
|---|---|---|---|
| 2 | orphan grace 自退 | 1 | 产品：8s 内 worker 没退 |
| 18 | sweepLogs / EXITED checkpoint | 1 | 没跑到 sweep；`terminal.create` `worker closed` |
| 21, 32, 35 | events survive reconstruction | 3 | 断言强于 next_cursor 契约；rest 为 `output.ready` |

真实全套负载下官方集成不是「偶发一次」：35 轮里 5 轮红、三条独立线索。Ctrl+C 是否修好仍不下最终结论。未提交。

---

# LOOP_FINDINGS — home_gone 腿不可靠（070/071），与 60s grace 必须分开写

## TAP

- `FAIL-homegone-suite-070.log`（42491ms）
- `FAIL-homegone-suite-071.log`（57491ms）
- 写本段时 072/073 同构续红，已另存 `FAIL-homegone-suite-072.log` / `073.log`。074 是 grace 那条腿，075 是 history 用例，TAP 也落了盘，本段只定性 home_gone。

断言两次一样：`gone HOME must terminate the worker`（`processExists(meta.pid)` 仍为 true）。同文件上一例「1500ms grace 自退」**两次都 pass**（~3637ms）。

## 耗时对照

`removing TERMBRIDGE_HOME makes the worker exit without waiting the full grace`：

| 轮次 | 结果 | 耗时 |
|---|---|---|
| 1–69（除 014） | pass | **3607–3662ms**（中位约 3614ms） |
| 014 | pass | **2109ms**（少见的快路径） |
| **070** | fail | **42491ms** |
| **071** | fail | **57491ms** |

通过并不等于 home_gone 快退：多数 pass ≈ 3.6s，和 grace 用例同一量级，其实是 **close 之后 1500ms `orphan_timeout` 兜住了**（测试先 `client.close()` 再 `rmSync`，6s 窗口装得下 1.5s grace）。014 的 2.1s 才像检测后立刻退。失败卡在 **rmSync 之后 6s 墙钟走完 pid 还在**，不是 waitForWorker 超时信息。用例 `{ timeout: 15s }` 未被 runner 切死，所以总耗时被拉到 42s/57s（含握手），但判定点仍是第 60 行。

6s 等待不是太紧：69 轮 pass 都在 3.6s 内退了。禁止加超时。

## 诊断（blocked_by_clients 不是原因）

全量 jsonl：`blocked_by_clients` **0**。070/071 对应 worker：

| 轮 | worker_id | 事件 |
|---|---|---|
| 70 第一例（grace） | `22c5c629-…` | `armed` grace=1500 → `orphan_timeout` idle=1801 **clients=0** |
| **70 第二例（homegone）** | `0c8477dc-…` | `armed` grace=1500 → **`home_gone` idle=338 clients=0** |
| 71 第一例 | `fa5da5e5-…` | `orphan_timeout` idle=1802 clients=0 |
| **71 第二例** | `cc946d9a-…` | **`home_gone` idle=337 clients=0** |

**检测触发了。** 两次都没有后续 `worker_exit`。`abandonOrphan` 记下 `home_gone` 之后卡在收尾：`stopPty()` → `killProcessTree` 里 **`Atomics.wait` 1500ms 同步堵事件循环**，再 `finalizeExit` → `flushUntilIdle`/checkpoint 往已经删掉的 HOME 写。`waitForFinalize(1500)` 的定时器在同步 `sleepSync` 期间发不出来；pid 在 6s 断言时还在。不是 stat 被吞，也不是客户端挡住。

## 产品修复（两条腿分开）

1. **`home_gone`：检测到就 SIGKILL PTY（`waitMs: 0`）并立刻 `process.exit(0)`**，不再走 1.5s 等待和刷盘。HOME 已经没了，优雅收尾没有对象。
2. **inode 身份：** `rmSync` 后 worker 自己 `mkdir` 可能把同路径建回来，`existsSync` 又为 true，home_gone 漏检、退回 1500ms grace。启动时记下 `dev+ino`，路径还在但 inode 变了也算 home_gone。

**不能笼统说「孤儿 worker 已修复」：**

| 腿 | 含义 | 070/071 之前 | 之后 |
|---|---|---|---|
| `orphan_timeout` | 无 daemon 满 grace（测试 1500ms / 默认 60s） | 多数可用；第 2 轮及偶发仍有 8s 内不退 | **未在本段证明修好** |
| `home_gone` | 状态根消失应立刻退、不等 grace | 检测有（~337ms），**退出不可靠** | 立即 SIGKILL+exit；inode 防重建漏检 |

实锤：隔离探针 10/10，rm 后 **344–371ms** 退出（修前同探针有 2 次 ~4.5s 走 grace）。`worker-orphan.test.ts`：grace 3939ms pass，homegone **586ms** pass。未加大超时、未放宽断言。未提交。

## 整套稳定性（更新）

写本段时约 **75** 轮，zsh Ctrl+C 仍 0 失败、`firedWorker=0`。红轮至少：2（grace）、18（create worker closed）、21/32/35（reconstruction 断言）、**70–73（home_gone 退出）**、074（grace）、075（history）。真实负载下是多用例稳定性问题，不是 Ctrl+C 一条。Ctrl+C 仍不下最终结论。

---

# LOOP_FINDINGS — 69→70 性质变化：home_gone 从「从未红」变成「连续必红」

第 72 轮 TAP：`FAIL-homegone-suite-072.log`（45436ms）。070/071/072（及 073）连续四轮同一断言。

## (a) 69→70 之间没有产品/测试改动，不是 reconstruction 回归

| 文件 | 本地 mtime | UTC | 相对 69/70 |
|---|---|---|---|
| `extensions.test.ts`（reconstruction 断言） | 20:46 CDT | **01:46Z** | 约第 36 轮，之后 **34 轮 homegone 全绿**（36–69） |
| `worker-orphan.test.ts` | 13:33 CDT | 18:33Z 前一日 | 远早于 70 |
| `process-control` `waitMs` | 22:58 CDT | **03:58Z** | **第 74 轮中**，70 之后 |
| `worker/main.ts` home_gone 快退 | 23:03 CDT | **04:03Z** | **第 75 轮前**，70 之后 |

第 69 轮结束 **03:29:34Z**，第 70 轮结束 **03:33:23Z**。这个空隙里 **没有** 改产品或测试。reconstruction 断言改完后又绿了 34 轮，时间对不上 70 的拐点。

## (b) 拐点是「检测到了但退不掉」越过 6s，随后泄漏让失败变稳

对齐（测试窗 = suite 结束 − SIGTERM 用例 − homegone 耗时；`home_gone` 来自 jsonl）：

| 轮 | 结果 | 测试窗 | `home_gone` | 检测距测试开始 | **检测到断言时还剩** | 随后 `worker_exit` |
|---|---|---|---|---|---|---|
| 69 | pass 3614ms | 03:29:28.4–31.98Z | 03:29:28.666Z idle=339 clients=0 | 297ms | **3317ms**（赶上 6s） | — |
| **70** | fail 42491ms | 03:32:38.9–33:21.4Z | 03:32:39.084Z idle=338 clients=0 | 220ms | **42272ms pid 仍在** | **无** |
| **71** | fail 57491ms | 03:38:46.0–39:43.5Z | 03:38:46.254Z idle=337 clients=0 | 215ms | **57276ms** | **无** |
| **72** | fail 45436ms | 03:45:19.4–46:04.8Z | 03:45:19.561Z idle=338 clients=0 | 207ms | **45229ms** | **无** |
| 73 | fail 54989ms | 03:51:38.0–52:33.0Z | 03:51:38.221Z idle=339 clients=0 | 225ms | **54763ms** | **无** |
| 74 | pass 2270ms | 03:58:43.1–45.4Z | 03:58:43.514Z | 395ms | 1875ms | shutdown +1.56s（`waitMs` 刚进 process-control） |
| 75 | pass **745ms** | 04:04:57.4–58.1Z | 04:04:57.755Z | 361ms | **383ms** | 快退已进 worker |
| 76 | pass **587ms** | 04:11:20.7–21.3Z | 04:11:20.898Z | 193ms | **394ms** | 快退 |

检测侧 69 和 70 **一样**：~200–300ms 内 `home_gone`，`clients=0`，`blocked_by_clients` 仍 0。变的是 **home_gone 之后到进程消失**：pass 约 3.3s（`killProcessTree` 的 1500ms `Atomics.wait` + `waitForFinalize` 1500ms），fail 则 **42–57s 仍活着、没有 `worker_exit`**。

6s 等待相对 3.3s 的通过路径只剩 ~0.7s 余量。`ps -axo`（timeout 2s）一旦变慢，同步等待就会顶穿 6s。第 70 轮第一次没退干净，泄漏的 worker 让后面几轮 `ps` 更慢 → **从间歇变成连续必红**。不是随机竞态。

环境（现在）：`tb-*` 临时目录 **18** 个（不是 160+）；`diagnostics.jsonl` **4.27MB**（skip-rotate 后一直涨）；当前 `ps ax` 约 **824** 行。诊断体积不是检测失败的原因（`home_gone` 照样写进 jsonl）。句柄/进程表变肥，才会让 **退出路径** 变慢。

修后同一次 200 轮里 75/76 homegone 已回到 **587–745ms**。禁止加超时。两条腿仍分开：grace/`orphan_timeout` 第 74 轮还红过；home_gone 是「检出后卡住」。未提交。

---

# LOOP_FINDINGS — 4886ms 慢分支：漏检后走了 SIGTERM 那条「刷完再退」

TAP：`FAIL-homegone-suite-072.log` / `073.log` / `074.log` 已落盘。**074 套件红的是 grace 用例**（49811ms `worker must self-exit once the orphan grace elapses`），同文件 homegone 是 **✔ 2270ms**。70–73 才是 homegone 连续失败；70–74 是套件连续 exit=1。

## 探针里 max=4886ms 卡在哪

第一轮探针诊断（inode 前，`homegone-probe-diagnostics.jsonl`）那两次慢样本 **都没走 home_gone**：

| worker | 检测 | idle_ms | timeout→`worker_exit` | 拆段 |
|---|---|---|---|---|
| `641e3cca` | **`orphan_timeout`** | 1806 | **1564ms** | 漏检等满 1.5s grace，再 `stopPty` 默认 `Atomics.wait(1500)`，然后 `finalizeExit`/`flushUntilIdle` |
| `dc1b950a` | **`orphan_timeout`** | 1645 | **1553ms** | 同上 |

所以 4886ms ≈「没当成 HOME 消失」+「优雅收尾 1.5s 同步等」+刷盘。隔离下最坏已经 4.9s，6s 窗口余量很小；负载下 `ps` 再慢就穿。检测本身（home 真消失时 ~330ms）是通的。

## 两条修复会打架，已拆开

- **SIGTERM / `orphan_timeout`**：HOME 还在，继续 `flushUntilIdle` 忽略退避、刷完再退。
- **`home_gone`**：tblog 目录没了，刷盘无意义。现在 **不 flush**（`flushed:false`），`stopPty({ waitMs: 0 })`，立刻 `process.exit(0)`。

inode 修补后分段探针 11 次（第 12 次被压测握手超时打断）：全部 `detect=home_gone`，`stop_pty_ms` 14–48ms，`flushed=false`，rm→死 **330–370ms**。6 秒窗口未改。

## 两条腿

| 腿 | 证据 | 负载下 |
|---|---|---|
| **`orphan_timeout`** | 累计 61+ 次；`blocked_by_clients` 始终 0 | 多数可用；第 2、74 轮 8s 内不退。**不能**说已修好 |
| **`home_gone`** | 检测可靠；退出曾卡在 1.5s 等待+刷盘 | 漏检会落到 timeout 腿（隔离 max 4.9s）。现已立刻退、不刷盘 |

未加大 6s 窗口。未提交。

---

# LOOP_FINDINGS — 第 70 轮起系统性劣化；Ctrl+C 有效样本截断在 1–69

第 76 轮 TAP：`FAIL-cli-waitrun-suite-076.log`。压测已停（loop pid 72550 与续跑 watchdog 已结束）。生产 1107/1577/1645 仍在。未提交。

## (1) 环境侧，不是产品在长跑里自己烂掉

干净临时 HOME、**不**走全套集成，单独跑稳定失败的那对用例：

```
✔ orphan grace … (3530ms)
✔ removing TERMBRIDGE_HOME … (581ms)
2/2 pass，总 4193ms
```

隔离下 home_gone 中位 ~0.6s，机制是通的。全套负载从第 70 轮起同一用例 42–57s 仍活着。结论：**累积环境让退出/握手变慢**，不是「跑了 70 轮之后产品状态机坏了」。

## (2) 累积量 vs 系统上限

| 项 | 实测 | 上限 | 逼近？ |
|---|---|---|---|
| TMPDIR 总条目 | **894** | 目录项无硬顶 | 肥，不是 inode 满 |
| `tb-*`/`termbridge-*` | **269 目录**（用户看到 174 时已继续涨） | — | 测试 HOME 没清干净 |
| `/tmp` tb-* | 19 | — | 否 |
| `diagnostics.jsonl` | 4.28MB | 覆盖文件不轮转 | 体积大，不是检测失败原因 |
| 系统打开文件 `lsof` | ~19050 | `kern.maxfiles` 184320；进程 `nofile` 1048575 | **否** |
| inode `df -i` | `/` 与 Data **0% iused** | 数十亿 free | **否** |
| 进程数 `ps ax` | 823 | `maxprocperuid` 4000 | **否** |
| 孤儿 worker PPID=1 | 约 1（用户点） | — | **不是进程泄漏主因** |
| 生产 worker 1645 RSS | ~76–78MB（用户：59→75） | — | 生产长跑涨 RSS，与隔离测试 HOME 累积是两件事 |
| 套件墙钟 | **1–69 均值 192s**（max 244s） | **70+ 均值 365s**（max 388s） | **几乎翻倍** |

fd/inode/nproc **都没顶到系统上限**。劣化形态是：套件从 ~190s 变成 ~380s，多个无关用例外都卡在 40–58s（`waitForWorker` 15s + 6–8s 等进程死 + 未执行的 15s test timeout）。`killProcessTree` 要对全表 `ps -axo` 再同步 `Atomics.wait(1500)`，进程表/残留 HOME 变肥后这条路径变慢，6s 窗口被顶穿。第 70 轮第一次没退干净 → 后面几轮更慢 → 失败从 home_gone 扩散到 grace、history、CLI wait-run、shutdown drain、max_total。

停循环后清掉 TMPDIR 下 288 个 `tb-*`/`termbridge-*`（不碰 `Application Support`）。

## (3) 压测对 Ctrl+C 的有效样本必须截断

**第 70 轮起环境已劣化。70 轮以后的所有结果，包括 zsh pass，不得用来支撑「Ctrl+C 修好/没复现」。** 不能拿 200 或 79 当分子分母。

| 区间 | 轮次 | zsh | `firedWorker` | 用途 |
|---|---|---|---|---|
| **有效** | **1–69** | **69 pass / 0 fail** | **0** | 唯一可引用的全套负载样本 |
| 无效 | 70–停 | zsh 仍 pass | 0 | 握手/收尾已经比原 flake 慢一倍，时序不是原条件 |

有效区间内仍是 **`firedWorker=0` 且 zsh 0 失败**：按原判定标准属于「worker 路径 deferred_fired 零命中」，**不能声称 Ctrl+C 修好**。P(69 次全空 \| p=3.4%)≈ 9%，排除不了稀有竞态，也证明不了修复。

有效区间内其它红（不算劣化）：2 grace、18 create worker closed、21/32/35 reconstruction（断言问题，已按契约改）。这些发生在 192s 正常套件时长里，仍算有效负载。

## (4) 决定：停跑，以 1–69 收尾，不在劣化环境里重跑 200

- 已停 loop 与续跑 watchdog，避免再攒无效轮次。
- **不**立刻再开 200 轮：有效结论已经是 69 次全套、`firedWorker=0`；再跑 11 小时除非环境先证明恢复到 ~190s/轮，否则分母仍然脏。
- 产品上 `home_gone` 立刻退、不刷盘，仍然保留（那是真问题，69 轮里检测也在触发；70 是退出变慢穿窗）。
- 若以后要补 Ctrl+C 统计，必须先确认套件时长回到 ~190s，再从头计 `firedWorker`。

未提交。

---

# LOOP_FINDINGS — 砍掉 fd / tmpdir 条目 / 69→70 代码回归；脚本累积也撑不起 190→365s

## 文件描述符：按你的实测排除

`ulimit -n` 1048575，`kern.maxfiles` 184320 / `maxfilesperproc` 92160，全系统 lsof ~18949，daemon 1107 fd=55，worker 1645 fd=51。**不是 fd 耗尽。**

## tmpdir 401 条目：实测不影响 create+worker

干净父目录、塞 401 个子目录、当时真实 TMPDIR（635 项）各 8 次 `mkdtemp`+`spawnWorker`+`waitForWorker`+ping（`tmpdir-spawn.json`）：

| 父目录 | 条目 | mkdir p50 | spawn+ping p50 | spawn max |
|---|---|---|---|---|
| 空 | 0 | **0.13ms** | **175ms** | 176ms |
| 人造拥挤 | 401 | **0.18ms** | **174ms** | 176ms |
| 真实 TMPDIR | 635 | **0.16ms** | **173ms** | 174ms |

mkdir 亚毫秒；worker 启动三组都在 170–176ms。**目录项数量解释不了 40–58s。**

## (1) 时间线：两次改动都不在 69→70

mtime UTC 对 `summary.jsonl`：

| 改动 | mtime UTC | 当时轮次 |
|---|---|---|
| skip-rotate `diagnostics/index.ts` | **00:04:20Z** | **第 4 轮**（第 3 轮 23:59:47Z 结束） |
| persist-diagnostics `--import` | 00:02:02Z | 第 4 轮 |
| 直播 jsonl 填过 1MB | ~00:57Z | 第 21 轮前后 |
| `extensions.test.ts` reconstruction（当前 mtime，含 `ready.length<=1`） | **01:46:32Z** | 第 35 轮 01:41:39Z 结束；第 36 轮 01:44:47Z 结束；**落在 36 刚结束 / 37 进行中** |

第 69 轮 03:29:34Z，第 70 轮 03:33:23Z。skip-rotate 在第 4 轮，reconstruction 在第 36/37 轮。reconstruction 之后 homegone 还绿了 32 轮（38–69）。**不是 69→70 回归。**

你 23:44 / 23:50 确认 `ready.length<=1`：若是 CDT（UTC−5）则是 **04:44Z / 04:50Z**，压测已停（04:36Z）——那是读报告的时间，不是文件落地。落地是 **01:46Z**。

## (2) 压测脚本累积：量过，带不起翻倍

每轮结束 `countDiag()` 整文件 parse：4.49MB / 23263 行 **25.4ms**。往 4.49MB 上 append 200 次 **3.3ms**（0.017ms/次），和小文件 3.0ms 一样。`summary.jsonl` 几十行。归档每 2s seek 增量，不重读全文件。这些发生在**轮与轮之间**，解释不了**轮内**从 3s 变成 40–58s。

归档任务已停。

## 定性

fd / inode / tmpdir 条目 / 4MB 追加 / skip-rotate / reconstruction 断言 **都不是 69→70 拐点**。拐点仍是轮内收尾变慢、第一次泄漏后套件 192s→365s。Ctrl+C 有效样本 **1–69**，`firedWorker=0`，不声称修好。未提交。

---

# LOOP_FINDINGS — 清理现场补记 + 清理后带负载 A/B（至少 10 轮全套）

## (a) 清理动作（当时数字，不改口）

- **时间：** 与 `valid-sample.json` 同一条命令，mtime **2026-09-13T04:36:39.605Z**（loop pid 72550 刚杀掉之后）。
- **匹配：** 名称前缀 **`tb-` 或 `termbridge-`**；扫描根是 **`$TMPDIR` 和 `/tmp`**；路径含 `Application Support` 则 skip。
- **没碰** `~/Library/Application Support/TermBridge`。生产 diagnostics.jsonl 仍是 **2026-09-12 10:06:24、2348 字节**；pid 1107/1577/1645 一直在。
- **清理前计数（我这边脚本，不是你看到的 183）：** TMPDIR 总条目 **894**；其中 `tb-*` 约 **185**（你记的 183 对得上这个前缀）、`termbridge-*` **84**，合计 **269**（268 目录 + 1 文件）；`/tmp` 另有 **19** 个 tb/termbridge。脚本打印 `removed leftover tb/termbridge entries **288**`，随后 TMPDIR 下 tb/termbridge **0**。
- **总占用字节：清理前没有 `du`。没量过。**

## (b) 清理前有没有量过这批残留如何拖慢 home_gone？

**没有。** 删之前没测：这 269 个 HOME 的 inode、readdir 耗时、是否有挂载残留、也没有把它们和 `killProcessTree`/`ps` 耗时对齐。清理后用 **401 个空 pad 目录** 测过 mkdir+spawn（~175ms，与干净目录无差）——那不是这 269 个真实残留 HOME，**不能事后当成「已经量过拖慢机制」。**

单跑两个用例过（home_gone 581ms / grace 3530ms）只说明无负载下产品路径能走通；**不能**单独推出「产品没问题」。A/B 必须是全套集成负载。

## (c) 清理后带负载 A/B

计划：同样 `npm run test:integration`（concurrency=1），连跑 **10 轮**，诊断写到 `review-artifacts/ctrlc-stress/post-cleanup/`，不并进原来的 Ctrl+C 计数。看 70–79 里红过的用例是否恢复绿。

- 恢复绿 → 环境累积成立，Ctrl+C 有效样本维持 **1–69**
- 仍红 → 累积不是主因，继续查产品

---

# LOOP_FINDINGS — 残留是测试 teardown 泄漏，不是产品往 TMPDIR 扔目录

A/B 进行中（写本段时 5/10）。每轮 `tb-*` 与 TMPDIR 总项记入 `post-cleanup/tmpdir-counts.jsonl`。

## 泄漏速率（与你的采样一致）

| 时刻 | tb-* | 备注 |
|---|---|---|
| A/B 开始前 | 1 | 你的采样 |
| 第 1 轮后 | 4 | 你的采样 |
| 第 2 轮后 | 8 | 你的采样 |
| 第 4 轮后 | 11 | 你的采样 |
| 第 5 轮后 | **12 tb-*** + **5 termbridge-mcp-***（TMPDIR 总 650） | 脚本快照 |

约 **2.5 个 tb-\*/轮**。外推 70 轮 ≈ 175，与清理前 tb-*≈185 吻合。是**每轮稳定泄漏**，不是单次异常。70–79 的 175–198 是数量阈值区间，对得上。

## 残留是谁的？（必须分开）

A/B 第 5 轮后目录名（当时 round 6 的 `tb-extensions-*` 是**正在跑**的 HOME，不算泄漏）：

| 前缀 | 5 轮后数量 | 来源 | 为何没删 |
|---|---|---|---|
| `tb-native-send-*` | 5 = 1/轮 | `native-send-contract.test.ts` `mkdtemp(tb-native-send-)` 设为 `TERMBRIDGE_HOME` | **没有 `after(rmSync)`，也不 import cleanup.ts**。测试 teardown 漏了。 |
| `tb-scope-other-*` | 5 = 1/轮 | `scope-and-auth.test.ts` 的 `otherProject` | `after()` 只 dispose/killHomeWorkers，**不删 sibling mkdtemp**。cleanup.ts 只删 `TERMBRIDGE_HOME`。测试 teardown 漏了。 |
| `termbridge-mcp-*` | 5 = 1/轮 | `mcp.test.ts` 的 `TERMBRIDGE_HOME` | `after()` 关 MCP/ipc，**自己不 rmSync(home)**；cleanup 的 after 理论上会删，实证每轮仍留 1 个（MCP 子进程可能让 rm 失败）。仍是**测试没把 HOME 删干净**，不是产品在 TMPDIR 另建目录。 |
| `tb-zsh-test-*` | 1 | `tests/helpers/shell.ts` 的 `ZDOTDIR` mkdtemp | 只在 `process.on("exit")` 里删；SIGKILL/异常退出不会跑。测试卫生。 |
| `tb-command-runs-*` | 1 | `command-runs.test.ts` | 文件有 `after(rmSync(home))`，偶发残留。测试卫生。 |

产品 worker/daemon **不会**在 `os.tmpdir()` 下 `mkdtemp(tb-*)`。它们写的是测试赋给的 `TERMBRIDGE_HOME`。这些目录是测试套件创建的隔离 HOME / 夹具，**测试该清没清**。不是「daemon 退出路径在系统 tmp 泄漏产品状态」。

这不等于「产品没问题」：home_gone 退出慢仍是产品路径；这里只定性 **TMPDIR 目录堆积的来源是测试 teardown**。A/B 未改这些 teardown（改了会破坏剂量曲线）。

---

# LOOP_FINDINGS — 三类分开写；sweepLogs 不是劣化

A/B 第 6 轮 **exit=1**，时长仍 **189s**（不是 365s）。failName：`sweepLogs keeps EXITED checkpoints that still have a registry row (186.5395ms)`，断言仍是 `worker closed`（与原压测 018 的 184ms `worker closed` 同构）。TAP：`post-cleanup/FAIL-sweeplogs-ab-06.log`。你同时刻 tb-*=16 / termbridge-*=7；脚本在第 6 轮结束后记到 tb_star=15 / termbridge_star=6 / TMPDIR=654。home_gone / grace / history / CLI / respawn / F05 / forty-waits **全部 pass**。

不许用「前 5 轮全绿」把第 6 轮 sweepLogs 说成累积劣化。

## 三类（结论强度不同，禁止混说）

### A 类 — 与残留量无关的既有 flake

在有效区间 **1–69**（低残留）就红过，或在 A/B 低残留（~16 个 tb-*）再红：

| 用例 | 低残留证据 | 高残留 70–79 | A/B 低残留 |
|---|---|---|---|
| **sweepLogs / create `worker closed`** | **原 018**，184ms | 无 | **A/B 第 6 轮** 186ms，tb-*≈15–16 |
| reconstruction `rest.length===0` | 021/032/035 | 无 | 断言已按契约改，本 A/B 未再红 |
| **orphan grace 8s 不退** | **原 002**，43379ms | 074 也红 | A/B 1–6 均 pass |

sweepLogs **必须从劣化证据里剔除，单独立案**：低残留两次同构（worker closed，~185ms，没跑到 sweep）。grace 在 1–69 就红过，也是 A 类；074 再红不能单独拿来当「只在 175+ 才出现」。

### B 类 — 只在高残留区（70–79，约 175–198 个）出现、1–69 从未红

| 用例 | 1–69 | 70–79 | A/B 1–6（tb-* 1→16） |
|---|---|---|---|
| **home_gone** | 0 次（1–69 全 pass，~3614ms） | **070–073 连续** 42–57s | **6/6 pass**，时长 ~186s |
| history reads old generations | 0 | 075 | 6/6 pass |
| CLI run and wait-run | 0 | 076 | 6/6 pass |
| respawn bypass max_total | 0 | 078 | 6/6 pass |
| F05 shutdown drain | 0 | 079 | 6/6 pass |
| forty parallel waits | 0 | 079 | 6/6 pass |

这一簇才是剂量-反应**候选**。A/B 还在低剂量端（外推 10 轮 ≈25 个 tb-*）。剩下 4 轮继续跑完，红了不停、不改 teardown。

### C 类 — Ctrl+C 本体

`firedWorker`（`deferred_fired` 且有 `worker_id`）：原有效区间 **0/69**，劣化段 70–79 不作数，A/B 至第 6 轮仍 **0**。机制未复现。**不能声称修好。**

## A/B 对齐表（每轮计数 ↔ exit/failNames）

| A/B i | duration | exit | tb-* | termbridge-* | TMPDIR 总项 | failNames |
|---|---|---|---|---|---|---|
| 0 开始 | — | — | 1 | — | — | — |
| 1 | 185s | 0 | 4 | — | — | （空） |
| 2 | 188s | 0 | 8 | — | — | （空） |
| 4 | 185s | 0 | 11 | — | — | （空） |
| 5 | 187s | 0 | 12 | 5 | 650 | （空） |
| **6** | **189s** | **1** | **15**（你采 16） | **6**（你采 7） | 654 / 你采 166† | **sweepLogs worker closed 186ms** |

† 你采到 TMPDIR 总项 166、脚本 654：采样时刻不同（套件中途 vs 结束后），tb-* 差 1。B 类用例本轮全绿。源：`post-cleanup/summary.jsonl` + `tmpdir-counts.jsonl`。

## A/B 10/10 跑完（不停、不改 teardown）

`final.json`：ran=10，suite_fail=**1**（仅第 6 轮 sweepLogs），mean **186.7s**。B 类 7 个监视项 **0 失败**。zsh Ctrl+C 10/10 ✔。`deferred_fired` worker=**0** / forced=10。

| A/B i | dur | exit | tb-* | termbridge-* | TMPDIR | failNames |
|---|---|---|---|---|---|---|
| 0 | — | — | 1 | — | — | — |
| 1 | 184.5s | 0 | 4 | — | — | （空） |
| 2 | 188.2s | 0 | 8 | — | — | （空） |
| 4 | 185.0s | 0 | 11 | — | — | （空） |
| 5 | 186.6s | 0 | 12 | 5 | 650 | （空） |
| **6** | **189.4s** | **1** | **15** | **6** | 654 | **A 类 sweepLogs worker closed 186ms** |
| 7 | 188.5s | 0 | 17 | 7 | 657 | （空） |
| 8 | 183.5s | 0 | 19 | 8 | 660 | （空） |
| 9 | 188.4s | 0 | 21 | 9 | 663 | （空） |
| 10 | 185.8s | 0 | 21 | 10 | 664 | （空） |

低剂量端：10 轮累到 **tb-*≈21**（+10 个 mcp HOME），套件时长钉在 **184–189s**。B 类全部绿。唯一红的是 A 类 sweepLogs。这就是「~25 个残留仍全绿（对 B 类）」的低剂量证据；不能拿它证明 175+ 区的 B 类失败「不是真的」，只能说明 **B 类在低残留+~186s 套件下不出现**。

### 三类收口

- **A**：sweepLogs 独立 flake（018 + A/B6，低残留、~185ms `worker closed`）。grace 也是 A（002 就红过）。reconstruction 是断言/契约，已改。
- **B**：home_gone 等只在 70–79 高残留+~365s 套件出现；A/B 低剂量 10 轮 0 次。候选仍是「残留/收尾变慢」，不是已证实的产品功能回归。home_gone 立刻退仍是产品补丁，与测试泄漏分开。
- **C**：Ctrl+C `firedWorker` 有效区间 **0/69**，A/B **0/10**。机制未复现。**不能声称修好。** 有效分母不得用 70+。

生产 1107/1577/1645 全程存活。未提交。


