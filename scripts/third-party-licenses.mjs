#!/usr/bin/env node
// Writes THIRD_PARTY_LICENSES: the notices for code a release tarball ships
// that is not TermBridge's own.
//
// - Rust crates statically linked into termbridged and termbridge-worker: the
//   normal (non-dev, non-build) dependency graph of the workspace for the macOS
//   targets, from `cargo metadata --locked`. Crate sources must be present, so
//   run `cargo fetch --locked --manifest-path native/Cargo.toml` first.
// - npm packages the compiled CLI and MCP server load at runtime: every
//   non-dev entry of package-lock.json, read from node_modules (run `npm ci`).
//
// Each package is listed with its version, license and repository, followed by
// the full text of every LICENSE*/COPYING*/NOTICE* file it ships. Identical
// texts are printed once.
//
//   node scripts/third-party-licenses.mjs                    print to stdout
//   node scripts/third-party-licenses.mjs --out FILE         write FILE
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const TARGETS = ["aarch64-apple-darwin", "x86_64-apple-darwin"];
const LICENSE_FILE = /^(licen[cs]e|copying|notice|unlicense)([-._].*)?$/i;

function fail(message) {
  process.stderr.write(`third-party-licenses: ${message}\n`);
  process.exit(1);
}

function licenseFiles(dir) {
  let names;
  try { names = fs.readdirSync(dir); } catch { return []; }
  return names
    .filter(name => LICENSE_FILE.test(name) && fs.statSync(path.join(dir, name)).isFile())
    .sort()
    .map(name => ({ name, text: fs.readFileSync(path.join(dir, name), "utf8").replace(/\r\n/g, "\n").trimEnd() }));
}

function cratePackages() {
  const byId = new Map();
  const keep = new Set();
  for (const target of TARGETS) {
    let raw;
    try {
      raw = execFileSync("cargo", ["metadata", "--locked", "--format-version", "1", "--manifest-path", path.join(root, "native", "Cargo.toml"), "--filter-platform", target], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
    } catch (error) {
      fail(`cargo metadata failed for ${target}: ${error.message}`);
    }
    const meta = JSON.parse(raw);
    for (const pkg of meta.packages) byId.set(pkg.id, pkg);
    const nodes = new Map(meta.resolve.nodes.map(node => [node.id, node]));
    // Walk from the workspace members along normal edges only: dev-dependencies
    // are test code and build-dependencies run on the build machine.
    const queue = [...meta.workspace_members];
    const seen = new Set(queue);
    while (queue.length) {
      const node = nodes.get(queue.shift());
      for (const dep of node?.deps ?? []) {
        if (!dep.dep_kinds.some(kind => kind.kind === null) || seen.has(dep.pkg)) continue;
        seen.add(dep.pkg);
        queue.push(dep.pkg);
      }
    }
    for (const id of seen) if (!meta.workspace_members.includes(id)) keep.add(id);
  }
  return [...keep].map(id => byId.get(id)).map(pkg => {
    const dir = path.dirname(pkg.manifest_path);
    if (!fs.existsSync(dir)) fail(`missing sources for ${pkg.name} ${pkg.version} at ${dir}; run cargo fetch --locked`);
    return {
      name: pkg.name,
      version: pkg.version,
      license: pkg.license ?? (pkg.license_file ? `see ${pkg.license_file}` : "UNKNOWN"),
      repository: pkg.repository ?? pkg.homepage ?? `https://crates.io/crates/${pkg.name}`,
      files: licenseFiles(dir)
    };
  });
}

function npmPackages() {
  const lock = JSON.parse(fs.readFileSync(path.join(root, "package-lock.json"), "utf8"));
  const out = [];
  for (const [where, entry] of Object.entries(lock.packages ?? {})) {
    if (!where || entry.dev || entry.link) continue;
    const dir = path.join(root, where);
    const manifestFile = path.join(dir, "package.json");
    if (!fs.existsSync(manifestFile)) {
      if (entry.optional) continue;
      fail(`${where} is not installed; run npm ci`);
    }
    const manifest = JSON.parse(fs.readFileSync(manifestFile, "utf8"));
    const repository = typeof manifest.repository === "string" ? manifest.repository : manifest.repository?.url;
    out.push({
      name: manifest.name ?? where.replace(/^.*node_modules\//, ""),
      version: manifest.version ?? entry.version,
      license: (typeof manifest.license === "string" ? manifest.license : manifest.license?.type) ?? entry.license ?? "UNKNOWN",
      repository: (repository ?? manifest.homepage ?? `https://www.npmjs.com/package/${manifest.name}`).replace(/^git\+/, ""),
      files: licenseFiles(dir)
    });
  }
  return out;
}

const byName = (a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version, undefined, { numeric: true });
const crates = cratePackages().sort(byName);
const npm = npmPackages().sort(byName);

const texts = new Map();
const label = (pkg, file) => `${pkg.name} ${pkg.version} (${file.name})`;
for (const pkg of [...crates, ...npm]) {
  for (const file of pkg.files) {
    const key = createHash("sha256").update(file.text).digest("hex");
    if (!texts.has(key)) texts.set(key, { text: file.text, users: [] });
    texts.get(key).users.push(label(pkg, file));
  }
}

const lines = [];
const rule = "=".repeat(78);
const table = (title, pkgs) => {
  lines.push(rule, title, rule, "");
  for (const pkg of pkgs) {
    lines.push(`${pkg.name} ${pkg.version}`, `  License:    ${pkg.license}`, `  Repository: ${pkg.repository}`);
    if (!pkg.files.length) lines.push("  (the published package contains no license file; see the repository)");
    lines.push("");
  }
};

lines.push(
  "THIRD-PARTY SOFTWARE NOTICES",
  "",
  "TermBridge is MIT licensed (see LICENSE). A release package also contains the",
  "third-party software listed below, under the licenses shown. Where a package",
  "offers a choice of licenses, the SPDX expression is given as published.",
  "",
  "SQLite, which the libsqlite3-sys crate compiles into termbridged, is in the",
  "public domain: https://sqlite.org/copyright.html",
  ""
);
table("Rust crates compiled into termbridged and termbridge-worker", crates);
table("npm packages in node_modules, loaded by the CLI and MCP server", npm);
lines.push(rule, "License texts", rule, "");
for (const { text, users } of texts.values()) {
  lines.push("-".repeat(78), ...users.map(user => `Applies to: ${user}`), "-".repeat(78), "", text, "");
}

const output = `${lines.join("\n").trimEnd()}\n`;
const outIndex = process.argv.indexOf("--out");
if (outIndex !== -1) {
  const file = process.argv[outIndex + 1];
  if (!file) fail("--out needs a file name");
  fs.writeFileSync(file, output);
  process.stderr.write(`wrote ${file}: ${crates.length} crates, ${npm.length} npm packages, ${texts.size} license texts\n`);
} else {
  process.stdout.write(output);
}
