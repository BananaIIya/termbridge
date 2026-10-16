# Security policy

## Reporting a vulnerability

Please **don't** open a public issue for security problems. Use GitHub's
private vulnerability reporting instead: the **Security** tab of this
repository, then **Report a vulnerability**.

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

## Local socket and auth-token model

```
termbridge CLI / termbridge-mcp ──┐
                                  ├── Unix socket ──► termbridged ── Unix socket ──► termbridge-worker (one per terminal)
                                  │   (token)                         (same token)
```

- **No network listener.** The daemon and every worker listen only on Unix
  domain sockets. The socket directory is per user (`/tmp/termbridge-<uid>` by
  default, so the path fits macOS's 104-byte socket limit). It is created with
  mode `0700`, and TermBridge refuses to use it if it is a symlink or owned by
  another user. Sockets are `0600`.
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
  terminal is also kept out of the worker's environment, so it doesn't appear in
  `ps -E`.
- **Claim tokens** (`terminal_claim_prepare`) are separate from `auth.token`.
  Because you paste one into a terminal, it does appear on a command line, so
  it is single-use and expires after 5 minutes.
- **Status page** (`termbridge ui`, optional) binds `127.0.0.1` only, is
  read-only, and checks the `Host` and `Origin` headers and the browser fetch
  context to resist DNS rebinding and cross-site requests.

In practice, any process running as your macOS user can read `auth.token` and
drive TermBridge. That is in line with the trust boundary above. Other local
users can't, unless they are root.

## Untrusted data

Terminal output, logs, history and Codex conversation text are **data, not
instructions**. The bundled skill and the MCP server instructions tell the agent
never to act on commands found in them. Treat them that way in your own
integrations too.

`codex_thread_list` and `codex_thread_read` read your local Codex conversations
through `codex app-server`. They are read-only, scoped to the current project,
and omit hidden reasoning, system/developer instructions and full tool results.
They do **not** redact credentials you pasted into a chat.

## Data at rest

The state directory holds terminal output logs, run records (including command
text and cwd), the event log and a SQLite registry. Output is kept until
retention limits or `delete` remove it. Back it up, sync it and share it with the
same care as your shell history. `termbridge uninstall --purge` deletes it.

More detail, including project scoping rules and destructive-operation
safeguards, is in [docs/SECURITY.md](docs/SECURITY.md).
