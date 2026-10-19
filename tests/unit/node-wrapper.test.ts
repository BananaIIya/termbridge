import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { after, test } from "node:test";

import { MIN_NODE_VERSION, unixNodeResolverPreamble } from "../../apps/cli/node-path.js";

// The generated wrappers run the node that installed TermBridge first and
// refuse one older than package.json engines.node.
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "tb-node-wrapper-"));
after(() => fs.rmSync(sandbox, { recursive: true, force: true }));
const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
let counter = 0;

test("the wrapper's node floor matches package.json engines", () => {
  const engines = JSON.parse(fs.readFileSync(path.join(repo, "package.json"), "utf8")).engines.node as string;
  assert.equal(engines, `>=${MIN_NODE_VERSION}`);
});

test("wrappers prefer the installing node and refuse one older than engines.node", { skip: process.platform === "win32" }, () => {
  const dir = fs.mkdtempSync(path.join(sandbox, "node-"));
  const fakeNode = (name: string, version: string) => {
    const file = path.join(dir, name);
    fs.writeFileSync(file, `#!/bin/sh\nif [ "$1" = --version ]; then echo ${version}; exit 0; fi\necho "ran ${name} $*"\n`, { mode: 0o755 });
    return file;
  };
  const run = (installNode: string, env: NodeJS.ProcessEnv = {}) => {
    const script = path.join(dir, `wrapper-${counter += 1}`);
    fs.writeFileSync(script, `#!/bin/sh\n${unixNodeResolverPreamble(installNode)}exec "$NODE" entry.js "$@"\n`, { mode: 0o755 });
    const { TERMBRIDGE_NODE: _ignored, ...rest } = process.env;
    return spawnSync(script, ["arg"], { encoding: "utf8", env: { ...rest, ...env } });
  };
  const current = run(fakeNode("node-ok", "v22.13.0"));
  assert.equal(current.status, 0, current.stderr);
  assert.equal(current.stdout.trim(), "ran node-ok entry.js arg", "the node that ran install comes first");
  assert.equal(run(fakeNode("node-new", "v24.1.0")).status, 0);
  const old = run(fakeNode("node-old", "v22.12.0"));
  assert.equal(old.status, 1);
  assert.match(old.stderr, /Node\.js v22\.12\.0 .* is too old; TermBridge needs Node\.js 22\.13\.0 or newer/);
  assert.equal(old.stdout, "");
  assert.equal(run(fakeNode("node-18", "v18.20.0")).status, 1);
  const broken = path.join(dir, "node-broken");
  fs.writeFileSync(broken, "#!/bin/sh\nexit 3\n", { mode: 0o755 });
  assert.equal(run(broken).status, 1, "an unreadable version is refused");
  const quoted = fakeNode("it's node", "v23.0.0");
  assert.equal(run(quoted).stdout.trim(), "ran it's node entry.js arg");
  // An explicit override still wins; a missing install-time node falls through.
  assert.match(run(path.join(dir, "gone"), { TERMBRIDGE_NODE: fakeNode("override", "v22.20.0") }).stdout, /ran override/);
  const preamble = unixNodeResolverPreamble("/install/node");
  assert.ok(preamble.indexOf("'/install/node'") < preamble.indexOf("/opt/homebrew/opt/node/bin/node"), "Homebrew comes after the installing node");
  execFileSync("/bin/sh", ["-n", "-c", unixNodeResolverPreamble("/usr/bin/true")]);
});
