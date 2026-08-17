import { IpcSession } from "../../packages/ipc-client/index.js";
import { encodeCursor } from "../../packages/protocol/index.js";

export type AttachOptions = {
  project: string;
  id?: string;
  name?: string;
  create: boolean;
  readOnly: boolean;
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
  await session.request("terminal.resize", {
    id,
    generation,
    cols,
    rows,
    project_root: options.project
  });
  const attached = await session.request<{ screen?: { visible?: string[] } }>("terminal.attach", {
    id,
    generation,
    project_root: options.project
  });
  if (!attached.ok) {
    process.stderr.write(`${attached.message}\n`);
    session.close();
    return 1;
  }

  process.stderr.write(options.banner || `Attached to ${id}. Ctrl+] detaches. Ctrl+C goes to the shell.\n`);
  if (attached.screen?.visible) {
    process.stdout.write(attached.screen.visible.join("\r\n") + "\r\n");
  }

  let serial: Promise<void> = Promise.resolve();
  const enqueue = (work: () => void | Promise<void>) => {
    serial = serial.then(work).catch(() => {});
  };

  const fillGap = async (fromSeq: number) => {
    if (!id) return;
    const result = await session.request<{ content?: string }>("terminal.read", {
      cursor: encodeCursor({ terminalId: id, generation, nextSeq: fromSeq }),
      format: "ansi",
      project_root: options.project
    });
    if (result.ok && result.content) process.stdout.write(result.content);
  };

  session.onNotification = (note) => {
    if (note.method === "terminal.gap") {
      const fromSeq = Number(note.params?.from_seq);
      if (Number.isFinite(fromSeq) && fromSeq > 0) enqueue(() => fillGap(fromSeq));
      return;
    }
    if (note.method === "terminal.output" && typeof note.params?.data === "string") {
      const data = note.params.data;
      enqueue(() => {
        process.stdout.write(data);
      });
    }
    if (note.method === "terminal.exit") {
      process.stderr.write(`\n[process exited ${note.params?.exit_code ?? ""}]\n`);
      cleanup(0);
    }
  };

  process.stdin.setRawMode(true);
  process.stdin.resume();
  process.stdin.setEncoding("utf8");

  let closed = false;
  let pending = "";
  let flushTimer: NodeJS.Timeout | null = null;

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
    flushInput();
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

  process.stdin.on("data", (chunk: string) => {
    if (chunk === "\u001d") {
      process.stderr.write("\nDetached.\n");
      cleanup(0);
      return;
    }
    if (options.readOnly) return;
    queueInput(chunk);
  });

  process.stdout.on("resize", () => {
    void session.request("terminal.resize", {
      id,
      generation,
      cols: process.stdout.columns || cols,
      rows: process.stdout.rows || rows,
      project_root: options.project
    });
  });

  process.stdout.on("error", () => cleanup(0));
  process.on("SIGINT", () => {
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
  process.on("uncaughtException", () => cleanup(1));
  process.on("unhandledRejection", () => cleanup(1));
  // Daemon restart or pipe error: leave raw mode instead of hanging silently.
  session.onClose = () => {
    process.stderr.write("\n[connection lost]\n");
    cleanup(0);
  };

  return new Promise(() => {
    // Stay open until cleanup() exits.
  });
}
