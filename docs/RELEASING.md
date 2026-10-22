# Releasing

How TermBridge is packaged and released, and the install paths that build on
it. The GitHub Releases path below is the supported one; the Homebrew tap and
npm are possible later steps.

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

### 1. GitHub Releases + `curl | sh` installer (supported)

- [`.github/workflows/release.yml`](../.github/workflows/release.yml): on a
  `vX.Y.Z` tag it runs typecheck, clippy, and the Rust and TS unit tests. It
  builds arm64 natively and x64 by cross-compiling on a `macos-15` runner,
  assembles both tarballs plus `SHA256SUMS`, and smoke-tests the arm64 package
  on that runner and the x64 package on an Intel runner (`macos-15-intel`).
  Then it creates a **draft** GitHub Release for you to review and publish.
  `workflow_dispatch` builds the tarballs as workflow artifacts without
  releasing.
- Each tarball has a `THIRD_PARTY_LICENSES` file, generated during the build by
  [`scripts/third-party-licenses.mjs`](../scripts/third-party-licenses.mjs):
  every Rust crate linked into the binaries and every production npm package,
  with its license, repository and license text.
- Rust comes from [`native/rust-toolchain.toml`](../native/rust-toolchain.toml).
  [`.github/workflows/ci.yml`](../.github/workflows/ci.yml) runs the same
  checks plus the integration suite on every pull request and push to `main`.
- [`scripts/install-release.sh`](../scripts/install-release.sh) checks for macOS
  and Node 22.13+, picks the architecture, downloads and verifies the tarball
  against `SHA256SUMS`, unpacks it to
  `~/Library/Application Support/TermBridge/app/X.Y.Z`, runs `install`, and
  keeps the current and previous version. One line for users:

  ```sh
  curl -fsSL https://raw.githubusercontent.com/BananaIIya/termbridge/v0.1.0/scripts/install-release.sh | sh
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
template formula over the same tarballs, for a separate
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
  Homebrew template.
- **Grok integration: decided.** `install` configures Grok's CLI
  (`~/.grok/config.toml` and the Grok skill) only when `~/.grok` already exists
  or `--grok` is passed; uninstall removes what it added.
- **Code signing and notarization.** The arm64 binaries are only ad-hoc signed
  by the linker, and the x64 ones are unsigned. That's fine for `curl` and
  Homebrew installs. A browser download gets quarantined, and macOS will refuse
  to run the binaries until the user runs `xattr -dr com.apple.quarantine`.
  Developer ID signing and notarization need an Apple Developer account
  ($99/year) and secrets in the workflow.
- **Minimum macOS.** The workflow sets `MACOSX_DEPLOYMENT_TARGET=13.0`. Only
  macOS 26 on Apple silicon has actually been tested. Intel builds are
  cross-compiled and untested.

## Release checklist

0. **Once, before the first release:** make the repository public, then turn
   on private vulnerability reporting (Settings → Code security), which
   SECURITY.md points to. GitHub only attests builds of public repositories,
   and `install-release.sh` refuses a release it cannot verify when `gh` is
   signed in, so the release workflow fails a tag pushed while the repository
   is private. Add the repository description, topics and homepage.
1. Run `node scripts/bump-version.mjs X.Y.Z`. It sets the version in
   `package.json`, `package-lock.json`, `packages/protocol/constants.ts`
   (`PRODUCT_VERSION`; the Rust build reads it from there), `native/Cargo.toml`
   and the workspace crates in `native/Cargo.lock`, `.codex-plugin/plugin.json`
   and the Homebrew template. It also adds a `## X.Y.Z - Unreleased` section to
   `CHANGELOG.md` and moves installer one-liners pinned to the previous tag.
   Write the changelog entries, including Known issues.
2. Run `npm run test:all` locally on macOS. CI runs the unit and integration
   tests on Node 22.13 and 24, but not the conformance and parity suites.
3. Push to `main`, wait for CI, then run the Release workflow by hand
   (`workflow_dispatch`). It builds both tarballs as workflow artifacts without
   creating a release. On a Mac that has never had TermBridge (or a fresh user
   account), download the arm64 artifact, unpack it outside `~/Downloads`,
   `~/Desktop` and `~/Documents`, and run `install`, `doctor`, `create`,
   `inspect` and `uninstall`.
4. In the same commit as the tag, replace `Unreleased` in the version's
   `CHANGELOG.md` heading with the date. `node scripts/check-version.mjs vX.Y.Z`
   refuses an `Unreleased` heading, and the release workflow runs it.
5. Tag and push: `git tag vX.Y.Z && git push origin vX.Y.Z`. The workflow
   refuses a tag that is not on `main`, builds, attests, smoke-tests both
   architectures and creates a **draft** release.
6. Check the draft: `gh release download vX.Y.Z` (draft assets are not on the
   public download URL yet), compare against `SHA256SUMS`, and run
   `gh attestation verify` on a tarball. Publish the draft, then run the
   one-liner from the release notes on a clean Mac. Update the Homebrew tap's
   version and sha256 if the tap exists.
