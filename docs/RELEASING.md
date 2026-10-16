# Releasing and lower-friction install (proposal)

Status: **draft.** None of this has been run. No release, tap or npm package
exists yet.

## Problem

Installing today means `git clone`, `npm ci`, `npm run build` and
`node dist/apps/cli/main.js install`. The build step needs a Rust toolchain. Most
Codex users already have Node, because the Codex CLI ships through npm, but few
have `cargo`. Building the release profile also takes a while. Requiring Rust is
the biggest drop-off point.

## What ships

The Node side has **no native addons**. The production dependencies
(`@modelcontextprotocol/server`, `@modelcontextprotocol/core`, `zod`,
`smol-toml`) are pure JS. So the only platform-specific files are the two Rust
binaries, `termbridged` and `termbridge-worker`. A release tarball per
architecture holds:

```
termbridge-X.Y.Z-darwin-ARCH/
  package.json, native/Cargo.toml, skills/, bin/, ...   (git archive of the tag)
  dist/apps, dist/packages                              (compiled TypeScript)
  dist/native/termbridged, dist/native/termbridge-worker (prebuilt, ARCH)
  node_modules/                                         (production deps only)
```

The source tree is included on purpose. The CLI finds its root by walking up to
a directory containing both `package.json` and `native/Cargo.toml`
(`packages/entrypoints`), and `install` reads `skills/` from there. Shipping
only `dist/` would need a code change.

With that tarball, the user needs only Node 22.13+:

```sh
node dist/apps/cli/main.js install
```

`install` already prefers `dist/native/termbridged` and copies both binaries to
`~/Library/Application Support/TermBridge/libexec/`, so nothing else changes.

## Install paths, in recommended order

### 1. GitHub Releases + `curl | sh` installer (ready to try)

- [`.github/workflows/release.yml`](../.github/workflows/release.yml): on a
  `vX.Y.Z` tag it runs typecheck, clippy, and the Rust and TS unit tests. It
  builds arm64 natively and x64 by cross-compiling on a `macos-15` runner,
  assembles both tarballs plus `SHA256SUMS`, smoke-tests the arm64 package, and
  creates a **draft** GitHub Release for you to review and publish.
  `workflow_dispatch` builds the tarballs as workflow artifacts without
  releasing.
- [`scripts/install-release.sh`](../scripts/install-release.sh) checks for macOS
  and Node 22.13+, picks the architecture, downloads and verifies the tarball
  against `SHA256SUMS`, unpacks it to
  `~/Library/Application Support/TermBridge/app/X.Y.Z`, runs `install`, and
  keeps the current and previous version. One line for users:

  ```sh
  curl -fsSL https://raw.githubusercontent.com/BananaIIya/codex_terminal/v0.1.0/scripts/install-release.sh | sh
  ```

  Point the one-liner at a release tag, never `main`, so a later push cannot
  change what new installs run. With a signed-in `gh`, the script also runs
  `gh attestation verify` on the tarball; `SHA256SUMS` alone only proves an
  intact download, since it ships in the same release.
  The installer unpacks under the state directory, not `~/Downloads` or
  `~/Desktop`. Those folders are TCC-protected and the launchers point into the
  unpacked folder. `curl` doesn't set `com.apple.quarantine`, so Gatekeeper
  doesn't block the unsigned binaries.
  Because the releases live in the state directory, `termbridge uninstall
  --purge` removes them along with the state. Plain `uninstall` keeps them.
  The script only prunes version-named folders that hold TermBridge's
  `package.json`, and refuses a `TERMBRIDGE_APP_DIR` that is `/`, `$HOME` or a
  parent of it, or a non-empty folder it did not create.

### 2. Homebrew tap (small extra step)

[`packaging/homebrew/termbridge.rb`](packaging/homebrew/termbridge.rb) is a
draft formula over the same tarballs, for a separate
`BananaIIya/homebrew-termbridge` repository:
`brew install BananaIIya/termbridge/termbridge`, then `termbridge install`.
Caveat: the MCP launcher that `install` writes points at the versioned Cellar
path, so users must re-run `termbridge install` after each `brew upgrade`. The
formula says so in its caveats. A tap is worth it once there are users asking
for `brew`. A homebrew-core submission needs notability (stars, forks)
first.

### 3. npm / `npx` (needs a code change first)

`npx termbridge install` is attractive for Codex users. But `npx` runs from a
cache directory (`~/.npm/_npx/<hash>`) that npm may delete at any time, and the
installed launchers would point into it. Before publishing to npm, change
`install` to copy the app (`dist/`, production `node_modules`, `skills/`, and a
root marker) into `~/Library/Application Support/TermBridge/app/<version>`, the
way it already copies the binaries to `libexec/`. Once that's done, any
download location works (npx, `npm i -g`, Homebrew Cellar, a git clone),
upgrades don't depend on the source path, and the Homebrew caveat above goes
away. Binaries could then ship as per-arch optional dependencies
(`@termbridge/darwin-arm64`, `@termbridge/darwin-x64`), the pattern esbuild
uses.

## Decisions before the first release

- **License: decided.** MIT ([LICENSE](../LICENSE)), also declared in
  `package.json`, the Cargo workspace, `.codex-plugin/plugin.json` and the
  Homebrew draft.
- **Code signing and notarization.** The arm64 binaries are only ad-hoc signed
  by the linker, and the x64 ones are unsigned. That's fine for `curl` and
  Homebrew installs. A browser download gets quarantined, and macOS will refuse
  to run the binaries until the user runs `xattr -dr com.apple.quarantine`.
  Developer ID signing and notarization need an Apple Developer account
  ($99/year) and secrets in the workflow.
- **Minimum macOS.** The workflow sets `MACOSX_DEPLOYMENT_TARGET=13.0`. Only
  macOS 26 on Apple silicon has actually been tested. Intel builds are
  cross-compiled and untested.
- **Grok integration is unconditional.** `install` writes `~/.grok/config.toml`
  and a Grok skill even on machines without Grok. For a public release, make it
  opt-in (or skip it when `~/.grok` doesn't exist).

## Release checklist

1. Bump the version in `package.json`, `package-lock.json` and
   `packages/protocol/constants.ts` (`PRODUCT_VERSION`; the Rust build reads it
   from there). The workflow fails if `package.json` and `PRODUCT_VERSION`
   disagree, or if the tag doesn't match.
2. Run `npm run test:all` locally on macOS, including integration tests, which
   CI doesn't run because they need real login shells.
3. Tag and push: `git tag vX.Y.Z && git push origin vX.Y.Z`.
4. On a clean Mac (or a fresh user account), download the draft's tarball with
   `curl`, then run `install`, `doctor`, `create`, `inspect` and `uninstall`.
5. Publish the draft release. Update the Homebrew tap's version and sha256 if
   the tap exists.
