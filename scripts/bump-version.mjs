#!/usr/bin/env node
// Sets the product version everywhere it is stated, so that
// scripts/check-version.mjs and `cargo build --locked` pass afterwards:
//
//   package.json, package-lock.json (top level and packages[""])
//   packages/protocol/constants.ts PRODUCT_VERSION (the Rust binaries read it)
//   native/Cargo.toml [workspace.package] and the workspace crates in Cargo.lock
//   .codex-plugin/plugin.json
//   docs/packaging/homebrew/termbridge.rb (its sha256 values are left alone)
//   CHANGELOG.md: adds "## X.Y.Z - Unreleased" above the newest section
//   installer one-liners pinned to vOLD in README*.md and docs/
//
//   node scripts/bump-version.mjs 0.2.0
//
// Review the diff, fill in the CHANGELOG section, then run
// `node scripts/check-version.mjs`. Nothing is committed or tagged.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SEMVER = /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/;
const WORKSPACE_CRATES = ["termbridge-common", "termbridge-daemon", "termbridge-worker"];

const next = process.argv[2]?.replace(/^v/, "");
if (!next || !SEMVER.test(next)) {
  process.stderr.write("usage: node scripts/bump-version.mjs X.Y.Z\n");
  process.exit(2);
}

const file = name => path.join(root, name);
const read = name => fs.readFileSync(file(name), "utf8");
const current = JSON.parse(read("package.json")).version;
const changed = [];
const pending = new Map();

/** Replaces exactly `expected` matches of `pattern` (a sticky check that each place exists). */
function edit(name, pattern, replace, expected = 1) {
  const before = pending.get(name) ?? read(name);
  let count = 0;
  const after = before.replace(pattern, (...args) => { count += 1; return replace(...args); });
  if (count !== expected) throw new Error(`${name}: expected ${expected} match(es) for ${pattern}, found ${count}`);
  pending.set(name, after);
}

function editJson(name, mutate) {
  const value = JSON.parse(pending.get(name) ?? read(name));
  mutate(value);
  pending.set(name, `${JSON.stringify(value, null, 2)}\n`);
}

try {
  editJson("package.json", pkg => { pkg.version = next; });
  editJson("package-lock.json", lock => {
    lock.version = next;
    if (!lock.packages?.[""]) throw new Error('package-lock.json has no packages[""]');
    lock.packages[""].version = next;
  });
  editJson(".codex-plugin/plugin.json", plugin => { plugin.version = next; });
  edit("packages/protocol/constants.ts", /^(export const PRODUCT_VERSION = ")[^"]+(";)$/m, (_, a, b) => `${a}${next}${b}`);
  edit("native/Cargo.toml", /(\[workspace\.package\][^[]*?^version = ")[^"]+(")/ms, (_, a, b) => `${a}${next}${b}`);
  for (const crate of WORKSPACE_CRATES) {
    edit("native/Cargo.lock", new RegExp(`(^\\[\\[package\\]\\]\\nname = "${crate}"\\nversion = ")[^"]+(")`, "m"), (_, a, b) => `${a}${next}${b}`);
  }
  edit("docs/packaging/homebrew/termbridge.rb", /^(\s*version ")[^"]+(")/m, (_, a, b) => `${a}${next}${b}`);

  const escaped = next.replace(/\./g, "\\.");
  const changelog = read("CHANGELOG.md");
  if (!new RegExp(`^## \\[?${escaped}\\]?(\\s|$)`, "m").test(changelog)) {
    edit("CHANGELOG.md", /^## /m, () => `## ${next} - Unreleased\n\n- TODO: user-facing changes since ${current}.\n\n## `);
  }

  // One-liners that pin the installer to the previous release tag.
  const pinned = new RegExp(`(raw\\.githubusercontent\\.com/BananaIIya/termbridge/v)${current.replace(/\./g, "\\.")}(/scripts/install-release\\.sh)`, "g");
  const docs = ["README.md", "README.zh-CN.md"];
  const walk = dir => {
    for (const entry of fs.readdirSync(file(dir), { withFileTypes: true })) {
      const name = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(name);
      else if (entry.name.endsWith(".md")) docs.push(name);
    }
  };
  walk("docs");
  for (const name of docs) {
    if (!fs.existsSync(file(name))) continue;
    const text = pending.get(name) ?? read(name);
    const updated = text
      .replace(pinned, (_, a, b) => `${a}${next}${b}`)
      // The same one-liner may also name the version explicitly.
      .replace(new RegExp(`(\\bTERMBRIDGE_VERSION=)${current.replace(/\./g, "\\.")}\\b`, "g"), (_, a) => `${a}${next}`);
    if (updated !== text) pending.set(name, updated);
  }
} catch (error) {
  process.stderr.write(`bump-version: ${error.message}; nothing was written\n`);
  process.exit(1);
}

for (const [name, text] of pending) {
  if (text === read(name)) continue;
  fs.writeFileSync(file(name), text);
  changed.push(name);
}
process.stdout.write(`${current} -> ${next}\n${changed.map(name => `  ${name}`).join("\n")}\n`);
