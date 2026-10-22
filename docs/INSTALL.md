[中文](zh-CN/INSTALL.md)

# Installing on macOS

TermBridge runs on macOS only. There are two ways to install it:

- [A prebuilt release](#prebuilt-release): needs Node.js and `curl`, no Rust.
- [From source](#from-source): needs Node.js and a Rust toolchain.

Both end by running the same `install` command, described in
[What install writes](#what-install-writes).

Run the install from a logged-in macOS desktop session. It registers a
LaunchAgent in your `gui/<uid>` launchd domain, which an SSH session does not
have; see [Without a GUI session](#without-a-gui-session).

## Prebuilt release

```sh
curl -fsSL https://raw.githubusercontent.com/BananaIIya/termbridge/v0.1.0/scripts/install-release.sh | sh
```

Fetch the script from a release tag rather than `main`, so the script you run
is the one reviewed for that release.

The script needs Node.js 22.13 or later and `curl`. It does not need Rust or
`sudo`. It:

1. Checks that it runs on macOS on `arm64` or `x86_64` (Apple silicon is
   detected even from a shell running under Rosetta), and that `curl` and
   Node.js 22.13+ are available. The whole script is one function called on
   its last line, so a download cut off halfway runs nothing.
2. Picks the release. By default that is the latest published release, even
   when the script itself came from an older tag; set `TERMBRIDGE_VERSION` to
   pin one.
3. Downloads `termbridge-VERSION-darwin-ARCH.tar.gz` and `SHA256SUMS` from the
   GitHub release and checks the tarball's SHA-256. If the GitHub CLI (`gh`) is
   installed and signed in, it also runs `gh attestation verify` to check that
   the release workflow built the tarball; otherwise it prints a note and
   continues.
4. Unpacks the tarball to `TERMBRIDGE_APP_DIR/VERSION`, by default
   `~/Library/Application Support/TermBridge/app/VERSION`. The tarball holds the
   compiled JavaScript, the prebuilt `termbridged` and `termbridge-worker`, and
   the production `node_modules`.
5. Runs `node TERMBRIDGE_APP_DIR/VERSION/dist/apps/cli/main.js install` (see
   [What install writes](#what-install-writes)).
6. Keeps the newest two unpacked versions and deletes older ones. The previous
   version stays because open Codex chats may still run its MCP server. Only
   version-named directories that contain TermBridge's `package.json` are ever
   deleted.
7. Prints the `PATH` line to add (see [PATH](#path)).

`curl` does not set the quarantine attribute, so Gatekeeper does not block the
downloaded binaries. A tarball downloaded with a browser would be quarantined.

The script reads these environment variables:

| Variable | Default | Meaning |
|---|---|---|
| `TERMBRIDGE_VERSION` | `latest` | Release to install, for example `0.1.0`. |
| `TERMBRIDGE_REPO` | `BananaIIya/termbridge` | GitHub repository to download from. |
| `TERMBRIDGE_APP_DIR` | `~/Library/Application Support/TermBridge/app` | Where releases are unpacked. Must be an absolute path, must not be `/`, `$HOME` or a parent of `$HOME`, and must be empty or a directory this script created earlier (it leaves a `.termbridge-app` marker). |

Set them on the `sh` side of the pipe:

```sh
curl -fsSL https://raw.githubusercontent.com/BananaIIya/termbridge/v0.1.0/scripts/install-release.sh | TERMBRIDGE_VERSION=0.1.0 sh
```

The installed launchers point into the unpacked version directory, so leave it
in place. The default app directory is inside the state directory, so
`termbridge uninstall --purge` removes it with the state and plain `uninstall`
keeps it.

## From source

1. Install Node.js 22.13 or later (24 LTS recommended) and a stable Rust
   toolchain (`rustc`, `cargo`). Check that `node --version`,
   `npm --version` and `cargo --version` work. zsh ships with macOS.
2. Clone the repository somewhere it can stay, then build and install:

```sh
npm ci
npm run build
node dist/apps/cli/main.js install
```

`npm run build` compiles the TypeScript (CLI and MCP server), builds the Rust
daemon `termbridged` and worker `termbridge-worker` with `cargo build
--release`, and copies both binaries into `dist/native/`. The daemon and worker
exist only in Rust: without a Rust toolchain the build fails, and `install`
stops with `no termbridged binary under ...` instead of falling back to
anything else. `termbridge doctor` reports `daemon_impl` and `worker_impl` as
`rust`.

`TERMBRIDGE_DAEMON_BIN=/path/to/termbridged` makes `install` (and the CLI) use
that binary instead of the one in `dist/native/`.

## PATH

Add this line to `~/.zshrc`, then open a new terminal:

```sh
export PATH="$HOME/Library/Application Support/TermBridge/bin:$PATH"
```

With a non-default `TERMBRIDGE_HOME`, the launchers are in
`$TERMBRIDGE_HOME/bin` instead; `install` prints the directory it used.

Then start a new Codex chat so it loads the MCP server and skill, and check the
setup:

```sh
termbridge doctor --project .
```

## What install writes

`install` needs no administrator rights. It records every file it writes, with
a copy of what was there before, in `install-manifest.json` in the state
directory; `uninstall` uses that record to put things back. If any step fails,
`install` rolls back the files it already changed.

| Path | What it is |
|---|---|
| `~/Library/Application Support/TermBridge/` | The state directory (see below), including `config.json`. Existing settings in `config.json` are kept. |
| `<state>/bin/termbridge`, `termbridge-mcp`, `termbridged` | Shell launchers. Each sets `TERMBRIDGE_HOME`. `termbridge` and `termbridge-mcp` run `dist/apps/` from the checkout or unpacked release; `termbridged` runs the copy in `libexec/`. |
| `<state>/libexec/termbridged`, `termbridge-worker` | Copies of the daemon and worker binaries, so the background service does not depend on where the checkout lives. They sit in one directory because the daemon looks for the worker next to itself. |
| `~/Library/LaunchAgents/io.termbridge.daemon.plist` | The LaunchAgent, registered with `launchctl enable` and `launchctl bootstrap gui/<uid>`. |
| `~/.codex/config.toml` | A `[mcp_servers.termbridge]` section that runs `<state>/bin/termbridge-mcp`, with TermBridge's tool approval settings. Other sections are left alone; the previous file is saved as `config.toml.bak`. |
| `~/.codex/skills/termbridge/SKILL.md` | The TermBridge skill for Codex. |
| `.codex-plugin/plugin.json`, `.mcp.json`, `.agents/plugins/marketplace.json` | Codex plugin files inside the checkout or unpacked release. |

The Codex section sets `default_tools_approval_mode = "writes"`, so Codex asks before tools that change something and not before read-only ones. `terminal_stop`, `terminal_delete`, `terminal_tasks` and `terminal_prune` are set to `"prompt"`, so Codex asks before every call to them. Running `install` again rewrites the whole section, so an older install's settings are brought up to date.

If `~/.codex/config.toml` (or Grok's) has a TOML syntax error, `install` stops
with `Cannot update <file>: <error>` and changes nothing; fix the line it names
and run `install` again.

Grok's CLI is registered the same way, but only when `~/.grok` already
exists or you pass `termbridge install --grok`: a `[mcp_servers.termbridge]`
section in `~/.grok/config.toml` (plus `[mcp] max_output_bytes = 200000` when
that file sets no limit yet) and a skill in `~/.grok/skills/termbridge/SKILL.md`.
`uninstall` removes what install added.

`install` also starts the daemon, and prints a snippet you can add to a
project's `AGENTS.md` if you want project-local routing.

### The LaunchAgent

The LaunchAgent runs `<state>/bin/termbridged` at login with the state
directory as its working directory, not the checkout. A checkout under
`~/Desktop` or `~/Documents` is protected by macOS privacy controls (TCC), and
a launchd job whose working directory is there can hang waiting for a consent
prompt nobody sees.

launchd restarts the daemon when it exits with an error. After a clean
`termbridge daemon stop` it stays stopped until something starts it again: the
next CLI command or MCP tool call starts a daemon on demand. Managed terminals
do not depend on the daemon; each runs in its own worker process, and a
restarted daemon reconnects to the workers that are still alive. Apple
describes the service model in
[Creating Launch Daemons and Agents](https://developer.apple.com/library/archive/documentation/MacOSX/Conceptual/BPSystemStartup/Chapters/CreatingLaunchdJobs.html).

The LaunchAgent records `TERMBRIDGE_SHELL`, `TERMBRIDGE_ZDOTDIR`,
`TERMBRIDGE_CODEX_BIN`, `TERMBRIDGE_CODEX_TRANSPORT`, `LANG`, `LC_CTYPE` and
`LC_ALL` as they were when you ran `install`. Run `install` again after
changing any of them; changing them in your current shell does not change the
registered service.

The default shell is `/bin/zsh`. To use bash, set it before installing:

```sh
export TERMBRIDGE_SHELL=/bin/bash
node dist/apps/cli/main.js install
```

`install` runs `launchctl enable` before `launchctl bootstrap`, so a label you
once turned off with `launchctl disable` is turned back on. If launchd still
refuses to load the LaunchAgent, `install` does not roll back: it keeps the
plist, starts the daemon without launchd, and its output has a `warning` with
the command that loads the LaunchAgent once you have fixed the cause:

```sh
launchctl enable gui/$(id -u)/io.termbridge.daemon && launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/io.termbridge.daemon.plist
```

Until then the daemon does not start at login; the next CLI command or MCP tool
call starts it on demand.

If `install` stops with "Loaded TermBridge job has no plist to restore", the
LaunchAgent is loaded but its plist was deleted. Run the `launchctl bootout`
command the message names, then run `install` again.

Setting `daemon.autostart` to `false`, or `daemon.start_mode` to anything other
than `"launch_agent"`, in `config.json` makes `install` skip (and remove) the
LaunchAgent. See [CONFIGURATION.md](CONFIGURATION.md#configjson).

### Launchers and Node.js

The `termbridge` and `termbridge-mcp` launchers point at `dist/apps/` in the
checkout (or unpacked release). If you move the checkout, run `install` again
from the new location (`node <new location>/dist/apps/cli/main.js install`);
until then the launchers stop with a one-line message saying so.
The launchers look for Node.js each time they run: `$TERMBRIDGE_NODE` if it is
set and executable, then Homebrew's `node`, then `node` on `PATH`.

## The state directory

The default state directory is `~/Library/Application Support/TermBridge`. It
holds `config.json`, `auth.token`, the logs, the `state/` tree (registry,
terminal output, screen checkpoints, command-run records), and the installed
`bin/` and `libexec/`. See [CONFIGURATION.md](CONFIGURATION.md#the-state-directory).

The daemon socket is not in the state directory: it lives in
`/tmp/termbridge-<uid>/` (or `$XDG_RUNTIME_DIR/termbridge-<uid>/`), so its path
stays under macOS's 104-byte limit for Unix socket addresses.

### Time Machine and Spotlight

`install` excludes `state/workers/` (metadata about running workers) from Time
Machine and puts a `.metadata_never_index` marker in `state/logs/` so Spotlight
does not index terminal output. The registry database, output logs, screen
checkpoints and command-run records are still backed up: they stay on disk
across a reboot and are what you need to recover after a disaster. Neither step
needs administrator rights, and the Time Machine step is skipped when Time
Machine has no backup destination (`tmutil destinationinfo` reports none); the
`timeMachineExcluded` field in the output then says `false`. If you set up Time
Machine later, run `install` again. `uninstall` removes both settings.

## Updating

From source:

```sh
git pull
npm ci
npm run build
node dist/apps/cli/main.js install
```

For a prebuilt release, run the install one-liner again (from the new release's
tag, or with `TERMBRIDGE_VERSION` set).

`install` copies the new binaries in beside the running ones without
overwriting them in place, and reloads the LaunchAgent, which restarts the
daemon on the new binary. If you don't use the LaunchAgent, run
`termbridge daemon stop` and then `termbridge daemon start`. Start a new Codex
chat to get the new MCP server.

Updating does not replace workers that are already running. Each managed
terminal keeps running the worker code it started with until you stop it and
create it again, for example:

```sh
termbridge stop --name dev --force
termbridge create --name dev --command 'npm run dev'
```

Do this when it suits you; a restarted daemon manages older workers as they
are.

## Running without install

You can run everything from the checkout without writing any user
configuration:

```sh
node dist/apps/cli/main.js daemon start
node dist/apps/cli/main.js create --name dev
node dist/apps/cli/main.js inspect --name dev
```

`daemon start --foreground` keeps the daemon attached to your terminal.

### An isolated instance

`TERMBRIDGE_HOME=/tmp/my-termbridge` gives a separate instance with its own
state, socket and daemon, for development or tests. Set the same value for
every CLI call (or `export` it in the shell), or the commands will not find
that daemon.

Running `install` with a non-default `TERMBRIDGE_HOME` leaves the Codex and
Grok configuration, the skills and the plugin files alone, and registers a
LaunchAgent with its own label (`io.termbridge.daemon.home-<hash>`) whose plist
lives inside that state directory, not in `~/Library/LaunchAgents`.

### Without a GUI session

Over SSH, or anywhere without a `gui/<uid>` launchd domain, registering the
LaunchAgent fails. Either run TermBridge from the checkout as above, or set
`daemon.start_mode` to `"detached"` in `config.json` before running `install`,
so it skips the LaunchAgent and the CLI starts the daemon on demand.

## Limits

macOS cannot capture the screen of an existing terminal tab (such as the one a
Codex chat runs in). Use a managed terminal (`termbridge create`) or adopt a
terminal you already have open with `claim-prepare`.

## Performance settings

These keys in the state directory's `config.json` set per-terminal budgets.
Changes apply to terminals created after the change; running workers keep the
settings they started with.

```json
{
  "retention": { "max_memory_mb_per_terminal": 4 },
  "terminal": { "scrollback_lines": 1000, "checkpoint_interval_ms": 2000 }
}
```

This is a fragment: merge it into your existing `config.json`.

- `retention.max_memory_mb_per_terminal` (default 4 MiB): the in-memory cache
  of a terminal's output log. Older output is still read from disk, page by
  page.
- `terminal.scrollback_lines` (default 1000): rows of history the screen
  emulator keeps. Workers keep between 500 and 2000 rows whatever the
  setting. `inspect` returns at most 50 of those rows above the visible screen.
- `terminal.checkpoint_interval_ms` (default 2000): the shortest interval
  between screen checkpoint writes. A worker still writes a final checkpoint
  when it exits.

While output is arriving fast, `inspect` returns the most recent complete
screen snapshot. `screen_seq` is the log position that snapshot reflects, and
`screen_stale` says whether it is behind the output already written to disk.
`next_cursor` continues from the end of the log as of `inspect`; `attach` uses
the screen position to replay the difference, so no output is skipped.

All keys, ranges and defaults are in [CONFIGURATION.md](CONFIGURATION.md).
