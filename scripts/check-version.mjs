#!/usr/bin/env node
// Every place that states the product version must agree with package.json, and
// CHANGELOG.md must have a section for it. scripts/bump-version.mjs changes them
// all at once. The release workflow runs this before
// packaging; tests/unit/release-hygiene.test.ts runs it on every `npm test`.
//
//   node scripts/check-version.mjs            check, print the version
//   node scripts/check-version.mjs 0.2.0      also require this version (a tag),
//                                             and a dated CHANGELOG section
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = file => fs.readFileSync(path.join(root, file), "utf8");
const match = (file, pattern) => read(file).match(pattern)?.[1] ?? null;
const WORKSPACE_CRATES = ["termbridge-common", "termbridge-daemon", "termbridge-worker"];

const expected = JSON.parse(read("package.json")).version;
const lock = JSON.parse(read("package-lock.json"));
const sources = {
  "package-lock.json": lock.version,
  "package-lock.json packages[\"\"]": lock.packages?.[""]?.version,
  "packages/protocol/constants.ts PRODUCT_VERSION": match("packages/protocol/constants.ts", /^export const PRODUCT_VERSION = "([^"]+)";/m),
  "native/Cargo.toml [workspace.package]": match("native/Cargo.toml", /\[workspace\.package\][^[]*?^version = "([^"]+)"/ms),
  ".codex-plugin/plugin.json": JSON.parse(read(".codex-plugin/plugin.json")).version,
  "docs/packaging/homebrew/termbridge.rb": match("docs/packaging/homebrew/termbridge.rb", /^\s*version "([^"]+)"/m)
};
// The workspace crates in Cargo.lock: a stale entry fails `cargo build --locked`
// in the release workflow.
for (const crate of WORKSPACE_CRATES) {
  sources[`native/Cargo.lock ${crate}`] = match("native/Cargo.lock", new RegExp(`^\\[\\[package\\]\\]\\nname = "${crate}"\\nversion = "([^"]+)"`, "m"));
}

const errors = [];
const wanted = process.argv[2]?.replace(/^v/, "");
if (wanted && wanted !== expected) errors.push(`requested ${wanted} but package.json is ${expected}`);
for (const [where, version] of Object.entries(sources)) {
  if (version !== expected) errors.push(`${where} is ${version ?? "missing"}, package.json is ${expected}`);
}
const escaped = expected.replace(/\./g, "\\.");
const heading = read("CHANGELOG.md").match(new RegExp(`^## \\[?${escaped}\\]?(?:\\s.*)?$`, "m"))?.[0];
if (!heading) {
  errors.push(`CHANGELOG.md has no "## ${expected}" section`);
} else if (wanted && /unreleased/i.test(heading)) {
  // A tag is the release: its changelog section needs a date, not "Unreleased".
  errors.push(`CHANGELOG.md still says "${heading.slice(3)}"; give the ${expected} section its release date before tagging`);
}

if (errors.length) {
  for (const error of errors) process.stderr.write(`version mismatch: ${error}\n`);
  process.exit(1);
}
process.stdout.write(`${expected}\n`);
