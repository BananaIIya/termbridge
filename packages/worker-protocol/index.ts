/**
 * The daemon ↔ worker contract: the boot file a worker is spawned with, every
 * JSON-RPC method's params and result, the notifications a worker sends, and
 * the files a worker leaves on disk for the daemon to read.
 *
 * The worker is native/worker (Rust, wire.rs mirrors these schemas); the
 * daemon is native/daemon. These schemas remain the executable specification:
 * tests/integration/worker-contract.test.ts drives the worker over its socket
 * and validates every reply and notification against the strict variant, and
 * tests/unit/worker-protocol.test.ts pins the schemas themselves.
 * docs/WORKER_PROTOCOL.md describes the rules around them.
 *
 * Compatibility rules:
 * - Adding an optional field is compatible and needs no version bump.
 * - Renaming, removing, retyping a field, or changing a method's meaning bumps
 *   WORKER_PROTOCOL_VERSION.
 * - A worker that answers `ping` without `protocol_version` speaks version 1.
 */
import * as z from "zod/v4";

import { MAX_SCREEN_HISTORY_LINES, MIN_WORKER_PROTOCOL_VERSION, WORKER_BOOT_VERSION, WORKER_PROTOCOL_VERSION } from "../protocol/constants.js";

export { MIN_WORKER_PROTOCOL_VERSION, WORKER_BOOT_VERSION, WORKER_PROTOCOL_VERSION };

/** Optional features a worker advertises in `ping`. */
export const WorkerCapability = {
  /** Accepts `config.update`; without it the worker reads config.json itself (protocol 1). */
  CONFIG_UPDATE: "config.update"
} as const;
export type WorkerCapability = (typeof WorkerCapability)[keyof typeof WorkerCapability];

export const WORKER_IMPLS = ["node", "rust"] as const;
export type WorkerImpl = (typeof WORKER_IMPLS)[number];

export const RUN_STATUS_VALUES = ["QUEUED", "RUNNING", "COMPLETED", "INTERRUPTED", "REJECTED", "UNCERTAIN"] as const;
export const TERMINATION_REASONS = ["exit", "signal", "force_stop", "shutdown", "worker_lost", "unknown"] as const;
/**
 * Every `code` a worker puts in a `send`, `run` or `search` result and in an
 * error's `data.code`. Values are ReasonCode names (packages/protocol). The
 * strict schemas hold both workers to this list; the daemon's loose schemas
 * accept any string, so a newer worker's code still reaches diagnostics.
 */
export const WORKER_RESULT_CODES = [
  "OK",
  "INVALID_ARGUMENT",
  "TERMINAL_EXITED",
  "RUN_BUSY",
  "RUN_NOT_READY",
  "INPUT_UNCONFIRMED",
  "RESOURCE_EXHAUSTED",
  "SEARCH_FAILED",
  /** PTY input is unavailable: a write failed before any byte was written, or an earlier one failed. */
  "WORKER_UNREACHABLE"
] as const;
export type WorkerResultCode = (typeof WORKER_RESULT_CODES)[number];

type Mode = "loose" | "strict";

function buildSchemas(mode: Mode) {
  // Loose objects keep fields this build does not know yet (a newer worker's
  // additions survive into diagnostics); strict objects are what the contract
  // test holds both workers to, so an undocumented field fails there.
  const obj = <S extends z.ZodRawShape>(shape: S): z.ZodObject<S> =>
    (mode === "strict" ? z.strictObject(shape) : z.looseObject(shape)) as unknown as z.ZodObject<S>;
  const int = () => z.number().int();
  const count = () => z.number().int().nonnegative();
  const positive = () => z.number().int().positive();
  /** Epoch milliseconds in a file. Writers must write integers (strict); readers
   *  accept the fractional mtimes older builds wrote into rebuilt indexes. */
  const timestamp = () => (mode === "strict" ? count() : z.number().nonnegative());
  /** A result code (WORKER_RESULT_CODES). */
  const resultCode = () => (mode === "strict" ? z.enum(WORKER_RESULT_CODES) : z.string());
  const empty = obj({});
  const acknowledged = obj({ ok: z.literal(true) });
  const cache = z.record(z.string(), z.unknown()).optional();
  const exited = obj({ code: int().nullable() }).nullable();

  const screen = obj({
    cols: positive(),
    rows: positive(),
    cursor: obj({ x: count(), y: count() }),
    alt_screen: z.boolean(),
    visible: z.array(z.string()),
    scrollback: z.array(z.string()),
    version: count(),
    dropped_bytes: count()
  });

  const commandRun = obj({
    run_id: z.string(),
    operation_id: z.string(),
    terminal_id: z.string(),
    generation: positive(),
    command: z.string(),
    status: z.enum(RUN_STATUS_VALUES),
    created_at: count(),
    started_at: count().nullable(),
    ended_at: count().nullable(),
    cwd_start: z.string().nullable(),
    cwd_end: z.string().nullable(),
    exit_code: int().nullable(),
    reason: z.string().nullable(),
    start_seq: count(),
    end_seq: count().nullable()
  });

  const commandIntegration = obj({
    ready: z.boolean(),
    cwd: z.string().nullable(),
    active_run_id: z.string().nullable(),
    last_error: z.string().nullable()
  });

  const persistenceState = z.enum(["healthy", "degraded"]);

  const runtime = obj({
    product_version: z.string(),
    /** The daemon IPC protocol this build speaks (packages/protocol PROTOCOL_VERSION). */
    protocol_version: int(),
    /** The TermBridge build the worker belongs to: its own for the TypeScript
     *  worker, the spawning daemon's for the native one. */
    build_id: z.string(),
    node: z.string(),
    platform: z.string(),
    arch: z.string(),
    loaded_at: count(),
    // Protocol 2. Optional so a protocol-1 worker still parses.
    worker_impl: z.enum(WORKER_IMPLS).optional(),
    /** The worker executable's own build: equal to build_id for the TypeScript
     *  worker, the compiled-in source hash for the native one. */
    worker_build_id: z.string().optional(),
    worker_protocol_version: int().optional()
  });

  const workerConfig = obj({
    /** In-memory output tail kept for inspect and search. */
    max_memory_bytes: positive(),
    /** Size at which the journal rolls to a new segment. */
    max_segment_bytes: positive(),
    /** This terminal's share of retention.max_disk_mb_total. Hot. */
    retention_max_disk_bytes: positive(),
    /** retention.max_age_days. Hot. */
    retention_max_age_ms: positive(),
    scrollback_lines: positive(),
    checkpoint_interval_ms: positive(),
    allowed_shells: z.array(z.string())
  });

  const workerPaths = obj({
    /** The state root. Writes refuse to recreate it once startup is done. */
    state_root: z.string(),
    /** When true the worker exits as soon as state_root disappears or is replaced. */
    watch_state_root: z.boolean(),
    socket: z.string(),
    token_file: z.string(),
    diagnostics_file: z.string(),
    workers_dir: z.string(),
    meta_file: z.string(),
    log_dir: z.string(),
    exit_file: z.string(),
    checkpoint_file: z.string(),
    run_dir: z.string()
  });

  const boot = obj({
    boot_version: z.literal(WORKER_BOOT_VERSION),
    id: z.string().min(1),
    generation: positive(),
    command: z.string(),
    cwd: z.string(),
    cols: positive(),
    rows: positive(),
    keep_awake: z.boolean(),
    env: z.record(z.string(), z.string()).nullable(),
    daemon_build_id: z.string(),
    paths: workerPaths,
    config: workerConfig
  });

  const terminalExit = obj({
    id: z.string(),
    generation: positive(),
    exit_code: int().nullable(),
    exit_signal: positive().nullable(),
    termination_reason: z.enum(TERMINATION_REASONS),
    output_complete: z.boolean(),
    output_unread: z.boolean().optional(),
    unpersisted_bytes: count()
  });

  const methods = {
    ping: {
      params: empty,
      result: obj({
        ok: z.literal(true),
        pid: positive(),
        worker_started_at: count().nullable(),
        generation: positive(),
        /** Absent until the PTY exists. */
        ptyPid: positive().optional(),
        durable_seq: count(),
        keep_awake: z.boolean(),
        command_runs: z.literal(true),
        degraded: z.boolean(),
        exited,
        cache,
        // Protocol 2. A reply without protocol_version is protocol 1.
        protocol_version: int().optional(),
        worker_impl: z.enum(WORKER_IMPLS).optional(),
        worker_build_id: z.string().optional(),
        capabilities: z.array(z.string()).optional()
      })
    },
    inspect: {
      params: obj({
        /** Scrollback rows to return, newest last. null or absent: all of the snapshot's. */
        scrollback_lines: count().nullable().optional(),
        /** false omits recent_output (the ANSI tail). */
        include_recent_ansi: z.boolean().optional(),
        /** Wait for the screen model to catch up with every durable byte. */
        wait_for_screen: z.boolean().optional()
      }),
      result: obj({
        ok: z.literal(true),
        pid: positive(),
        worker_pid: positive(),
        generation: positive(),
        latest_seq: count(),
        durable_seq: count(),
        persistence_state: persistenceState,
        pending_bytes: count(),
        output_dropped_bytes: count(),
        output_complete: z.boolean(),
        oldest_seq: count(),
        encoding: z.string(),
        shell: z.string(),
        screen,
        screen_seq: count(),
        dropped_bytes: count(),
        screen_stale: z.boolean(),
        recent_output: z.string().optional(),
        recent_output_plain: z.string(),
        command_integration: commandIntegration,
        last_output_at: count().nullable(),
        keep_awake: z.boolean(),
        exited,
        cache
      })
    },
    run: {
      params: obj({ run: commandRun }),
      result: obj({
        ok: z.boolean(),
        code: resultCode().optional(),
        message: z.string().optional(),
        run: commandRun.nullable().optional()
      })
    },
    "run.get": {
      params: obj({ run_id: z.string() }),
      result: obj({ ok: z.literal(true), run: commandRun.nullable() })
    },
    diagnostics: {
      params: empty,
      result: obj({
        ok: z.literal(true),
        runtime,
        worker_pid: positive(),
        pending_bytes: count(),
        pending_input_bytes: count().optional(),
        input_error: z.string().nullable().optional(),
        output_dropped_bytes: count(),
        persistence_state: persistenceState,
        command_integration: commandIntegration,
        latest_seq: count(),
        memory_bytes: count().nullable(),
        config_updates: count(),
        retention: obj({ max_disk_bytes: positive(), max_age_ms: positive() })
      })
    },
    set_keep_awake: {
      params: obj({ keep_awake: z.boolean() }),
      result: obj({ ok: z.literal(true), keep_awake: z.boolean() })
    },
    read: {
      params: obj({
        from_seq: count().optional(),
        from_offset: count().optional(),
        max_bytes: positive().optional(),
        max_lines: positive().optional()
      }),
      result: obj({
        ok: z.literal(true),
        events: z.array(obj({ seq: count(), ts: count(), b64: z.string() })),
        nextSeq: count(),
        nextOffset: count().optional(),
        requiredBytes: count().optional(),
        truncated: z.boolean(),
        gap: z.boolean(),
        oldestSeq: count(),
        latestSeq: count()
      })
    },
    send: {
      params: obj({ text: z.string(), submit: z.boolean().optional() }),
      result: obj({ ok: z.boolean(), code: resultCode(), message: z.string(), next_seq: count().optional() })
    },
    resize: {
      params: obj({ cols: positive(), rows: positive() }),
      result: obj({ ok: z.literal(true), cols: positive(), rows: positive() })
    },
    search: {
      params: obj({
        query: z.string(),
        regex: z.boolean().optional(),
        max_hits: positive().optional(),
        from_seq: count().optional()
      }),
      result: z.discriminatedUnion("ok", [
        obj({ ok: z.literal(true), hits: z.array(obj({ seq: count(), ts: count(), text: z.string() })) }),
        obj({ ok: z.literal(false), code: resultCode(), message: z.string() })
      ])
    },
    stop: {
      params: obj({ force: z.boolean().optional() }),
      result: obj({ ok: z.literal(true), message: z.string() })
    },
    shutdown: { params: empty, result: acknowledged },
    subscribe: { params: empty, result: acknowledged },
    unsubscribe: { params: empty, result: acknowledged },
    /** Protocol 2, capability "config.update": the daemon's current config. */
    "config.update": { params: obj({ config: workerConfig }), result: acknowledged }
  } as const;

  const notifications = {
    /** Only to subscribed clients: one durable batch of output. */
    "terminal.output": obj({ id: z.string(), generation: positive(), data: z.string(), seq: count() }),
    /** To every authenticated client, throttled: the durable watermark. */
    "terminal.seq": obj({ id: z.string(), generation: positive(), seq: count() }),
    /** A tracked run changed state. */
    "terminal.run": obj({ id: z.string(), generation: positive(), run: commandRun }),
    /** The shell finished; also written to paths.exit_file first. */
    "terminal.exit": terminalExit
  } as const;

  /** Files a worker writes for the daemon. */
  const disk = {
    meta: obj({
      id: z.string(),
      generation: positive(),
      pid: positive(),
      startedAt: count().nullable(),
      pipe: z.string(),
      ptyPid: positive().nullable(),
      ptyStartedAt: count().nullable(),
      encoding: z.string(),
      shellKind: z.string()
    }),
    exit: terminalExit,
    checkpoint: screen,
    run: commandRun,
    index: obj({
      oldestSeq: count(),
      latestSeq: count(),
      segments: z.array(obj({
        file: z.string().regex(/^segment-\d{6,}\.tblog$/),
        firstSeq: count(),
        lastSeq: count(),
        bytes: count(),
        createdAt: timestamp(),
        lastWriteAt: timestamp().optional(),
        positions: z.array(obj({ seq: count(), offset: count() })).optional()
      }))
    })
  } as const;

  return { boot, workerConfig, workerPaths, screen, commandRun, runtime, methods, notifications, disk } as const;
}

/** For the daemon and the TypeScript worker: unknown fields pass through. */
export const WorkerSchemas = buildSchemas("loose");
/** For the contract test: an undocumented field is a failure. */
export const StrictWorkerSchemas = buildSchemas("strict");

type Schemas = typeof WorkerSchemas;
export type WorkerMethods = Schemas["methods"];
export type WorkerMethod = keyof WorkerMethods;
export type WorkerParams<M extends WorkerMethod> = z.input<WorkerMethods[M]["params"]>;
export type WorkerResult<M extends WorkerMethod> = z.output<WorkerMethods[M]["result"]>;
export type WorkerNotifications = Schemas["notifications"];
export type WorkerNotificationMethod = keyof WorkerNotifications;
export type WorkerNotification = {
  [M in WorkerNotificationMethod]: { method: M; params: z.output<WorkerNotifications[M]> }
}[WorkerNotificationMethod];
export type WorkerBoot = z.output<Schemas["boot"]>;
export type WorkerConfig = z.output<Schemas["workerConfig"]>;
export type WorkerPaths = z.output<Schemas["workerPaths"]>;
export type WorkerDiagnostics = WorkerResult<"diagnostics">;
export type ScreenSnapshot = z.output<Schemas["screen"]>;
export type CommandRun = z.output<Schemas["commandRun"]>;
export type RunStatus = (typeof RUN_STATUS_VALUES)[number];
export type TerminalExit = z.output<Schemas["disk"]["exit"]>;
export type TerminationReason = (typeof TERMINATION_REASONS)[number];
export type WorkerMetaFile = z.output<Schemas["disk"]["meta"]>;
export type StoreIndexFile = z.output<Schemas["disk"]["index"]>;
export type WorkerPing = WorkerResult<"ping">;

export function isWorkerMethod(method: string): method is WorkerMethod {
  return Object.hasOwn(WorkerSchemas.methods, method);
}

export function isWorkerNotificationMethod(method: string): method is WorkerNotificationMethod {
  return Object.hasOwn(WorkerSchemas.notifications, method);
}

/** One line per issue, capped: goes into error replies and diagnostics. */
export function describeIssues(error: z.ZodError, limit = 4): string {
  const lines = error.issues.slice(0, limit).map((issue) => `${issue.path.length ? issue.path.join(".") : "(root)"}: ${issue.message}`);
  if (error.issues.length > limit) lines.push(`+${error.issues.length - limit} more`);
  return lines.join("; ");
}

/** A peer broke the contract: the reply or notification does not match its schema. */
export class WorkerProtocolError extends Error {
  constructor(readonly method: string, readonly direction: "params" | "result" | "notification", readonly issues: string) {
    super(`worker protocol violation in ${method} ${direction}: ${issues}`);
    this.name = "WorkerProtocolError";
  }
}

/** The worker is alive and answering, but speaks a protocol this daemon cannot drive. */
export class WorkerProtocolVersionError extends Error {
  constructor(readonly version: number) {
    super(`worker speaks protocol ${version}; this daemon supports ${MIN_WORKER_PROTOCOL_VERSION}..${WORKER_PROTOCOL_VERSION}`);
    this.name = "WorkerProtocolVersionError";
  }
}

/**
 * The version a `ping` reply speaks, or an error when this daemon cannot adopt
 * it. Protocol 1 predates the field; anything newer than this build is refused
 * (a rolled-back daemon must not drive a newer worker it does not understand).
 */
export function checkWorkerProtocol(ping: WorkerPing): { version: number; capabilities: Set<string>; impl: WorkerImpl | null; buildId: string | null } {
  const version = ping.protocol_version ?? 1;
  if (version > WORKER_PROTOCOL_VERSION || version < MIN_WORKER_PROTOCOL_VERSION) throw new WorkerProtocolVersionError(version);
  return {
    version,
    capabilities: new Set(ping.capabilities ?? []),
    impl: ping.worker_impl ?? null,
    buildId: ping.worker_build_id ?? null
  };
}

/** The worker-relevant slice of config.json, resolved into the units workers use. */
export function resolveWorkerConfig(config: {
  retention: { max_memory_mb_per_terminal: number; max_disk_mb_total: number; max_age_days: number };
  security: { allowed_shells: string[] };
  terminal: { max_total: number; scrollback_lines: number; checkpoint_interval_ms: number };
}): WorkerConfig {
  const MiB = 1024 * 1024;
  const share = Math.max(1, config.terminal.max_total);
  const diskShare = (config.retention.max_disk_mb_total * MiB) / share;
  return {
    max_memory_bytes: Math.max(64, Math.floor(config.retention.max_memory_mb_per_terminal * MiB)),
    max_segment_bytes: Math.floor(Math.max(256, Math.min(4 * MiB, diskShare / 4))),
    retention_max_disk_bytes: Math.max(1, Math.floor(diskShare)),
    retention_max_age_ms: Math.max(1, Math.floor(config.retention.max_age_days * 24 * 60 * 60 * 1000)),
    // Snapshots carry 500 rows either way; history past MAX_SCREEN_HISTORY_LINES
    // only costs memory, and capping it here gives both workers the same screen.
    scrollback_lines: Math.max(1, Math.min(MAX_SCREEN_HISTORY_LINES, Math.floor(config.terminal.scrollback_lines))),
    checkpoint_interval_ms: Math.max(1, Math.floor(config.terminal.checkpoint_interval_ms)),
    allowed_shells: [...config.security.allowed_shells]
  };
}
