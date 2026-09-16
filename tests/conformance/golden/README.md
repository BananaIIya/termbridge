TypeScript daemon API shapes captured by `tests/conformance/parity.ts`.

Regenerate after an intentional protocol change:

```sh
env -u TERMBRIDGE_DAEMON_BIN TERMBRIDGE_DAEMON_IMPL=typescript ./node_modules/.bin/tsx tests/conformance/parity.ts > tests/conformance/golden/ts-daemon.json
```

Check the Rust daemon against this file:

```sh
npm run test:parity
```

`daemon_impl` and `worker_impl` on the Rust side are allowlisted.
