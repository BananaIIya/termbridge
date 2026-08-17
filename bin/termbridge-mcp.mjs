#!/usr/bin/env node
/**
 * Portable MCP launch shim. Plugin hosts start this via `.mcp.json`
 * (`command: node`, `args: ["./bin/termbridge-mcp.mjs"]`) so the repo never
 * needs a machine-absolute node or dist path. Resolution is relative to this
 * file, not process.cwd().
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const compiled = path.join(root, "dist", "apps", "mcp-server", "main.js");
const source = path.join(root, "apps", "mcp-server", "main.ts");
const entry = fs.existsSync(compiled) ? compiled : source;
const args = entry.endsWith(".js") ? [entry] : ["--import", "tsx", entry];
const child = spawn(process.execPath, [...args, ...process.argv.slice(2)], {
  stdio: "inherit",
  windowsHide: true
});
child.on("exit", (code, signal) => {
  if (signal) {
    process.kill(process.pid, signal);
    return;
  }
  process.exit(code ?? 1);
});
child.on("error", (error) => {
  process.stderr.write(`termbridge-mcp: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});
