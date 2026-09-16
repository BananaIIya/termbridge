/**
 * The client ↔ daemon contract: every JSON-RPC method a client (CLI, MCP
 * server, editor extension, UI) may call, its parameters, and whether it
 * writes. The daemon validates each request against these schemas before
 * dispatch and answers a mismatch with INVALID_ARGUMENT.
 *
 * Parameters keep the conversions clients have always relied on (a numeric
 * string is a number, a missing text is ""); they are spelled out here instead
 * of at each call site. A write carries a generation that must be a positive
 * integer.
 *
 * Methods served by FeatureService (runs, events, history, tasks, diagnostics)
 * list their fields for documentation and pass them through: that service
 * applies its own domain checks.
 */
import * as z from "zod/v4";

import type { OutputFormat } from "../protocol/index.js";

export { IPC_PROTOCOL_VERSION } from "../protocol/constants.js";

/** Any value, the key itself optional: every conversion below starts here. */
const anyValue = () => z.unknown().optional();
/** String(value ?? ""). */
const text = () => anyValue().transform((value) => String(value ?? ""));
/** A non-empty value as a string; anything falsy is absent. */
const optionalText = () => anyValue().transform((value) => (value ? String(value) : undefined));
/** Number(value) when present. */
const optionalNumber = () => anyValue().transform((value) => (value !== undefined ? Number(value) : undefined));
/** Boolean(value). */
const flag = () => anyValue().transform((value) => Boolean(value));
/** Only a literal true. */
const strictFlag = () => anyValue().transform((value) => value === true);
function toGeneration(value: unknown): number | null {
  const parsed = typeof value === "string" && value.trim() ? Number(value) : value;
  return typeof parsed === "number" && Number.isSafeInteger(parsed) && parsed >= 1 ? parsed : null;
}
const GENERATION_MESSAGE = "generation must be a positive integer (from inspect or create)";
/** A generation: a positive integer, given as a number or a numeric string. */
const generation = () =>
  anyValue().transform((value, ctx) => {
    const parsed = toGeneration(value);
    if (parsed === null) {
      ctx.addIssue({ code: "custom", message: GENERATION_MESSAGE });
      return z.NEVER;
    }
    return parsed;
  });
/** A generation when given; absent means "the current one". */
const optionalGeneration = () =>
  anyValue().transform((value, ctx) => {
    if (value === undefined) return undefined;
    const parsed = toGeneration(value);
    if (parsed === null) {
      ctx.addIssue({ code: "custom", message: GENERATION_MESSAGE });
      return z.NEVER;
    }
    return parsed;
  });
const unknown = () => anyValue();

const projectRoot = { project_root: unknown(), projectRoot: unknown() };

function method<S extends z.ZodRawShape>(shape: S, options: { write?: boolean } = {}) {
  return { params: z.looseObject({ ...projectRoot, ...shape }), write: Boolean(options.write) };
}

export const ClientMethods = {
  ping: method({}),
  health: method({}),

  "terminal.create": method({
    name: text(),
    cwd: optionalText(),
    command: optionalText(),
    cols: optionalNumber(),
    rows: optionalNumber(),
    /** Absent leaves the worker's assertion as it is; only an explicit true holds one. */
    keep_awake: anyValue().transform((value) => (value === undefined ? undefined : value === true))
  }, { write: true }),
  "terminal.list": method({}),
  "terminal.inspect": method({ id: optionalText(), name: optionalText() }),
  "terminal.read": method({
    cursor: text(),
    max_bytes: optionalNumber(),
    max_lines: optionalNumber(),
    format: anyValue().transform((value) => value as OutputFormat | undefined)
  }),
  "terminal.send": method({ id: text(), generation: generation(), text: text(), submit: flag() }, { write: true }),
  "terminal.stop": method({ id: text(), generation: generation(), force: flag() }, { write: true }),
  "terminal.delete": method({ id: text(), generation: generation(), keep_logs: flag() }, { write: true }),
  "terminal.resize": method({ id: text(), generation: generation(), cols: anyValue().transform(Number), rows: anyValue().transform(Number) }, { write: true }),
  "terminal.attach": method({ id: text(), generation: optionalGeneration() }, { write: true }),
  "terminal.detach": method({}),
  "terminal.wait": method({
    id: optionalText(),
    name: optionalText(),
    cursor: optionalText(),
    pattern: optionalText(),
    regex: flag(),
    timeout_ms: optionalNumber(),
    exit: flag()
  }),
  "terminal.search": method({ id: optionalText(), name: optionalText(), query: text(), regex: flag(), max_hits: optionalNumber() }),
  "terminal.claim_prepare": method({ name: text(), cwd: optionalText(), command: optionalText(), cols: optionalNumber(), rows: optionalNumber() }, { write: true }),
  "terminal.claim_complete": method({ token: text(), cwd: optionalText(), cols: optionalNumber(), rows: optionalNumber() }),
  /** A truthy `release` gives the lease back and needs no generation. */
  "terminal.lease": {
    params: z
      .looseObject({ ...projectRoot, release: flag(), id: text(), generation: unknown(), ttl_ms: optionalNumber() })
      .transform((value, ctx) => {
        if (value.release) return { ...value, release: true as const, generation: undefined };
        const parsed = toGeneration(value.generation);
        if (parsed === null) {
          ctx.addIssue({ code: "custom", path: ["generation"], message: GENERATION_MESSAGE });
          return z.NEVER;
        }
        return { ...value, release: false as const, generation: parsed };
      }),
    write: true
  },

  "terminal.run": method({ id: unknown(), generation: unknown(), command: unknown(), operation_id: unknown() }, { write: true }),
  "terminal.wait_run": method({ run_id: text(), timeout_ms: anyValue().transform((value) => Number(value ?? 5000)) }),
  "terminal.runs": method({ id: unknown(), generation: unknown(), limit: unknown() }),
  "terminal.events": method({ cursor: unknown(), from_now: unknown(), timeout_ms: unknown(), limit: unknown() }),
  "terminal.history": method({ id: text() }),
  "terminal.history_read": method({ id: unknown(), generation: unknown(), cursor: unknown(), format: unknown(), max_bytes: unknown(), max_lines: unknown() }),
  "terminal.history_search": method({ id: unknown(), generation: unknown(), cursor: unknown(), query: unknown(), regex: unknown(), max_hits: unknown() }),
  "terminal.diagnostics": method({ bundle: strictFlag() }),
  "terminal.doctor": method({}),

  "tasks.plan": method({ tasks: unknown(), group: unknown() }),
  "tasks.start": method({ tasks: unknown(), group: unknown(), operation_id: unknown() }, { write: true }),
  "tasks.status": method({ group_id: optionalText() }),
  "tasks.stop": method({ group_id: text() }, { write: true }),

  "ui.status": method({ cursor: anyValue().transform((value) => (typeof value === "string" ? value : undefined)) }),
  "audit.list": method({ limit: anyValue().transform((value) => Number(value ?? 50)) }),
  "daemon.shutdown": method({ kill_workers: flag() })
} as const;

export type ClientMethods = typeof ClientMethods;
export type ClientMethod = keyof ClientMethods;
export type ClientParams<M extends ClientMethod> = z.output<ClientMethods[M]["params"]>;

export function isClientMethod(method: string): method is ClientMethod {
  return Object.hasOwn(ClientMethods, method);
}

/** One line per issue, capped, for the INVALID_ARGUMENT message. */
export function describeClientIssues(error: z.ZodError, limit = 4): string {
  const lines = error.issues.slice(0, limit).map((issue) => `${issue.path.length ? issue.path.join(".") : "(params)"}: ${issue.message}`);
  if (error.issues.length > limit) lines.push(`+${error.issues.length - limit} more`);
  return lines.join("; ");
}
