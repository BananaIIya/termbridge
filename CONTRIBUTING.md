# Contributing to TermBridge

Thanks for taking a look. TermBridge is a small, single-maintainer project, so
please open an issue before starting a large change. That way we can agree on
the approach before you spend time on it.

Issues and pull requests in English or Chinese are both fine. Most of the
design docs under `docs/` are currently in Chinese.

## Layout

| Path | What it is |
|---|---|
| `native/daemon` | `termbridged`, the Rust daemon: registry, leases, runs, task groups, events |
| `native/worker` | `termbridge-worker`, one per terminal: PTY, shell integration, segmented log, screen model |
| `native/common` | code shared by both: paths, boot file, token handling |
| `apps/cli` | `termbridge` CLI, installer, attach, status page (TypeScript, Node) |
| `apps/mcp-server` | `termbridge-mcp`, the stdio MCP server (TypeScript, Node) |
| `packages/` | TypeScript libraries shared by the CLI and MCP server |
| `skills/termbridge` | the skill installed into Codex and Grok |
| `tests/` | unit, integration, conformance and parity tests |
| `attic/` | Windows-only code kept for reference. It isn't compiled or tested |
| `docs/archive/` | historical review and fix reports |

Protocol details are in [docs/WORKER_PROTOCOL.md](docs/WORKER_PROTOCOL.md) and
the design in [docs/TECHNICAL_DESIGN.md](docs/TECHNICAL_DESIGN.md).

## Setup

You need macOS, Node.js 22.13+ (24 LTS recommended) and stable Rust.

```sh
npm ci
npm run build
```

**Keep your development clone separate from the copy you use day to day.** The
installed `termbridge` and `termbridge-mcp` launchers run the `dist/` of
whichever clone you ran `install` from. Rebuilding that clone changes the CLI
and MCP server you're using. Running `install` from a clone replaces the
installed daemon and worker binaries.

To try changes without touching an installed TermBridge, give every command the
same isolated state directory:

```sh
export TERMBRIDGE_HOME="$(mktemp -d)/tb"
node dist/apps/cli/main.js daemon start
node dist/apps/cli/main.js doctor --project .
```

A non-default `TERMBRIDGE_HOME` also uses its own LaunchAgent label, so it never
overwrites the real `io.termbridge.daemon`.

## Tests

```sh
npm run typecheck
npm run lint:native        # clippy with -D warnings
npm test                   # TypeScript unit tests
npm run test:native        # Rust unit tests
npm run test:integration   # real shells, serial, isolated TERMBRIDGE_HOME
npm run test:conformance   # daemon over the socket only
npm run test:all           # everything above plus build and parity
```

Integration tests start real zsh/bash sessions and clean up their workers when
they finish. If a run is interrupted, `npm run test:cleanup` kills strays.

Before opening a pull request, run at least `npm run typecheck`,
`npm run lint:native`, `npm test` and `npm run test:native`. Run
`npm run test:all` too if you touched the daemon, the worker or the protocol.

## Pull requests

- Keep each PR to one change, and explain the behavior you saw and what changed.
- Add or update a test that fails without your change.
- A protocol or MCP schema change needs the matching update in
  `docs/WORKER_PROTOCOL.md` and the conformance golden files.
- Don't commit terminal logs, diagnostics output, `auth.token`, or anything
  from your `~/Library/Application Support/TermBridge`. `review-artifacts/` is
  ignored for that reason.

## Security issues

Please report them privately. See [SECURITY.md](SECURITY.md).
