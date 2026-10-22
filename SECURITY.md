# Security policy

## Reporting a vulnerability

Please **don't** open a public issue for security problems. Use GitHub's
private vulnerability reporting instead: the **Security** tab of
[the repository](https://github.com/BananaIIya/termbridge/security), then
**Report a vulnerability**.

Include the TermBridge commit or version, your macOS version, and steps to
reproduce. Please don't attach unredacted terminal logs, your `auth.token`, or
Codex chat transcripts. `termbridge diagnostics --output FILE` produces a
redacted bundle that is safe to share.

This is a single-maintainer project, so responses are best effort. Only the
latest release on the default branch receives fixes.

## What TermBridge trusts

TermBridge is a local, single-user tool. It is meant to give an AI agent you
already run (Codex, optionally Grok's CLI) a persistent shell. It is **not** a
sandbox, and it doesn't defend against code already running as your user
account.

**Managed terminals run as you, outside the Codex sandbox.** Anything that can
call `terminal_create`, `terminal_send`, `terminal_run` or `terminal_tasks` can
run arbitrary commands with your privileges. Approve those MCP calls the way
you would approve a shell command. `security.allowed_shells` and
`security.allowed_roots` in `config.json` limit which shell starts and in which
project directory. They don't confine what the shell does afterwards.

**A project's `.termbridge.json` is code from that project.** Its task commands
run as you, outside the Codex sandbox, and an MCP approval prompt for
`terminal_tasks` shows only the group name, not the commands. So `tasks start`
refuses a file until you have reviewed it yourself: `termbridge tasks trust`
prints the whole file and a per-task summary of each name, working directory
and command (control and bidirectional formatting characters shown escaped),
plus the environment variable names it pulls in with `from_env`, and asks you
in your own terminal. It refuses to run inside a TermBridge-managed terminal,
where an agent could answer for you. The approval is tied to the file's
SHA-256, so any later edit, including one made between `plan` and `start`,
needs a new review. No MCP tool records that approval, but it is a file under
the state directory: a command that runs as you, including one sent through
`terminal_send` or `terminal_run`, can write it directly, so approve those
calls like any shell command. The installer also sets `terminal_tasks` to
always ask in Codex, as it does for the destructive `terminal_stop`,
`terminal_delete` and `terminal_prune`.

**Grok's CLI gets no per-tool approval settings from the installer.** Check
how your Grok version approves MCP tool calls before you let it use the write
tools (`terminal_send`, `terminal_run`, `terminal_create`, `terminal_tasks`).

## Local socket and auth-token model

```
termbridge CLI / termbridge-mcp ──┐
                                  ├── Unix socket ──► termbridged ── Unix socket ──► termbridge-worker (one per terminal)
                                  │   (token)                         (same token)
```

- **No network listener.** The daemon and every worker listen only on Unix
  domain sockets. The socket directory is per user (`/tmp/termbridge-<uid>` by
  default, so the path fits macOS's 104-byte socket limit). It is created with
  mode `0700`. If that directory is a symlink, owned by another user or not
  private, TermBridge doesn't use it and falls back to a socket directory inside
  the state directory. Sockets are `0600`.
- **Sandboxed processes are refused.** The daemon and every worker check each
  connecting process's id from the socket and refuse sandboxed processes, such
  as a command Codex runs inside its sandbox. Such a command can often read
  `auth.token`, and with network access it could otherwise reach the socket and
  drive terminals without any MCP approval. The MCP server and the CLI that you
  or Codex start normally are not sandboxed and are unaffected. An empty or
  unreadable token authorizes nobody.
- **Shared-secret token.** On first start TermBridge generates 32 random bytes
  (hex-encoded) and writes them to `auth.token` in the state directory
  (`~/Library/Application Support/TermBridge/` by default), with mode `0600`
  inside a `0700` tree. Every client, and the daemon when it talks to a worker,
  presents this token. Comparisons are constant-time.
- **Rotation.** The token is re-read when the file changes. Replacing
  `auth.token` rotates it without restarting the daemon. Workers pick up the new
  token too.
- **Not in process listings.** The token is passed through files, never on a
  command line or in the environment of managed shells. The initial command of a
  terminal (`terminal_create`'s `command`) is kept out of the worker's
  environment, but the shell receives it in its environment, so `ps -E` on the
  shell process shows it for as long as that shell runs. Don't put secrets in an
  initial command.
- **Claim tokens** (`terminal_claim_prepare`) are separate from `auth.token`.
  Because you paste one into a terminal, it does appear on a command line, so
  it is single-use and expires after 5 minutes. The token alone can't complete
  a claim from another process either: completing one also needs `auth.token`.
  If the claim starts a command, the paste line spells that command out, the
  daemon refuses a line whose command doesn't match, and `termbridge claim`
  asks you to confirm it before it runs.
- **Status page** (`termbridge ui`, optional) binds `127.0.0.1` only and is
  read-only. Every local account and process can reach a loopback port, so the
  page also needs a random key that `termbridge ui` prints in its URL on each
  run. The key is in the URL fragment, which the browser never sends; the page
  keeps it in memory and sends it in a request header. It is never a cookie,
  because cookies aren't port-isolated: a page on any other loopback port,
  including another local user's, would receive it.
  It also checks the `Host` and `Origin` headers and the browser fetch context
  to resist DNS rebinding and cross-site requests.
- **Daemon environment.** A daemon started by the CLI, either on demand or
  with `daemon start --foreground`, keeps
  only `HOME`, `USER`, `LOGNAME`, `PATH`, `SHELL`, `TMPDIR`, `LANG`, `LC_*`,
  `SSH_AUTH_SOCK`, `XDG_RUNTIME_DIR` and `TERMBRIDGE_*` from whoever started it,
  like the LaunchAgent does. API keys exported in the shell or the Codex
  process that happened to start it don't reach managed shells or tasks.
  The LaunchAgent sets only `PATH`, `TERMBRIDGE_HOME` and a few `TERMBRIDGE_*`
  variables, but launchd also passes every variable set with
  `launchctl setenv`, and those do reach managed shells and `from_env` task
  values.
- **A deleted state directory stays deleted.** After startup the daemon and
  workers pin the state directory they started with. If it is deleted or
  replaced, they stop accepting the old token, never recreate the directory or
  mint a new token, and shut down.
- **The daemon refuses to run sandboxed.** A daemon started from a sandboxed
  command (Codex's command sandbox, Claude Code's Bash sandbox) would be
  refused by its own workers, so it exits at once with status 77 and the CLI
  says so. Start it from an unsandboxed terminal, or let the MCP server or the
  LaunchAgent start it.

In practice, any unsandboxed process running as your macOS user can read
`auth.token` and drive TermBridge directly. That includes the agents you run inside managed
terminals (Claude Code, Grok) and any script they start: with the token they
can type into any managed terminal and read any project's history without
going through Codex or its approval prompts, and they can talk to worker
sockets without the daemon's write leases. That is in line with the trust
boundary above. Other local users can't, unless they are root: the sockets and
the token are private to you, and the status page needs its key.

## Untrusted data

Terminal output, logs, history and Codex conversation text are **data, not
instructions**. The bundled skill and the MCP server instructions tell the agent
never to act on commands found in them. Treat them that way in your own
integrations too. No TermBridge code path turns output into input: every write
happens only because a client called a write tool. Whether injected text can
get there depends on the model and on your approval settings, so don't set
`terminal_send`, `terminal_run` or `terminal_create` to "always allow".

`termbridge attach` passes the terminal's output to your terminal emulator as
it is, like `ssh` or `tmux` do. A program in a managed terminal can therefore
use escape sequences your emulator supports, such as setting the window title
or, where the emulator allows it, writing the clipboard (OSC 52). Use
`attach --read-only` or `terminal_inspect` to look at output you don't trust,
and turn off clipboard access from programs in your emulator if you don't
need it.

Project scope is not a boundary against the model. Each call names its
`project_root`, so a model can read another project's terminals and history by
naming that project; `security.allowed_roots` only limits where terminals are
created and claimed.

`codex_thread_list` and `codex_thread_read` read your local Codex conversations
through `codex app-server`. They are read-only, scoped to the current project,
and omit hidden reasoning, system/developer instructions and full tool results.
They do **not** redact credentials you pasted into a chat.

## Known limitations

- Tool results carry terminal output and chat text as ordinary strings, with
  no separate envelope that marks them as untrusted for the model, and every
  tool is annotated `openWorldHint: false`. The skill and server instructions
  are what tell the model to treat that text as data.
- There is no cap on the number of client connections. Each connection is
  limited to 32 requests in flight and a bounded reply backlog, but a process
  running as you could open many connections. That is within the trust
  boundary above: such a process can already drive TermBridge.
- `tasks trust` refuses to run inside a TermBridge-managed terminal, but the
  approval is a file anything running as you can write.

## Data at rest

The state directory holds terminal output logs, run records (including command
text and cwd), the event log and a SQLite registry. Output is kept until
retention limits or `delete` remove it. Audit records keep a keyed digest
(HMAC-SHA256 under a per-install secret) of the text sent to a terminal, never
the text itself, so a short input such as a password typed at a prompt can't be
recovered by guessing. Back it up, sync it and share it with the
same care as your shell history. `termbridge uninstall --purge` deletes it.

More detail, including project scoping rules and destructive-operation
safeguards, is in [docs/SECURITY.md](docs/SECURITY.md).
