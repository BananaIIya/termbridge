# attic/

Code that is out of scope for the current release but not yet decided on. It is
**not compiled, not type-checked and not run by any test target**; `tsconfig.json`
excludes it and `npm test` never enters it.

Everything here is Windows-only. Phase 2 (`docs/RUST_PHASE2_PLAN.md`) rewrote the
daemon and worker in Rust for macOS; the Windows daemon/worker paths, the
PowerShell/ConPTY helpers and their tests had no Rust counterpart and were moved
here instead of deleted so the last working state stays greppable.

| Path | What it was |
|---|---|
| `packages/native-console/` | Reading visible Codex native tabs through a PowerShell helper (Windows console snapshot). |
| `packages/windows-process/` | Windows process-tree control (`killProcessTree`, job objects). |
| `tests/unit/native-console.test.ts`, `tests/unit/windows-process.test.ts` | Their unit tests. |
| `tests/unit/proxy-env.test.ts` | Windows proxy-setting merge (`parseWindowsProxyServer` / `mergeWindowsProxyEnvironment`); the functions lived in `packages/terminal-core`, last present at tag `pre-s2`. |
| `tests/unit/review-report-native-console.test.ts` | The F09/F27 cases split out of `tests/unit/review-report.test.ts`. |
| `tests/integration/native-send-contract.test.ts` | The Windows native-send contract against the TypeScript daemon (imports `apps/daemon`, which no longer exists). |

Also gone with the TypeScript daemon (not kept here, only in git history at
`pre-s2`): the Windows logon task / `termbridged.cmd` wrapper in `apps/cli/install.ts`
(`termbridge install` on Windows now reports the daemon as unavailable), and the
`packages/terminal-core` ConPTY spawn path.

If Windows support is restarted it will be its own phase; at that point rebuilding
from `git log -- apps/daemon apps/worker packages/terminal-core` (last present at
tag `pre-s2`) is likely faster than reviving these files in place, because the
daemon and worker they talk to are gone.
