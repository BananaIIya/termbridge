TypeScript daemon API shapes captured by `tests/conformance/parity.ts`.

This golden is **frozen**. It was recorded from the TypeScript daemon that the
Rust `termbridged` replaced, and that daemon is not part of this repository, so
the file cannot be regenerated. Do not overwrite it from the Rust daemon:
`npm run test:parity` diffs Rust responses against this snapshot, and new
fields belong in `ALLOWED_EXTRA`.

Check the current (Rust) daemon against this file:

```sh
npm run test:parity
```

`daemon_impl` and `worker_impl` on the Rust side are allowlisted.
