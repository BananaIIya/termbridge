# Contributing to TermBridge

Thanks for taking a look. TermBridge is a small, single-maintainer project, so
please open an issue before starting a large change. That way we can agree on
the approach before you spend time on it.

Issues and pull requests in English or Chinese are both fine. The docs under
`docs/` are in English; shorter Chinese summaries of the user guides and the
worker protocol are in `docs/zh-CN/` (README.zh-CN.md is a full translation).
If you change a doc that has a summary, update the English one and either update
the summary or say in the PR that it needs one.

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
| `scripts/` | release tooling (`check-version`, `bump-version`, `third-party-licenses`, the release installer) and benchmarks |
| `docs/` | user guides, [configuration](docs/CONFIGURATION.md), [releasing](docs/RELEASING.md), the worker protocol |

The architecture is described in the README's "How it works" section and in
[native/daemon/README.md](native/daemon/README.md) and
[native/worker/README.md](native/worker/README.md). The daemon-worker protocol
is in [docs/WORKER_PROTOCOL.md](docs/WORKER_PROTOCOL.md).

## Setup

You need macOS, Node.js 22.13+ (24 LTS recommended) and Rust. CI uses the
version in [native/rust-toolchain.toml](native/rust-toolchain.toml); rustup
picks it up automatically for cargo commands run inside `native/`, and
`rustup default <that version>` makes the npm scripts use it too.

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

`npm test` needs the release daemon, so run `npm run build:native` (or
`npm run build`) first.

Before opening a pull request, run at least `npm run typecheck`,
`npm run lint:native`, `npm test` and `npm run test:native`. Run
`npm run test:all` too if you touched the daemon, the worker or the protocol.
CI ([.github/workflows/ci.yml](.github/workflows/ci.yml)) runs the same checks
plus the integration tests on every pull request.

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
