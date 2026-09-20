import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";

import { atomicWriteFileSync } from "../../packages/fs-safe/index.js";

function fixture(t: TestContext): { directory: string; file: string } {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "tb-atomic-write-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const file = path.join(directory, "metadata.json");
  fs.writeFileSync(file, "previous");
  return { directory, file };
}

test("atomic metadata writes retry short writes before replacing the destination", t => {
  const { directory, file } = fixture(t);
  const original = fs.writeSync;
  let calls = 0;
  t.mock.method(fs, "writeSync", (fd: number, buffer: Uint8Array, offset: number, length: number, position: number | null) => {
    calls++;
    return original(fd, buffer, offset, Math.min(length, 3), position);
  });

  const content = Buffer.from('{"name":"终端","generation":3}\n');
  atomicWriteFileSync(file, content);

  assert.deepEqual(fs.readFileSync(file), content);
  assert.ok(calls > 1, "the write must exercise a partial result");
  assert.deepEqual(fs.readdirSync(directory), ["metadata.json"]);
});

for (const operation of ["writeSync", "fsyncSync", "renameSync"] as const) {
  test(`atomic metadata writes preserve the previous file and remove temporary files after ${operation} fails`, t => {
    const { directory, file } = fixture(t);
    const failure = Object.assign(new Error("injected storage failure"), { code: "ENOSPC" });
    t.mock.method(fs, operation, () => { throw failure; });

    assert.throws(() => atomicWriteFileSync(file, Buffer.from("replacement")), error => error === failure);

    assert.equal(fs.readFileSync(file, "utf8"), "previous");
    assert.deepEqual(fs.readdirSync(directory), ["metadata.json"]);
  });
}
