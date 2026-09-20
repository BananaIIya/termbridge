TypeScript daemon API shapes captured by `tests/conformance/parity.ts`.

This golden is **frozen**. The TypeScript daemon is no longer in this tree
(last present at git tag `pre-s2`). Do not overwrite the file from the Rust
daemon — `npm run test:parity` diffs Rust responses against this snapshot, and
new fields belong in `ALLOWED_EXTRA`.

To regenerate you would need that tag:

```sh
git worktree add /tmp/termbridge-pre-s2 pre-s2
cd /tmp/termbridge-pre-s2
npm ci
npm run build:js
env -u TERMBRIDGE_DAEMON_BIN -u TERMBRIDGE_WORKER_BIN TERMBRIDGE_DAEMON_IMPL=typescript TERMBRIDGE_WORKER_IMPL=typescript ./node_modules/.bin/tsx tests/conformance/parity.ts > tests/conformance/golden/ts-daemon.json
```

Check the current (Rust) daemon against this file:

```sh
npm run test:parity
```

`daemon_impl` and `worker_impl` on the Rust side are allowlisted.
