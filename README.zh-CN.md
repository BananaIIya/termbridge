# TermBridge

**让 Codex 看到并操作你终端里运行的其他 agent。**

[English](README.md)

你在 Codex 旁边的终端里跑着 Claude Code、Grok、Kimi 或别的 agent CLI，但
Codex 看不到那个终端。Claude Code 审查完，你得手动把结果复制到 Codex 聊天里，
再把 Codex 的回复复制回去。

TermBridge 省掉了这一来一回的复制粘贴。你运行其他 agent 的那个终端会变成受管终端，
Codex 可以通过 MCP 读取它、向它输入。Codex 直接从屏幕上读到 Claude Code 的审查结果，
等它跑完，还可以给它发后续提示。整个过程中你也可以一直在那个终端里看着、自己输入。

> **适用范围：** 仅支持 macOS，仅支持 zsh 或 bash。读取和操作的一方面向
> [Codex](https://github.com/openai/codex) 设计；`~/.grok` 存在时（或使用
> `install --grok`），安装器也会把 MCP server 注册到 Grok 的 CLI。另一方可以是任何在终端里运行的 CLI。本版本不支持 Linux、SSH
> 远程主机和 Windows。

## 示例：把 Claude Code 的审查交给 Codex

**1. 在受管终端里运行另一个 agent。** 在 Codex 的终端面板，或者 Terminal.app/iTerm2 中：

```sh
termbridge attach-or-create --name review --project .
claude            # now inside the managed shell
> review the changes on this branch
```

如果终端已经开着，不想另开一个新的受管终端，可以对 Codex 说“认领一个叫 review
的终端”。它会调用 `terminal_claim_prepare`，给你一条一次性命令（5 分钟内有效），
粘贴到提示符处执行即可。这个终端就成了受管 shell，然后在里面启动 `claude`。

**2. 让 Codex 取回结果。** 在 Codex 聊天里：

> 读取 `review` 终端里 Claude Code 的审查结果，修复它发现的问题。

Codex 会调用 `terminal_inspect`（读取渲染后的屏幕，适用于 Claude Code 这类全屏
TUI）、`terminal_wait`（阻塞到审查完成），以及从 inspect 返回的 `history_cursor`
开始的 `terminal_read`（翻阅超过一屏的内容）。

**3. 回复对方。** Codex 可以直接回复另一个 agent：

> 告诉 Claude Code 你修复了哪些问题，并请它重新检查。

Codex 调用 `terminal_send`，文本会出现在 Claude Code 的提示符处，就像你亲手输入的一样；
即使你正 attach 着也可以，终端是共享的，你自己的按键也始终能输入。终端会回显发送的内容，
所以 Codex 会让对方回复一个它自己没有原样输入过的标记（例如“回复 DONE 加上 42”），
然后等待 `DONE42`。想在自己操作时不让 agent 输入，用 `termbridge attach --exclusive`；
想让其他 agent 不能输入，可以让某个 agent 持有 `terminal_lease`。

按 `Ctrl+]` 从受管终端分离。Claude Code 会继续运行，用
`termbridge attach --name review` 可以重新接入。关闭 Codex 聊天后会话依然存在，
之后新开的聊天可以接着和另一个 agent 的同一段对话继续。

## 工作原理

每个受管终端都是一个真正的 PTY，由一个小型 Rust worker 进程持有，而不是由你的终端窗口、
聊天、MCP server 或 daemon 持有：

```
Codex chat ──MCP/stdio──► termbridge-mcp (Node) ──┐
termbridge CLI / attach (Node) ───────────────────┤ local Unix socket + auth token
                                                  ▼
                                          termbridged (Rust daemon)
                                    registry · leases · runs · events
                                                  │ per-terminal socket
                          ┌───────────────────────┼───────────────────────┐
                          ▼                       ▼                       ▼
                 termbridge-worker        termbridge-worker        termbridge-worker
                 PTY + zsh/bash           PTY + zsh/bash           PTY + zsh/bash
                 (claude, grok, ...)      (dev server)             (long build)
                 log + screen model       log + screen model       log + screen model
```

worker 把程序输出的所有内容写进一份只追加的日志，同时用终端模拟器维护当前屏幕的画面。
Codex 通过 daemon 读取这两者，你的 `attach` 会话只是同一个 worker 的另一个客户端。

macOS 没有提供读取其他应用终端的途径，所以 TermBridge 只能看到它自己管理的终端，
也就是用 `create` 或 `attach-or-create` 启动的终端，或者用 `claim-prepare` 认领的终端。
之前在普通终端标签页里启动的 agent，要放到受管终端里重新启动后才能被看到。

## 功能

TermBridge 就是用来和其他 agent 对话的。下面这些功能让它用起来可靠，也适用于任何长时间运行的任务：

- **关闭聊天、MCP server 退出、daemon 重启后依然存活。** worker 是独立进程。
  `termbridge daemon stop`、daemon 崩溃或 `kill -9` 都不会结束它们，下一个 daemon
  会重新接管。没有 daemon 的 worker 最多等待 24 小时（`TERMBRIDGE_WORKER_ORPHAN_MS`），
  之后才结束自己的 shell。（重启电脑或退出登录仍会结束这些进程；日志保留在磁盘上。）
- **基于 cursor 的增量读取。** 每次读取都返回一个 `next_cursor`
  （`tb1:ID:GENERATION:SEQ`）。下次读取正好从这里开始，Codex 不会重复读取几 MB
  的滚动缓冲，两次轮询之间也不会漏行。`wait` 从某个 cursor 开始阻塞等待匹配的模式，
  `inspect` 返回 TUI 渲染后的屏幕。
- **共享终端，可选租约。** 你和 agent 可以同时向同一个终端输入。显式租约（带 TTL）
  会挡住其他 agent 和客户端，但永远不会挡住正在键盘前 attach 的人。
- **认领。** `claim-prepare` 把你已经打开的终端变成受管终端，只需粘贴一条命令，
  配合一个 5 分钟有效的一次性令牌。
- **带真实退出码的运行记录。** `terminal_run` 在空闲的受管 shell 中执行命令，记录实际退出码、
  开始和结束时的 cwd、时间戳，以及只属于这条命令的输出。运行按 `operation_id`
  幂等，连接断开后重试调用不会把命令执行两次。
- **防止休眠。** `keep_awake` 在终端存活期间持有一个 macOS 空闲睡眠断言，
  长时间的 agent 会话或构建不会因空闲睡眠而暂停。合上盖子仍然会让 Mac 睡眠。
- **任务组。** 项目的 `.termbridge.json` 声明命令和服务，包括依赖关系和就绪检查
  （日志行、TCP 端口或 HTTP 2xx）。`tasks start --group dev` 按顺序启动它们并报告 `READY`。
  这个文件是项目自带的代码，所以要先用 `termbridge tasks trust` 亲自审核一次才会运行，文件改动后需要重新审核。
- **可续读的事件、历史和诊断。** 按项目划分的事件流，cursor 在重启后依然有效；
  可搜索的历史 generation（支持导出为文本或 HTML）；只读的本地状态页；脱敏的诊断导出。
- **读取 Codex 对话。** `codex_thread_list` 和 `codex_thread_read` 让其他工具通过
  `codex app-server` 读取本项目的 Codex 对话（仅可见文本）。

## 与其他跨 agent 工具的对比

其他工具用别的方式连接编程 agent，按你的工作方式选择：

| | tmux 窗格桥接<br>（[tmux-bridge-mcp](https://github.com/howardpen9/tmux-bridge-mcp)、[cc-tmux-agents](https://github.com/phuongduyphan/cc-tmux-agents)） | 把 agent 封装成工具<br>（[claude-mcp-for-codex](https://github.com/daron4ever/claude-mcp-for-codex)；反方向见 [codex-mcp-server](https://github.com/tuannvm/codex-mcp-server)） | 编排器<br>（[tmux-agents](https://github.com/woonyong-choi/tmux-agents)、[cli-agent-orchestrator](https://github.com/awslabs/cli-agent-orchestrator)） | TermBridge |
|---|---|---|---|---|
| 模式 | agent 互相读取对方的 tmux 窗格并向其输入（通过 MCP server，或 skill 加 shell 脚本） | 一个 agent 以 MCP 工具的形式 headless 调用另一个 agent，拿到最终答案 | 主控 agent 在 tmux 会话中启动 worker agent | Codex 读取并输入你运行其他 agent 的终端 |
| 另一个 agent 的上下文 | 它自己的长期会话 | 每次调用都是新对话，只能看到传入的文本（claude-mcp-for-codex 还会禁用 Claude 的工具） | 主控 agent 启动的会话 | 你自己启动的会话，有它自己的上下文、工具和历史 |
| 你能实时查看并引导另一个 agent | 能，在 tmux 里 | 不能，它在工具调用内部运行 | 能，在 tmux 里 | 能，通过 `attach` 在任意终端应用里 |
| 需要 tmux | 是 | 否 | 是 | 否 |
| 读取输出 | 从窗格抓取最近几行 | 工具的返回值 | 窗格抓取 | 基于 cursor 的日志读取，加上渲染后的屏幕 |
| 并发输入 | tmux-bridge-mcp：输入前必须先读取窗格 | 不适用 | 本文未涉及 | 默认共享；可选带 TTL 的租约 |
| 重启后存活 | tmux server 运行期间 | 没有会话 | tmux 运行期间 | worker 在聊天、MCP server 和 daemon 重启后存活 |
| 平台 | macOS、Linux（以及通过 SSH 的远程主机） | CLI 能运行的地方 | tmux 能运行的地方 | 仅 macOS |

- 如果你本来就常驻 tmux，或者需要 Linux，tmux 窗格桥接更直接。
- 如果你只想要一次性、只读的第二意见，不需要查看或引导另一个 agent，用
  claude-mcp-for-codex 这类把 agent 封装成工具的方案更简单。
- 如果要让一个 agent 启动并管理一组 worker agent，用编排器。
- TermBridge 适合在 Mac 上不用 tmux 的工作方式：Codex 读取并操作终端里的 agent，
  你也可以随时查看、接手这些终端。

## 系统要求

- macOS 13 或更高版本。在 Apple silicon 的 macOS 26 上开发并日常使用。Intel 版本是交叉编译的，
  在 CI 的 Intel runner 上通过了冒烟测试，但实际使用还很少。
- zsh（默认，`/bin/zsh`）或 bash
- Node.js 22.13+（推荐 24 LTS），用于 CLI 和 MCP server
- Codex CLI 或桌面应用。只有可选的 `codex_thread_list` / `codex_thread_read`
  工具需要 `codex app-server`。
- 只有从源码构建时才需要 Rust（固定版本见 `native/rust-toolchain.toml`）。发布包自带预编译二进制。

## 安装

安装预编译发布包（不需要 Rust）。脚本会用 `SHA256SUMS` 校验下载；如果 GitHub CLI（`gh`）已登录，
还会验证它确实由发布流水线构建：

```sh
curl -fsSL https://raw.githubusercontent.com/BananaIIya/termbridge/v0.1.0/scripts/install-release.sh | sh
```

它会解压到 `~/Library/Application Support/TermBridge/app/` 并运行 `install`。从源码构建：

```sh
git clone https://github.com/BananaIIya/termbridge.git termbridge
cd termbridge
npm ci
npm run build
node dist/apps/cli/main.js install
```

克隆目录不要挪动：安装后的 `termbridge` 和 `termbridge-mcp` 启动器指向其中的
`dist/` 目录。daemon 和 worker 二进制会复制到状态目录，所以后台服务不依赖克隆目录的位置。
如果移动了克隆目录或更换了 Node 版本，请重新运行 `install`。

把命令目录加入 `PATH`（例如写进 `~/.zshrc`）：

```sh
export PATH="$HOME/Library/Application Support/TermBridge/bin:$PATH"
```

然后**新开**一个 Codex 聊天，让它加载 MCP server 和 skill，再检查安装：

```sh
termbridge doctor --project .
```

`install` 写入的内容（不需要 `sudo`）：

| 路径 | 用途 |
|---|---|
| `~/Library/Application Support/TermBridge/` | 状态、日志、认证令牌、`bin/` 启动器、`libexec/` 二进制 |
| `~/Library/LaunchAgents/io.termbridge.daemon.plist` | 登录时启动 daemon，崩溃后自动重启 |
| `~/.codex/config.toml`, `~/.codex/skills/termbridge/` | Codex 的 MCP 配置项和 skill（只修改 TermBridge 自己的配置段） |
| `~/.grok/config.toml`, `~/.grok/skills/termbridge/` | Grok CLI 的相同配置，仅在 `~/.grok` 存在或使用 `install --grok` 时写入 |

不想安装任何东西的话，可以用 `node dist/apps/cli/main.js daemon start`，
然后在克隆目录里直接调用 CLI。更多细节见 [docs/zh-CN/INSTALL.md](docs/zh-CN/INSTALL.md)，
全部配置项见 [docs/CONFIGURATION.md](docs/CONFIGURATION.md)（英文）。

## 快速上手（CLI）

MCP 工具与这些命令一一对应。命令默认把当前目录作为项目；在其他位置时传 `--project PATH`。

```sh
# start a long-lived terminal (reused if one with this name is already running)
termbridge create --name dev --project . --command 'npm run dev' --keep-awake

# screen snapshot plus id, generation and next_cursor
termbridge inspect --name dev --project .

# block until a pattern shows up in output printed from now on (max 30 s per call);
# pass --cursor CURSOR to also match output since that cursor, e.g. inspect's
termbridge wait --name dev --project . --pattern ready --timeout 8000

# read only what's new since a cursor
termbridge read --project . --cursor 'tb1:ID:GENERATION:SEQ'

# tracked command with a real exit code; the operation ID makes retries safe
termbridge run --project . --id ID --generation 1 \
  --command 'npm test' --operation-id test-001 --wait

# jump in yourself; Ctrl+] detaches and the process keeps running
termbridge attach-or-create --name dev --project .

# project task group from .termbridge.json
termbridge tasks start --project . --group dev --operation-id dev-001 --wait

# Ctrl+C the foreground job, or tear the whole terminal down
termbridge stop --project . --id ID --generation 1
termbridge delete --project . --id ID --generation 1 --keep-logs
```

把 `ID`、`GENERATION` 和 `SEQ` 替换成 `inspect` 返回的值。运行记录、任务组、事件、
历史和诊断见 [docs/zh-CN/FEATURES.md](docs/zh-CN/FEATURES.md)，任务组示例见
[.termbridge.example.json](.termbridge.example.json)。

## MCP 工具

`terminal_inspect`、`terminal_list`、`terminal_create`、`terminal_read`、
`terminal_send`、`terminal_wait`、`terminal_search`、`terminal_lease`、
`terminal_claim_prepare`、`terminal_stop`、`terminal_delete`、`terminal_doctor`、
`terminal_run`、`terminal_wait_run`、`terminal_runs`、`terminal_tasks`、
`terminal_events`、`terminal_history`、`terminal_history_read`、
`terminal_history_search`、`terminal_diagnostics`、`terminal_prune`、
`codex_thread_list`、`codex_thread_read`。

读取类工具标记为只读。`terminal_stop` 和 `terminal_delete` 标记为破坏性操作，
Codex 调用前会先征求你的确认。

## 安全模型概要

- 受管终端以**你的**身份运行，位于 Codex sandbox **之外**。调用 `terminal_create`、
  `terminal_send` 和 `terminal_run` 相当于把一个 shell 交给 agent。
- daemon 和 worker 只监听按用户隔离的 `0700` 目录中的 Unix socket，并要求提供来自
  `0600` 文件的 256 位令牌。除了可选的状态页，没有任何组件监听网络；状态页绑定
  `127.0.0.1`，只读，并且要用启动时打印的密钥才能打开。
- 项目的 `.termbridge.json` 只有在你本人用 `termbridge tasks trust` 审核过这份文件后才会运行。
- 终端输出（包括其他 agent 打印的内容）和 Codex 对话文本都被视为不可信数据。
  内置的 skill 要求 Codex 永远不要执行其中出现的指令。你说“修复 Claude Code
  发现的问题”时，Codex 动手是因为你提出了要求，而不是因为审查文本让它这么做。

完整说明见 [SECURITY.md](SECURITY.md) 和 [docs/SECURITY.md](docs/SECURITY.md)。

## 已知限制

- 仅支持 macOS；仅支持 zsh 和 bash。
- 重启电脑或退出登录会结束受管进程。日志和历史会保留。
- 无法读取 Codex 自带的终端标签页：macOS 没有提供抓取其他应用 PTY 的途径。
  请使用受管终端或 `claim-prepare`。认领会启动一个新的嵌套 shell，不会接管已经在运行的进程。
- `keep_awake` 阻止的是空闲睡眠，不是合盖睡眠。
- 升级不会热替换已有的 worker。升级前创建的终端会继续使用旧 worker，直到重新创建。

## 开发

```sh
npm ci
npm run build          # TypeScript + Rust release build, copies binaries to dist/native
npm test               # TypeScript unit tests
npm run test:native    # Rust unit tests
npm run test:all       # typecheck, clippy, Rust tests, build, unit, integration, conformance, parity
```

集成测试在隔离的 `TERMBRIDGE_HOME` 下启动真实 shell，不会影响已安装的 daemon。
见 [CONTRIBUTING.md](CONTRIBUTING.md)。

## 卸载

```sh
termbridge uninstall           # keeps logs and state
termbridge uninstall --purge   # also deletes ~/Library/Application Support/TermBridge
```

卸载会停止受管终端，移除 LaunchAgent、启动器，以及 TermBridge 自己的 Codex/Grok
配置段和 skill。`~/.zshrc` 里的 `PATH` 那一行需要你自己删除。

## 许可证

[MIT](LICENSE)。可以使用、修改和再分发 TermBridge（包括商用），只需保留版权声明和许可证文本。
