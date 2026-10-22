import fs from "node:fs";

import { cacheHit, cacheInvalidate, cacheMiss } from "../protocol/cache-stats.js";
import { atomicWriteFileSync, ensureStateDirs } from "../fs-safe/index.js";
import { configPath } from "../state-paths/index.js";

export type TermBridgeConfig = {
  daemon: { autostart: boolean; start_mode: string; ipc: string };
  retention: {
    max_memory_mb_per_terminal: number;
    max_disk_mb_total: number;
    max_age_days: number;
  };
  security: { allowed_roots: string[]; allowed_shells: string[] };
  /** max_total bounds how many active terminals exist at once, so a runaway
   *  MCP client cannot spawn unbounded nested shells. */
  terminal: { default_cols: number; default_rows: number; max_total: number; scrollback_lines: number; checkpoint_interval_ms: number };
};

export const DEFAULT_CONFIG: TermBridgeConfig = {
  daemon: { autostart: true, start_mode: process.platform === "darwin" ? "launch_agent" : process.platform === "win32" ? "logon_task" : "detached", ipc: "auto" },
  retention: { max_memory_mb_per_terminal: 4, max_disk_mb_total: 200, max_age_days: 2 },
  security: { allowed_roots: [], allowed_shells: process.platform === "win32" ? ["powershell", "pwsh"] : ["zsh", "bash"] },
  terminal: { default_cols: 120, default_rows: 40, max_total: 24, scrollback_lines: 1000, checkpoint_interval_ms: 2000 }
};

const CONFIG_CACHE_MS = 2000;
let configCache: { at: number; file: string; mtimeMs: number; value: TermBridgeConfig } | null = null;
let configError: string | null = null;
let configWarnings: string[] = [];

export function configLoadError(): string | null { return configError; }
export function configClampWarnings(): string[] { return [...configWarnings]; }

/**
 * Strict about what it understands, lenient about what it does not, exactly
 * like the daemon (native/daemon/src/config.rs): an unknown section or key,
 * say one a newer CLI wrote, is ignored with a warning. Invalid JSON, a wrong
 * type or an invalid value stays fatal.
 */
function parseConfig(raw: unknown, warnings: string[] = []): TermBridgeConfig {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("config must be an object");
  const value = structuredClone(DEFAULT_CONFIG);
  for (const [section, fields] of Object.entries(raw)) {
    if (!Object.hasOwn(DEFAULT_CONFIG, section)) {
      warnings.push(`Unknown config section ${section} was ignored`);
      continue;
    }
    if (!fields || typeof fields !== "object" || Array.isArray(fields)) throw new Error(`Invalid config section: ${section}`);
    const defaults = DEFAULT_CONFIG[section as keyof TermBridgeConfig] as Record<string, unknown>;
    for (const [key, field] of Object.entries(fields)) {
      if (!Object.hasOwn(defaults, key)) {
        warnings.push(`Unknown config field ${section}.${key} was ignored`);
        continue;
      }
      const expected = defaults[key];
      if (Array.isArray(expected)) {
        if (!Array.isArray(field) || field.some(item => typeof item !== "string" || !item.trim() || item.includes("\0"))) throw new Error(`Invalid config array: ${section}.${key}`);
      } else if (typeof field !== typeof expected || (typeof field === "number" && !Number.isFinite(field))) {
        throw new Error(`Invalid config value: ${section}.${key}`);
      }
      (value[section as keyof TermBridgeConfig] as Record<string, unknown>)[key] = field;
    }
  }
  if (!["launch_agent", "logon_task", "detached", "manual"].includes(value.daemon.start_mode)) throw new Error("Invalid daemon.start_mode");
  if (!["auto", "pipe", "socket"].includes(value.daemon.ipc)) throw new Error("Invalid daemon.ipc");
  return value;
}

function configMtimeMs(file: string): number {
  try {
    return fs.statSync(file).mtimeMs;
  } catch {
    return 0;
  }
}

export function loadConfig(): TermBridgeConfig {
  const now = Date.now();
  const file = configPath();
  const mtimeMs = configMtimeMs(file);
  if (
    configCache &&
    configCache.file === file &&
    now - configCache.at < CONFIG_CACHE_MS &&
    configCache.mtimeMs === mtimeMs
  ) {
    cacheHit("config");
    return configCache.value;
  }
  cacheMiss("config");
  let value: TermBridgeConfig;
  const warnings: string[] = [];
  if (!fs.existsSync(file)) {
    value = structuredClone(DEFAULT_CONFIG);
  } else {
    try {
      value = parseConfig(JSON.parse(fs.readFileSync(file, "utf8")), warnings);
    } catch (error) {
      configError = `Invalid TermBridge configuration in ${file}: ${error instanceof Error ? error.message : "cannot read config"}`;
      // Fail closed even when an earlier read succeeded: a long-lived MCP
      // server must not keep starting daemons under a policy the user has
      // since replaced. (The daemon keeps its last good config on its own.)
      configCache = null;
      throw new Error(configError);
    }
  }
  configError = null;
  if (!fs.existsSync(file)) warnings.push("config.json is missing; using defaults");
  const configuredMax = Number(value.terminal.max_total);
  if (!Number.isInteger(configuredMax) || configuredMax <= 0) {
    warnings.push(`terminal.max_total=${String(value.terminal.max_total)} is invalid; using ${DEFAULT_CONFIG.terminal.max_total}`);
  }
  value.terminal.max_total = Number.isInteger(configuredMax) && configuredMax > 0 ? configuredMax : DEFAULT_CONFIG.terminal.max_total;
  for (const [key, min, max] of [["scrollback_lines", 500, 20000], ["checkpoint_interval_ms", 250, 60000]] as const) {
    const configured = Number(value.terminal[key]);
    const next = Number.isFinite(configured) ? Math.max(min, Math.min(max, Math.floor(configured))) : DEFAULT_CONFIG.terminal[key];
    if (next !== configured) warnings.push(`terminal.${key}=${String(value.terminal[key])} was clamped to ${next}`);
    value.terminal[key] = next;
  }
  const memory = Number(value.retention.max_memory_mb_per_terminal);
  const nextMemory = Number.isFinite(memory) && memory >= 1 ? Math.min(1024, memory) : DEFAULT_CONFIG.retention.max_memory_mb_per_terminal;
  if (nextMemory !== memory) warnings.push(`retention.max_memory_mb_per_terminal=${String(value.retention.max_memory_mb_per_terminal)} was clamped to ${nextMemory}`);
  value.retention.max_memory_mb_per_terminal = nextMemory;
  const age = Number(value.retention.max_age_days);
  const nextAge = Number.isFinite(age) && age >= 1 ? Math.min(3650, Math.floor(age)) : DEFAULT_CONFIG.retention.max_age_days;
  if (nextAge !== age) warnings.push(`retention.max_age_days=${String(value.retention.max_age_days)} is invalid; using ${nextAge} (logs are not wiped)`);
  value.retention.max_age_days = nextAge;
  for (const [key, min, max] of [["default_cols", 20, 400], ["default_rows", 5, 120], ["max_total", 1, 1024]] as const) {
    const before = value.terminal[key];
    value.terminal[key] = Math.max(min, Math.min(max, Math.floor(value.terminal[key])));
    if (value.terminal[key] !== before) warnings.push(`terminal.${key}=${String(before)} was clamped to ${value.terminal[key]}`);
  }
  const disk = value.retention.max_disk_mb_total;
  const nextDisk = disk > 0 ? Math.min(disk, 1024 * 1024) : DEFAULT_CONFIG.retention.max_disk_mb_total;
  if (nextDisk !== disk) warnings.push(`retention.max_disk_mb_total=${String(disk)} was clamped to ${nextDisk}`);
  value.retention.max_disk_mb_total = nextDisk;
  if (!value.security.allowed_shells.length) warnings.push("security.allowed_shells is empty; create/spawn will be refused");
  configWarnings = warnings;
  configCache = { at: now, file, mtimeMs, value };
  return value;
}

export function saveConfig(config: TermBridgeConfig): void {
  parseConfig(config);
  ensureStateDirs();
  const file = configPath();
  atomicWriteFileSync(file, `${JSON.stringify(config, null, 2)}\n`);
  // Drop the cache so the next loadConfig() re-reads and applies clamps
  // (max_age_days, max_total, ...). Storing the raw object here used to
  // serve unsanitized values for the next 2s.
  configCache = null;
  cacheInvalidate("config");
}
