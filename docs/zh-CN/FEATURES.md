[English](../FEATURES.md)

# 命令、任务组、事件与历史记录

面向 macOS（zsh / bash）。普通 `send` / attach 用于交互输入，只有通过 `run` 提交的命令才生成运行记录。

## 命令结果与重试

先用 `inspect` 取得终端的 `id` 和当前 `generation`，在空闲 shell 中执行：

```sh
termbridge run --project . --id ID --generation 1 \
  --command 'npm run build' --operation-id build-20260909-01 --wait
termbridge wait-run --project . --run-id RUN_ID --timeout 30000
termbridge run-status --project . --run-id RUN_ID
termbridge runs --project . --id ID
```

记录包含 `run_id`、`operation_id`、终端 / generation、命令、状态、开始 / 结束时间、开始 / 结束时的实际 cwd，以及退出码。工作目录通过 shell 集成读取；`cd` 会影响后续命令。命令完成后 shell 可以继续存活。正常命令的 `COMPLETED` 要等到 PTY 中的结束标记落盘，`end_seq` 指向包含该标记的日志记录，因此覆盖此前的前台输出。`start_seq` / `end_seq` 仍可能包含提示符或同时写入的后台输出，不保证精确切出命令独占的文本。

受管 shell 会在屏幕上用暗色显示 `$ 命令` 这一行，方便 attach 的人看到跑的是什么。这一行夹在两个 OSC 标记之间，plain 输出、`search`、`wait` 和任务的 `log` 就绪检查都会跳过它，所以只会匹配命令自己打印的内容。<!-- TODO(lead): terminal_wait 语义正在调整；确认其匹配是否仍跳过回显行。 -->`wait_run` 返回的 `output` 取自回显之后的开始标记和结束标记之间，是这次命令自己的输出（保留末尾 8 KiB）；`output_cursor` 指向 `start_seq`，可以从头分页读取。

`send` 回执区分已写入 PTY 和等待写入的队列；两者均不代表命令执行完成。请求已经发出却丢失回执时，返回 `INPUT_UNCONFIRMED`，应先检查输出或用原 `operation_id` 查询。累计待写输入上限为 1 MiB，超限请求在写入前返回 `RESOURCE_EXHAUSTED`；`diagnostics` 中的 `pending_input_bytes` 和 `input_error` 可查看后续交付情况。

状态：`QUEUED`、`RUNNING`、`COMPLETED`、`INTERRUPTED`、`REJECTED`、`UNCERTAIN`。`COMPLETED` 还需检查 `exit_code === 0`；强制停止或 Worker 丢失可返回 `INTERRUPTED` 和未知退出码。`UNCERTAIN` 表示发送确认不明确，继续查询原记录，不能据此判断命令没有执行。等待超时只结束等待，命令继续运行。

- `operation_id` 在同一项目内唯一。重复相同参数只返回已有记录；换命令、终端或 generation 返回 `OPERATION_CONFLICT`。`REJECTED` 的操作也保留此身份，主动重试需使用新的 ID；`RUN_BUSY` 拒绝不保留记录。
- CLI 可自动生成 ID，但自动化调用应自己提供并保存 ID。MCP `terminal_run` 必须显式提供。断线后复用原 ID 查询，避免重复输入；这不等于能回滚命令已经产生的外部副作用。
- 每个终端同时只接受一个 tracked run。已有命令运行时返回 `RUN_BUSY`；无法确认空闲提示符（例如交互程序、未提交输入、自定义 shell 集成被覆盖）返回 `RUN_NOT_READY`。
- 返回前先持久保存操作，再交付 Worker。daemon 重启后从 Worker 的结果文件恢复，不自动重放。
- `run --wait` / `wait-run` 的 CLI 退出状态：命令成功为 **0**，失败 / 中断 / 请求失败为 **1**，等待超时为 **2**。命令原始退出码在 JSON 的 `run.exit_code` 中。单次等待最长 30 秒；长任务重复等待同一个 ID。
- 子进程后台化后，跟踪的是 shell 命令自身的结束，不能据此判断后台服务结束。

命令文本和 cwd 存在本机运行记录中，直到删除终端且不保留日志；它们不会进入脱敏诊断包。删除这些记录也结束其操作 ID 的去重保留期。操作记录不会随日志轮转自动清理。列表和诊断页的命令预览最多 4,096 个字符，截断时带 `command_truncated: true`；用 `run-status` 查询完整记录。

## 项目任务组

项目根目录放置 `.termbridge.json`。仓库提供不会自动执行的 `.termbridge.example.json`，按项目实际命令调整后复制使用。

```json
{
  "version": 1,
  "tasks": {
    "build": { "command": "npm run build", "timeout_ms": 300000 },
    "api": {
      "type": "service",
      "command": "npm run dev",
      "depends_on": ["build"],
      "cwd": ".",
      "env": { "PORT": "3000", "API_TOKEN": { "from_env": "DEV_API_TOKEN" } },
      "ready": { "type": "http", "url": "http://127.0.0.1:3000/health", "timeout_ms": 30000 }
    }
  },
  "groups": { "dev": ["api"] }
}
```

```sh
termbridge tasks plan --project . --group dev
termbridge tasks trust --project .   # 亲自审核整份文件；文件改动后需重新审核
termbridge tasks start --project . --group dev --operation-id dev-001 --wait
termbridge tasks status --project . --group-id GROUP_ID
termbridge tasks stop --project . --group-id GROUP_ID
```

`.termbridge.json` 里的命令以你的身份在 Codex 沙箱外运行，Codex 的审批框只显示任务组名。<!-- TODO(lead): terminal_tasks 的 Codex 审批模式正在改为 "prompt"；确认此句与安装配置一致。 -->所以未审核或审核后被改过的文件，`tasks start` 一律返回 `AUTH_SCOPE_DENIED` 并给出 `trust_command`；审核只能在交互式终端里由你本人完成，MCP 无法代为记录。从自己的终端运行 `tasks start` 时，会直接弹出审核。

`plan` 只检查并返回执行顺序。启动前验证依赖、循环、目录和全部环境引用；依赖按拓扑顺序依次启动，共有依赖只执行一次。最多 30 个任务，配置文件最多 1 MiB，单条命令最多 64 KiB。任务名最多 24 个字符。`cwd` 必须是项目内部目录，符号链接逃逸也会拒绝。任务配置不能设置保留的 `TERMBRIDGE_*` 变量。

`env` 支持字面量和 `{ "from_env": "NAME" }`。引用来自 **daemon 启动时的环境**，不是后来启动 CLI 的环境；缺失时整个组在创建进程前失败。`install` 写入的 LaunchAgent 只向 daemon 传递少数固定变量（见 [CONFIGURATION.md](../CONFIGURATION.md)），登录时启动的 daemon 看不到 shell 配置文件里设置的变量。环境值不会写入任务组数据库记录或诊断包；命令本身仍然可能打印它们。`plan` 隐去环境字面量。

任务默认 `type: "command"`，退出码为 0 后执行依赖它的任务；`timeout_ms` 默认 5 分钟，最大 1 小时。`type: "service"` 支持一种就绪检查：

| ready.type | 条件 | 例子 |
|---|---|---|
| `log` | 该 generation 的日志包含字面字符串 | `{"type":"log","pattern":"Listening","timeout_ms":30000}` |
| `port` | IPv4 回环端口可建立 TCP 连接 | `{"type":"port","port":3000}` |
| `http` | 回环 HTTP URL 返回完整的 2xx 状态行，不跟随重定向；每次探测总时限为 1 秒 | `{"type":"http","url":"http://127.0.0.1:3000/health"}` |

服务检查默认 30 秒，最大 5 分钟。没有 `ready` 时只确认命令已进入 `RUNNING`；生产性检查建议指定条件。端口 / HTTP 检查不能证明响应者就是当前进程，应使用独占开发端口。日志匹配包括终端保留输出，不是应用健康的长期保证。

HTTPS readiness 当前不受支持，计划校验会明确拒绝；可改用 HTTP、port 或 log 检查。任务组初始记录保存并回读成功后才会调度。后续关键状态保存失败会停止推进，状态查询保留控制标识并显示 `NEEDS_ATTENTION`；存储恢复后保存该状态，不自动重放任务。

任务组全是短命令时结束为 `COMPLETED`；服务就绪为 `READY`，随后服务退出会将组标记 `FAILED`。超时 / 启动失败保留已创建的终端用于诊断，未启动的依赖不执行。`tasks stop` 逆序强制停止该组创建的原 generation；不会停止普通终端，发现 generation 被替换则返回 `NEEDS_ATTENTION`。命令超时不会偷偷终止进程，需要显式停止该组。

启动使用独立的组 operation ID 去重；配置内容改变后复用旧 ID 会冲突。daemon 在启动编排中重启时，组显示 `NEEDS_ATTENTION`，已启动 Worker 继续存活，待执行命令不重放。查看记录、停止原组后，使用新 ID 开始新组。

## 可续读事件与本机通知

```sh
termbridge events --project .
termbridge events --project . --watch --cursor-file ./events.cursor.json
termbridge events --project . --watch --cursor-file ./events.cursor.json --notify
```

事件包括 `run.running/completed/interrupted/rejected/uncertain`、`terminal.*` 状态变化、节流后的 `output.ready`、`storage.degraded/healthy` 和 `tasks.*` 状态变化。只包含事件元数据，读取输出仍用日志 API。

每个项目保留最近 **5,000** 条事件。`next_cursor` 可跨 daemon 重启续读，游标必须属于同一项目；过旧时返回 `gap: true` 并继续提供尚保留的记录。消费者按 `event_id` 去重。查询一页最多 500 条，通过 `has_more` 判断是否继续读取。`--watch` 输出 JSONL；初次默认从当前时刻开始，`--from-start` 读取已保留事件。游标文件在输出后更新，异常退出可能让最后一批再次出现。

`--notify` 是显式启用的本机系统通知，用于命令完成 / 中断、终端丢失、存储降级、任务就绪 / 失败；通知标题不含命令和输出。系统设置可能禁用通知；事件记录不依赖通知投递成功。UI 自行保存项目的事件游标。

## 诊断页面与导出

```sh
termbridge ui --project . --port 17890
termbridge diagnostics --live --project .
termbridge diagnostics --bundle --project .
termbridge diagnostics --output ./termbridge-diagnostics.json --project .
```

`termbridge ui` 会打印 `http://127.0.0.1:17890/?k=KEY` 形式的链接，打开该链接；不带密钥的请求会被拒绝，链接不要分享。页面每 5 秒刷新，显示 daemon / Worker 的加载时构建指纹、版本兼容性、存储状态、待落盘 / 丢弃字节数、重连次数、最近重连错误、命令结果、任务组、事件及历史 generation。

构建指纹比较进程启动时加载的代码。新旧进程混用会显示 `Mixed builds detected`，运行中的 Worker 未报告构建时显示 `Some builds unavailable`。查看历史日志不会重启旧进程。页面仅提供本地只读接口。

`--output` 和页面的 Export diagnostics 总是使用字段白名单脱敏：不含命令、终端输出、环境值、个人路径、终端名称、认证信息或原始错误文本。直接查看 `--live` 可显示敏感运行信息。本机诊断日志另有入口 `termbridge diagnostics log [--summary] [--kind KIND] [--limit N]`，直接读取磁盘文件，不要求 daemon 在线。写入已有导出文件需显式 `--force`。

## 历史 generation 与导出

```sh
termbridge history list --project . --id ID
termbridge history read --project . --id ID --generation 1
termbridge history search --project . --id ID --generation 1 --query ERROR
termbridge history export --project . --id ID --generation 1 --output run.txt
termbridge history export --project . --id ID --generation 1 --format html --output run.html
```

历史读取使用独立的 `tbh1:` 游标，可读取旧 generation；普通实时 `tb1:` 游标仍拒绝跨 generation 使用。读取结果包含 `gap`、`truncated`、`next_cursor` 和 `done`。日志保留策略已经清除的内容无法恢复。`delete --keep-logs` 后仍可用原终端 ID 读取历史。

不保留日志的删除会清除所有 generation 的初始命令和运行记录，并清理日志、屏幕与命令文件。清理不会沿状态树内的符号链接操作外部内容；遇到不安全的父目录或无法打开的目录，会保留这些文件并返回 `logs_retained: true`，调用方应检查该字段。

历史读取、离线搜索和日志就绪检查共用有并发上限的后台磁盘队列；排队、索引重建和扫描计入 5 秒请求预算。超时会明确失败，daemon 仍能响应其他请求。

实时和历史分页会把未结束控制序列的解析状态带入下一页，plain 输出不会回显 OSC 标题或链接载荷。调用方应原样保存并传回 `next_cursor`，不要自行删减其字段。

CLI 遍历该 generation 的保留日志，纯文本去掉 ANSI 样式，HTML 转义终端内容。导出默认上限 50 MiB，超过时清理临时文件并失败，可显式增加 `--max-bytes`。有日志缺口时插入可见标记。默认不覆盖已有文件。页面的 Save displayed text 仅保存当前显示页 / 搜索结果，整份导出使用 CLI。

## MCP 与升级

本页功能对应的 MCP 工具：`terminal_run`、`terminal_wait_run`、`terminal_runs`、`terminal_events`、`terminal_diagnostics`、`terminal_history`、`terminal_history_read`、`terminal_history_search`、`terminal_tasks`。后者通过 `action: plan/start/status/stop` 管理任务组。

构建：`npm run typecheck && npm run build`。代码更新后需让 daemon 和 MCP 进程重新加载版本；旧 Worker 不会热替换，已有会话仍保留原版本功能。需要新构建的功能时创建新终端。诊断页可核对各进程是否已加载新构建。<!-- TODO(lead): 原文写 `install` 不会自动重启用户 daemon 或终止现有任务；但 macOS 上 `install` 会 launchctl bootout + bootstrap 重新加载 LaunchAgent（apps/cli/launch-agent.ts），可能重启由 launchd 启动的 daemon。请确认升级说明。 -->

系统通知需在本机验证。Shell hook 处理参考 [zsh hook 文档](https://zsh.sourceforge.io/Doc/Release/Functions.html)。
