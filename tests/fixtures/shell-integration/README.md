The scripts a worker installs so its shell reports tracked runs (prompt hooks,
marker files). They are private to each worker and its shell, not part of the
daemon contract, but both workers write them byte for byte the same, so a run
behaves identically whichever worker hosts it. These files lock that:
`tests/unit/command-runs.test.ts` checks `packages/command-runs/shell.ts`, and
`native/worker/src/runs.rs` checks its own generator against the same bytes.

Inputs: directory `/tmp/tb state/it's/1` (a space and a quote, to cover
quoting), nonce `5f0c6c1e-9d7a-4b8e-8f55-2c1d0e9b7a31`, run id `run-1`.
