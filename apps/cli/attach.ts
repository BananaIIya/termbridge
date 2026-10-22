import { replayGap } from "./attach-output.js";
import { IpcSession } from "../../packages/ipc-client/index.js";
import { decodeCursor, type JsonRpcNotification } from "../../packages/protocol/index.js";

// A program inside the managed terminal (vim, htop, tmux, a TUI installer) can
// switch the *local* emulator into the alternate screen, mouse reporting,
// bracketed paste, application cursor keys or a restricted scroll region. Those
// modes belong to the emulator, not to the remote PTY, so detaching has to put
// them back or the user's own shell is left with dead arrow keys and mouse
// escape noise. Each reset is a no-op when the mode was never enabled.
const TERMINAL_MODE_RESET = [
  "\u001b[?1049l", // leave the alternate screen buffer
  "\u001b[?1000l\u001b[?1002l\u001b[?1003l\u001b[?1006l\u001b[?1015l", // mouse reporting
  "\u001b[?2004l", // bracketed paste
  "\u001b[?1l\u001b>", // normal cursor keys and keypad
  "\u001b[r", // full-height scroll region
  "\u001b[?25h", // visible cursor
  "\u001b[0m" // default attributes
].join("");

export type AttachOptions = {
  project: string;
  id?: string;
  name?: string;
  create: boolean;
  readOnly: boolean;
  /** Hold a write lease for the whole attach, so other clients (agents) cannot type. */
  exclusive?: boolean;
  banner?: string;
};

export async function runAttach(options: AttachOptions): Promise<number> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    process.stderr.write("termbridge attach needs an interactive TTY. Use inspect/read from scripts.\n");
    return 2;
  }

  const session = new IpcSession();
  await session.connect();
  const name = options.name || "primary";
  let id = options.id;
  let generation = 0;

  if (!id) {
    const inspect = await session.request<{ terminal?: { id: string; generation: number } }>("terminal.inspect", {
      project_root: options.project,
      name: options.name
    });
    if (inspect.ok && inspect.terminal) {
      id = inspect.terminal.id;
      generation = inspect.terminal.generation;
    } else if (options.create) {
      // Only explicit attach-or-create/--create may spawn a terminal; a plain
      // attach must never create one implicitly.
      const created = await session.request<{ terminal?: { id: string; generation: number } }>("terminal.create", {
        name,
        project_root: options.project
      });
      if (!created.ok || !created.terminal) {
        process.stderr.write(`${created.message}\n`);
        session.close();
        return 1;
      }
      id = created.terminal.id;
      generation = created.terminal.generation;
    } else {
      process.stderr.write(`${inspect.message}\n`);
      session.close();
      return 1;
    }
  } else {
    const inspect = await session.request<{ terminal?: { generation: number } }>("terminal.inspect", {
      project_root: options.project,
      id
    });
    generation = inspect.terminal?.generation ?? 1;
  }

  const cols = process.stdout.columns || 120;
  const rows = process.stdout.rows || 40;
  // An ordinary attach shares the terminal: an agent can still answer the
  // program you are watching, and your keystrokes are never refused by an
  // agent's lease. --exclusive locks other clients out while you are attached.
  const exclusive = Boolean(options.exclusive) && !options.readOnly;
  if (exclusive) {
    const leased = await session.request("terminal.lease", { id, generation, ttl_ms: 15000, project_root: options.project });
    if (!leased.ok) {
      process.stderr.write(`${leased.message}${leased.until ? `; expires ${new Date(Number(leased.until)).toISOString()}` : ""}. Use --read-only to observe.\n`);
      session.close();
      return 1;
    }
  }
  const buffered: JsonRpcNotification[] = [];
  session.onNotification = (note) => buffered.push(note);
  const attached = await session.request<{ cursor?: string; screen?: { visible?: string[] } }>("terminal.attach", {
    id,
    generation,
    project_root: options.project
  });
  if (!attached.ok) {
    process.stderr.write(`${attached.message}\n`);
    session.close();
    return 1;
  }
  if (!options.readOnly) {
    // After attaching: the daemon lets the attached person resize even while
    // another client holds the write lease.
    const resized = await session.request("terminal.resize", { id, generation, cols, rows, project_root: options.project });
    if (!resized.ok) { process.stderr.write(`${resized.message}\n`); session.close(); return 1; }
  }

  const colsNow = process.stdout.columns || cols;
  const defaultBanner = options.readOnly
    ? (colsNow < 48
      ? `ro ${id.slice(0, 8)}  ^] or ^C detaches\n`
      : `Attached to ${id} (read-only). Ctrl+] or Ctrl+C detaches.\n`)
    : (colsNow < 48
      ? `${id.slice(0, 8)}  ^] detaches  ^C to shell\n`
      : `Attached to ${id}${exclusive ? " (exclusive: other clients cannot type)" : ""}. Ctrl+] detaches. Ctrl+C goes to the shell.\n`);
  process.stderr.write(options.banner || defaultBanner);
  if (attached.screen?.visible) {
    process.stdout.write(attached.screen.visible.join("\r\n") + "\r\n");
  }

  let serial: Promise<void> = Promise.resolve();
  const enqueue = (work: () => void | Promise<void>) => {
    serial = serial.then(work).catch((error: unknown) => {
      process.stderr.write(`\n[attach output recovery failed: ${error instanceof Error ? error.message : String(error)}]\n`);
      cleanup(1);
    });
  };

  let lastSeq = (decodeCursor(attached.cursor || "")?.nextSeq ?? 1) - 1;
  const fillGap = async (fromSeq: number, toSeq: number) => {
    if (!id || toSeq <= lastSeq) return;
    lastSeq = await replayGap({
      id, generation, fromSeq: Math.max(fromSeq, lastSeq + 1), toSeq,
      read: (cursor) => session.request("terminal.read", { cursor, format: "events", max_bytes: 64 * 1024, max_lines: 2000, project_root: options.project }),
      write: (text) => { process.stdout.write(text); }
    });
  };

  session.onNotification = (note) => {
    if (note.method === "terminal.input_rejected") {
      const message = String(note.params?.message ?? "Input rejected");
      // A full queue is momentary: say the keys were not sent and stay
      // attached. Any other refusal (a lease, an exited shell) ends control.
      if (note.params?.code === "RESOURCE_EXHAUSTED") {
        enqueue(() => { process.stderr.write(`\r\n[input not sent: ${message}]\r\n`); });
      } else {
        enqueue(() => controlLost(message));
      }
      return;
    }
    if (note.method === "terminal.gap") {
      const fromSeq = Number(note.params?.from_seq);
      if (Number.isFinite(fromSeq) && fromSeq > 0) enqueue(() => fillGap(fromSeq, Number(note.params?.to_seq)));
      return;
    }
    if (note.method === "terminal.output" && typeof note.params?.data === "string") {
      const data = note.params.data;
      const seq = Number(note.params.seq);
      enqueue(() => {
        if (seq <= lastSeq) return;
        process.stdout.write(data);
        if (Number.isFinite(seq)) lastSeq = seq;
      });
    }
    if (note.method === "terminal.exit") {
      const code = note.params?.exit_code;
      process.stderr.write(`\n[process exited: ${code ?? "unknown"}${note.params?.exit_signal ? `, signal ${note.params.exit_signal}` : ""}${note.params?.termination_reason ? `, ${note.params.termination_reason}` : ""}${note.params?.output_complete === false ? ", output incomplete" : ""}]\n`);
      enqueue(() => cleanup(typeof code === "number" && code === 0 ? 0 : 1));
    }
  };
  for (const note of buffered) session.onNotification(note);

  process.stdin.setRawMode(true);
  process.stdin.resume();
  process.stdin.setEncoding("utf8");

  let closed = false;
  let pending = "";
  let flushTimer: NodeJS.Timeout | null = null;
  let leaseTimer: NodeJS.Timeout | null = null;
  let resizeTimer: NodeJS.Timeout | null = null;

  const flushInput = () => {
    if (flushTimer) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
    if (!pending || !id) return;
    const text = pending;
    pending = "";
    session.notify("terminal.send", { id, generation, text, submit: false, project_root: options.project });
  };

  const queueInput = (chunk: string) => {
    pending += chunk;
    if (pending.length >= 256) {
      flushInput();
      return;
    }
    if (!flushTimer) flushTimer = setTimeout(flushInput, 16);
  };

  const cleanup = (code: number) => {
    if (closed) return;
    closed = true;
    if (leaseTimer) clearInterval(leaseTimer);
    if (resizeTimer) clearTimeout(resizeTimer);
    flushInput();
    try {
      if (process.stdout.isTTY) process.stdout.write(TERMINAL_MODE_RESET);
    } catch {
      // ignore
    }
    try {
      process.stdin.setRawMode(false);
    } catch {
      // ignore
    }
    session.onClose = null;
    try {
      void session
        .request("terminal.detach", { id }, 2000)
        .catch(() => {})
        .finally(() => {
          session.close();
          process.exit(code);
        });
    } catch {
      session.close();
      process.exit(code);
    }
  };

  const controlLost = (message: string) => {
    if (closed) return;
    pending = ""; // Never replay rejected input at a later prompt.
    process.stderr.write(`\n[control lost: ${message}]\n`);
    cleanup(1);
  };
  if (exclusive) {
    let renewing = false;
    leaseTimer = setInterval(() => {
      if (renewing || closed) return;
      renewing = true;
      void session.request("terminal.lease", { id, generation, ttl_ms: 15000, project_root: options.project }, 4000)
        .then((result) => { if (!result.ok) controlLost(result.message); })
        .catch((error: unknown) => controlLost(String(error)))
        .finally(() => { renewing = false; });
    }, 5000);
  }

  process.stdin.on("data", (chunk: string) => {
    if (closed) return;
    const sep = chunk.indexOf("\u001d");
    if (sep >= 0) {
      if (!options.readOnly && sep > 0) queueInput(chunk.slice(0, sep));
      process.stderr.write("\nDetached.\n");
      cleanup(0);
      return;
    }
    if (options.readOnly) { if (chunk.includes("\u0003")) cleanup(0); return; }
    queueInput(chunk);
  });

  process.stdout.on("resize", () => {
    if (closed || options.readOnly) return;
    if (resizeTimer) clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => {
      resizeTimer = null;
      void session.request("terminal.resize", {
        id,
        generation,
        cols: process.stdout.columns || cols,
        rows: process.stdout.rows || rows,
        project_root: options.project
      }).then((result) => { if (!result.ok) controlLost(result.message); }).catch((error: unknown) => controlLost(String(error)));
    }, 50);
  });

  process.stdout.on("error", () => cleanup(0));
  process.on("SIGINT", () => {
    if (closed) return;
    if (options.readOnly) cleanup(0);
    else {
      flushInput();
      session.notify("terminal.send", {
        id,
        generation,
        text: "\u0003",
        submit: false,
        project_root: options.project
      });
    }
  });
  // Raw mode must be restored on every exit path, not just Ctrl+] and Ctrl+C.
  process.on("SIGTERM", () => cleanup(0));
  process.on("SIGHUP", () => cleanup(0));
  process.on("uncaughtException", (error) => {
    process.stderr.write(`\n[attach crashed: ${error instanceof Error ? error.message : String(error)}]\n`);
    cleanup(1);
  });
  process.on("unhandledRejection", (error) => {
    process.stderr.write(`\n[attach failed: ${error instanceof Error ? error.message : String(error)}]\n`);
    cleanup(1);
  });
  // Daemon restart or pipe error: leave raw mode instead of hanging silently.
  session.onClose = () => {
    process.stderr.write("\n[connection lost]\n");
    cleanup(0);
  };

  return new Promise(() => {
    // Stay open until cleanup() exits.
  });
}
