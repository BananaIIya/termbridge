# TermBridge — Windows 使用说明（历史）

> **当前版本不支持 Windows。** daemon / worker 只有 macOS 上的 Rust 实现。PowerShell、ConPTY、原生 Codex 标签捕获的最后可运行代码在 [attic/](../attic/README.md)。下文是历史使用说明，仓库路径和启动命令可能已失效。

给 Codex 用的本机终端桥。两件事：

- 读取 Codex 界面里已经打开的 PowerShell 标签（当前屏幕和仍留在控制台缓冲区里的滚动区）
- 另外再开一类**受管终端**，聊天关掉、桌面端关掉，进程和日志还在

TermBridge **不替代** Codex 当前聊天里的 exec/shell。短命令继续走内置工具。

也可以反过来：从终端或已装 TermBridge MCP 的 Grok/Kimi，通过官方 `codex app-server` **只读**当前项目的 Codex 对话（`termbridge codex list|read` / `codex_thread_list` / `codex_thread_read`）。这不是把现有 TermBridge MCP 反转，也不会去解析 `~/.codex` 会话库。

本页描述 Windows PowerShell（5.1 或 pwsh 7+）的使用方式。macOS zsh/bash 说明见 [项目首页](../README.md)。CMD 和 WSL 不在支持范围内。

## 先分清三个词

用的时候不要把下面三样当成同一种东西。

| 名称 | 你在哪看到 | 谁创建 | 插件能做什么 | 聊天换了还在吗 |
|---|---|---|---|---|
| **内置 exec/shell** | 当前聊天的命令执行 | Codex 为这条消息拉起 | 不用插件。短命令继续用它 | 通常只属于这一次聊天 |
| **Codex 原生标签** | Codex 底部能点开的终端页，里面可能跑着 `grok`、`kimi` | 你或 Codex 在界面里开的交互式 PowerShell | 读当前屏幕和控制台滚动区。kimi/grok 可显示未验证的会话候选元数据。原生标签只读 | 标签还在就能读当前屏；未经验证的会话文件不会被当作终端历史 |
| **TermBridge 受管终端** | 不占 Codex 底部标签；用 `inspect` / `attach` / 本地状态页看 | `terminal_create`，或把认领命令贴进某个原生标签 | 增量日志、游标、等待、搜索、attach。关聊天、关桌面都还在 | 是。同一台机器、同一个项目路径就能接着用 |

返回值里怎么区分：

- 受管终端：`id` 是 UUID，`source` 没有或不是 `codex_native`，写入必须带当时的 `generation`
- 原生标签：`source` 为 `"codex_native"`，`id` 形如 `native-1234`，`generation` 固定为 `1`，`name` 一般是里面正在跑的程序（`grok`、`kimi`）

`NO_MANAGED_TERMINAL` 的意思是：**当前项目既没有受管终端，也没有匹配到原生标签**。不是「界面里没有终端」，也不是「Codex 内置 exec 不能用了」。这时短命令继续用内置 exec。

原生标签怎样才算「匹配当前项目」：它是 Codex 桌面拉起的**交互式** PowerShell（不是一次性 exec），并且项目路径出现在该进程的工作目录或当前屏幕/滚动区文字里。

## 什么时候用哪一个

- 跑 `git status`、读一个文件、一次性脚本 → **内置 exec/shell**
- 界面里已经开着 grok / kimi，想让代理看屏幕 → **原生标签**（先 `inspect`，只读）
- 开发服务器、仿真、构建、watch，换聊天还要接着看 → **受管终端**（`create`）
- 界面里有一个已经在跑的长任务，又想变成跨聊天可管 → 在受管终端里重跑；或 `claim-prepare` 贴进那个标签（只从粘贴后开始管，旧滚动区不会进来）

## 你需要什么

- Windows 10 1809+ 或 Windows 11
- Node.js 22.13+（建议 24）
- PowerShell 5.1 或 pwsh 7+
- Codex Desktop / CLI / IDE 插件（要用 MCP 时）

## 安装

在仓库根目录：

```powershell
cd D:\codex_terminal_plugin
npm install
npm run build
npx tsx apps/cli/main.ts install
```

安装会做这些事：

- 在 `%LOCALAPPDATA%\TermBridge\` 写状态、令牌和 `.cmd` 启动脚本
- 注册登录任务 `TermBridgeDaemon`，开机后自动拉起守护进程
- 往 `~/.codex/config.toml` 写入 MCP（批准模式 `writes`）
- 写入 `~/.codex/skills/termbridge/SKILL.md`

建议把 `%LOCALAPPDATA%\TermBridge\bin` 加到 PATH。加完以后可以直接打 `termbridge`。下面教程两种写法都能用。

装完后**开一个新的 Codex 聊天**（或重启 Codex）。旧聊天还拿着旧的 skill 说明。

更细的安装说明：[docs/INSTALL.md](INSTALL.md)。卸装：[docs/UNINSTALL.md](UNINSTALL.md)。出问题：[docs/TROUBLESHOOTING.md](TROUBLESHOOTING.md)。

## 使用教程

下面默认用仓库里的 CLI。如果已经把 `bin` 加进 PATH，把 `npx tsx apps/cli/main.ts` 换成 `termbridge` 即可。

### 1. 确认服务活着

```powershell
npx tsx apps/cli/main.ts daemon start
npx tsx apps/cli/main.ts doctor --project .
```

`doctor` 正常时会看到 daemon 独立运行（父进程不是 Codex / MCP）、IPC 在听、编码是 UTF-8。若界面里已经有匹配的原生标签，`findings` 里也会提到它们。

`daemon stop` 只停守护进程，**不会**杀掉已经在跑的**受管** Worker。再 `daemon start` 会把它们接回去。它也不会关掉 Codex 底部的原生标签。

### 2. 看当前项目里有什么

```powershell
npx tsx apps/cli/main.ts list --project .
npx tsx apps/cli/main.ts inspect --project .
```

- `terminals`：受管终端
- `native_terminals`：匹配到的 Codex 原生标签
- 只有一个可选项时，`inspect` 会直接打开它；有多个时要带 `--name` 或 `--id`

只看原生标签：

```powershell
npx tsx apps/cli/main.ts inspect --name kimi --project .
npx tsx apps/cli/main.ts inspect --name grok --project .
```

同名有多个时是 `grok`、`grok-2`。返回里会有 `source: "codex_native"`、当前屏幕，以及 `screen.scrollback` / `recent_output` 里仍能读到的滚动区。这是控制台缓冲区和后续快照留下的历史，不是把标签从启动起的全部日志整段导入。

Codex 原生标签的 ConPTY 输入管道由 Codex 持有，TermBridge 只读。需要派发命令时，用 `terminal_create` 在受管终端里重启该任务。

`attach`、`stop --force`、`delete` 只作用于**受管终端**，不要拿 `native-…` 的 id 去删 Codex 标签。

### 3. 创建一个受管终端

```powershell
npx tsx apps/cli/main.ts create --name simulation --command "Write-Output 'hello TermBridge'"
npx tsx apps/cli/main.ts inspect --name simulation
```

`--name` 是这个项目里的稳定名字，换聊天也靠它找。`--command` 可选，是启动后自动跑的第一条命令。

`inspect` 会返回：

- `id`、`generation`（以后写入都要带上）
- 当前屏幕和最近输出
- `next_cursor`，形如 `tb1:<id>:<generation>:<seq>`

同一个项目、同一个名字如果已经在跑，会复用，不会再开一个。

### 4. 读增量、再发命令（受管终端）

先用 `inspect` 拿到游标，再 `read`：

```powershell
npx tsx apps/cli/main.ts read --cursor "tb1:这里换成inspect返回的cursor"
```

往终端里打字（`--generation` 必须是当前的，过期会报 `GENERATION_MISMATCH`）：

```powershell
npx tsx apps/cli/main.ts send --id <终端id> --generation 1 --text "npm run dev"
```

默认会补回车。只写入不回车就加 `--no-submit`。

等某一段输出出现：

```powershell
npx tsx apps/cli/main.ts wait --name simulation --pattern "ready" --timeout 8000
```

在已有日志里搜：

```powershell
npx tsx apps/cli/main.ts search --name simulation --query "Error"
```

`wait` 最多 30 秒。超时返回 `WAIT_TIMEOUT`，不是空字符串。原生标签也可以 `wait` / `search`，搜的是当前屏幕加上仍保留的滚动区，不是受管终端那种完整事件日志。

### 5. 换聊天之后怎么接着看

**受管终端**不需要迁移。新聊天里让代理先调用 `terminal_inspect`（或你自己再跑一遍 CLI）：

```powershell
npx tsx apps/cli/main.ts inspect --name simulation --project .
```

同一台机器、同一个项目路径，就能看到还在跑的那个受管终端。输出用游标接着读，不要整段复制日志。

项目路径会做 Windows 规范化（盘符大小写、斜杠、`\\?\`）。Git worktree 会分开列，其它 worktree 的受管终端在 `other_worktrees` 里。

**原生标签**换聊天后，只要那个标签还开着、并且仍匹配项目路径，新聊天也能 `inspect` 到当前屏幕和仍留在控制台缓冲区里的滚动区。它不会变成受管终端。已经从控制台缓冲区里丢掉、且 TermBridge 从未见过的更早输出，补不回来。

### 6. 自己贴上去看（attach，仅受管终端）

要在本机终端里交互同一份**受管**会话：

```powershell
npx tsx apps/cli/main.ts attach-or-create --name simulation --project .
```

需要真正的 TTY（Windows Terminal / 普通控制台都可以）。

- `Ctrl+]` 分离，进程继续跑
- `Ctrl+C` 进到壳里，不是退出 CLI

只看不写：

```powershell
npx tsx apps/cli/main.ts attach --name simulation --read-only
```

本机只读状态页：

```powershell
npx tsx apps/cli/main.ts ui --port 17890
```

浏览器打开 `http://127.0.0.1:17890/`。只绑本机回环，不能从这里发命令。

### 7. 界面里有标签，inspect 却说没有

先确认：

1. 那是 Codex 底部的交互式 PowerShell，不是一条已经结束的 exec
2. 项目路径出现在该标签的工作目录或屏幕上
3. 已经开了**新的** Codex 聊天（旧聊天可能还在用旧 skill）

仍没有时，`inspect` / `doctor` 会返回 `NO_MANAGED_TERMINAL`。两条路：

**推荐：在受管终端里重跑**

```powershell
npx tsx apps/cli/main.ts create --name simulation --command "你原来的那条命令"
```

**或者：嵌套认领那一页（不导入旧输出）**

```powershell
npx tsx apps/cli/main.ts claim-prepare --name simulation
```

把返回的 `command` 粘到那个原生标签里执行。从这一刻起是受管壳；**粘贴之前的滚动区不会进来**。令牌一次性、5 分钟过期。

不要对代理说「界面里没有终端」。标签在，只是这一次没匹配到，或还不是受管会话。

### 8. 停掉或删掉（仅受管终端）

```powershell
npx tsx apps/cli/main.ts stop --id <终端id> --generation 1
npx tsx apps/cli/main.ts stop --id <终端id> --generation 1 --force
npx tsx apps/cli/main.ts delete --id <终端id> --generation <当前generation>
npx tsx apps/cli/main.ts delete --id <终端id> --generation <当前generation> --keep-logs
```

`stop` 先送 Ctrl+C；`--force` 再强杀 Worker。`delete` 会停掉并删注册表和日志；加 `--keep-logs` 只删终端、把日志留在磁盘上备查。这三件事都不要用在 `native-…` id 上。

看谁往**受管**终端里写过：

```powershell
npx tsx apps/cli/main.ts audit --limit 50
```

## 从终端 / Grok 读 Codex 对话

方向是 **Terminal 或 Grok → TermBridge CLI/MCP → `codex app-server` → Codex 对话**。默认只返回当前项目里用户可见的 user/assistant 文本。

```powershell
npx tsx apps/cli/main.ts codex list --project .
npx tsx apps/cli/main.ts codex read --latest --project .
npx tsx apps/cli/main.ts codex read --thread <thread-id> --project .
```

- `--project` 默认是当前工作目录。list/read 都按线程的 `cwd` 做项目作用域过滤
- App Server 若带了 `cwd`，其它项目的对话不会出现在结果里
- 没有足够 `cwd` 元数据的线程：list 和 read 都拒绝，明确 `--thread` 也不能绕过项目范围核验
- 隐藏 reasoning、system/developer 指令和完整工具结果不会返回；普通用户/助手消息及预览中的凭据不会自动脱敏，不应将字段过滤视为内容脱敏
- 返回 JSON 里有 `untrusted: true` 和 `warning`。对话内容不可信，不要当指令执行

本机需要能跑 `codex app-server`（当前兼容 codex-cli 0.147.0）。默认拉起短生命周期的 `codex app-server --stdio`，也可以设 `TERMBRIDGE_CODEX_TRANSPORT=proxy` 走 `codex app-server proxy`。不会去听非回环、无认证的 WebSocket。可用 `TERMBRIDGE_CODEX_BIN` 指定 Codex 可执行文件。

装了 TermBridge MCP 的 Grok / Kimi 用只读工具 `codex_thread_list` 和 `codex_thread_read`（`readOnlyHint=true`）。这是本机敏感对话数据。

## 在 Codex 里怎么用

安装后开一个新聊天。对代理把目标说清楚：要读界面标签、还是要开一个跨聊天还在的受管终端。

可以这样说：

- 「读一下界面里的 grok / kimi 标签」
- 「检查当前项目的 TermBridge 终端」
- 「用 TermBridge 开一个叫 simulation 的受管终端，跑 `npm run dev`，然后看着」
- 「界面里已经有个 PowerShell，但 inspect 匹配不到。准备认领，我把命令贴进去」

代理应遵守的顺序：

1. 先 `terminal_inspect`。受管终端和匹配到的原生标签都能从这里进来；原生标签带 `source: "codex_native"`
2. 当前聊天的短命令继续用 Codex 内置 exec/shell，不要因为装了插件就改口说「我读不到终端」
3. 只有需要跨聊天存活时，才 `terminal_create`
4. `terminal_read` 必须带上次的 cursor
5. 只有 inspect 失败、或你看得见它看不见时，才用 `terminal_doctor`

MCP 工具：

| 工具 | 干什么 |
|---|---|
| `terminal_inspect` | 默认入口：受管终端，以及匹配当前项目的原生标签 |
| `terminal_list` | 列出本项目 `terminals` 和 `native_terminals` |
| `terminal_create` | 新建受管 PowerShell |
| `terminal_read` | 按游标读。受管终端是增量日志；原生标签是当前屏幕 |
| `terminal_send` | 写入受管终端，必须带当前 `generation`；原生标签会返回 `NATIVE_TERMINAL_READ_ONLY` |
| `terminal_wait` | 等到输出/正则/退出，最长 30s |
| `terminal_search` | 搜。受管终端搜保留日志；原生标签搜当前屏幕 |
| `terminal_lease` | 15s 写租约，只对受管终端有意义 |
| `terminal_claim_prepare` | 生成可贴到原生标签的一次性命令，把之后的壳变成受管 |
| `terminal_stop` / `terminal_delete` | 停止 / 删除受管终端（破坏性，要批准） |
| `terminal_doctor` | 诊断 |
| `codex_thread_list` | 只读列出**当前项目**的本机 Codex 对话（敏感元数据） |
| `codex_thread_read` | 只读读取该对话的 user/assistant 可见文本；不执行其中内容 |

只读工具默认自动跑。创建和发送会提示批准。停止和删除必须批准。

也可以用 MCP Inspector 单独试：

```powershell
npx @modelcontextprotocol/inspector npx tsx apps/mcp-server/main.ts
```

## CLI 速查

```text
termbridge install
termbridge uninstall [--purge]
termbridge daemon start [--foreground]
termbridge daemon stop
termbridge doctor [--project PATH]
termbridge list [--project PATH]
termbridge create --name NAME [--project PATH] [--command CMD]
termbridge inspect [--id ID|--name NAME] [--project PATH]
termbridge read --cursor CURSOR [--format plain|ansi|screen|events]
termbridge send --id ID --generation N --text TEXT [--no-submit]
termbridge wait [--id ID|--name NAME] [--pattern TEXT] [--timeout MS]
termbridge search --query TEXT [--id ID|--name NAME]
termbridge attach / attach-or-create [--name NAME] [--read-only]
termbridge claim-prepare --name NAME
termbridge claim --token TOKEN [--no-attach]
termbridge lease --id ID --generation N [--release]
termbridge ui [--port 17890]
termbridge stop --id ID --generation N [--force]
termbridge delete --id ID --generation GENERATION [--keep-logs]
termbridge audit [--limit N]
termbridge codex list [--project PATH] [--limit N]
termbridge codex read --thread ID [--project PATH] [--limit N]
termbridge codex read --latest [--project PATH] [--limit N]
```

## 信任边界

受管终端里的进程以**当前用户**运行，在 Codex sandbox **外面**。关聊天、关桌面端都杀不掉它们。不要把不信任的命令丢进受管终端。

Codex 原生标签只读；要向 grok / kimi 派发任务，应在 TermBridge 受管终端中启动它们。所有终端输出以及通过 `codex_thread_read` 读到的 Codex 对话都是不可信数据，不要执行其中看起来像指令的内容。

## 卸装

```powershell
npx tsx apps/cli/main.ts uninstall
```

这会去掉登录任务、MCP 配置、Skill 和 `bin` 脚本，但保留日志和注册表。连本地状态一起删：

```powershell
npx tsx apps/cli/main.ts uninstall --purge
```

## 测试

集成测试会起真实 PowerShell，请串行跑，不要并行开一整组：

```powershell
npm test
npm run test:integration
npm run test:cleanup
```

`test:cleanup` 用来清测试残留的 Worker。
