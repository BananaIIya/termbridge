import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { atomicWriteFileSync, ensurePrivateDir, restrictToCurrentUser } from "../../packages/security/index.js";
import { runDirectory, readSavedRun, runFinished, type CommandRun } from "../../packages/command-runs/index.js";
import { ReasonCode } from "../../packages/protocol/index.js";
import { integrationScript, executionScript, sourceScript } from "../../packages/command-runs/shell.js";
import type { ShellKind } from "../../packages/terminal-core/index.js";

export class CommandRunner {
  readonly directory: string;
  readonly bootstrap: string;
  private readonly nonce = randomUUID();
  private promptSeq = 0;
  private idle = false;
  private active: CommandRun | null = null;
  private submitting = false;
  private closed = false;
  private interruptDeadline = 0;
  private readonly timer: NodeJS.Timeout;
  lastError: string | null = null;
  cwd: string | null = null;

  constructor(private readonly id: string, private readonly generation: number, private readonly shell: ShellKind, private readonly io: {
    write: (text: string) => void;
    seq: () => number;
    changed: (run: CommandRun) => void;
  }) {
    this.directory = runDirectory(id, generation);
    ensurePrivateDir(this.directory);
    const file = path.join(this.directory, shell === "bash" || shell === "zsh" ? "integration.sh" : "integration.ps1");
    atomicWriteFileSync(file, integrationScript(this.directory, this.nonce, shell));
    this.bootstrap = sourceScript(file, shell);
    this.timer = setInterval(() => this.poll(), 75);
    this.timer.unref();
  }

  snapshot() { this.poll(); return { ready: this.idle && !this.active && !this.submitting && !this.closed, cwd: this.cwd, active_run_id: this.active?.run_id ?? null, last_error: this.lastError }; }
  input() { this.poll(); this.idle = false; }

  /**
   * Soft stop (Ctrl+C) arrived. If the tracked command has not written its
   * start marker, the interrupt hit an idle prompt and the run would otherwise
   * stay QUEUED forever, leaking RUN_BUSY. Settle after a short window in case
   * the wrapper still starts and the prompt hook records .done.
   */
  noteSoftStop(): void {
    this.poll();
    this.interruptDeadline = Date.now() + 300;
  }

  async submit(run: CommandRun): Promise<{ ok: boolean; code?: string; message?: string; run?: CommandRun }> {
    const prior = readSavedRun(this.id, this.generation, run.run_id);
    if (prior) return { ok: true, run: prior };
    if (this.closed || this.active || this.submitting) return { ok: false, code: "RUN_BUSY", message: "A command run is already active or the shell is closed" };
    this.submitting = true;
    try {
      const deadline = Date.now() + 4000;
      while (!this.idle && !this.closed && Date.now() < deadline) { this.poll(); await new Promise(resolve => setTimeout(resolve, 50)); }
      if (!this.idle || this.closed) return { ok: false, code: "RUN_NOT_READY", message: "Shell integration has not confirmed an idle prompt. Finish the foreground command or incomplete input before running." };
      const extension = this.shell === "bash" || this.shell === "zsh" ? ".sh" : ".ps1";
      atomicWriteFileSync(path.join(this.directory, `${run.run_id}.command${extension}`), run.command + "\n");
      const wrapper = path.join(this.directory, `${run.run_id}.run${extension}`);
      atomicWriteFileSync(wrapper, executionScript(this.directory, run.run_id, this.shell));
      this.active = { ...run, start_seq: this.io.seq() + 1 };
      try { this.save(this.active); } // Reserve durably before sending anything to the PTY.
      catch (error) {
        this.active = null;
        const message = error instanceof Error ? error.message : String(error);
        const exhausted = /ENOSPC|EDQUOT|ENOMEM|EMFILE|ENFILE|too many open files/i.test(message);
        return { ok: false, code: exhausted ? ReasonCode.RESOURCE_EXHAUSTED : ReasonCode.INVALID_ARGUMENT, message };
      }
      this.idle = false;
      try { this.io.write(sourceScript(wrapper, this.shell)); }
      catch (error) {
        // The write may have reached the shell. Keep its scripts and reservation
        // until a marker or worker exit resolves delivery; never permit a replay.
        this.active = { ...this.active!, status: "UNCERTAIN", reason: error instanceof Error ? error.message : String(error) };
        this.save(this.active);
        return { ok: false, code: "INPUT_UNCONFIRMED", message: "Run delivery is unconfirmed; query this run_id instead of submitting again", run: readSavedRun(this.id, this.generation, run.run_id)! };
      }
      return { ok: true, run: this.active! };
    } finally { this.submitting = false; }
  }

  finish(code: number | null, status: "COMPLETED" | "INTERRUPTED" | "UNCERTAIN", reason: string): void {
    this.poll();
    if (!this.active) return;
    // No completion marker means the shell's final cwd was not observed.
    const result = { ...this.active, status, ended_at: Date.now(), exit_code: code, reason, cwd_end: null, end_seq: this.io.seq() };
    this.save(result);
    this.active = null;
  }

  close(code: number | null, interrupted: boolean): void {
    this.closed = true;
    clearInterval(this.timer);
    this.finish(code, interrupted ? "INTERRUPTED" : "COMPLETED", interrupted ? "worker_stopped" : "shell_exit");
  }

  private marker(name: string): { value: number; cwd: string; timestamp: number } | null {
    try {
      const file = path.join(this.directory, name), stat = fs.statSync(file);
      restrictToCurrentUser(file, "file");
      if (stat.size > 64 * 1024) return null;
      const text = fs.readFileSync(file, "utf8"), suffix = `\n${this.nonce}\n`;
      if (!text.endsWith(suffix)) return null;
      const first = text.indexOf("\n"), value = Number(text.slice(0, first));
      if (first < 1 || !Number.isSafeInteger(value)) return null;
      return { value, cwd: text.slice(first + 1, -suffix.length), timestamp: Math.round(stat.mtimeMs) };
    } catch { return null; }
  }

  private poll(): void {
    try {
      const ready = this.marker("ready");
      if (ready && ready.value > this.promptSeq) { this.promptSeq = ready.value; this.idle = true; this.cwd = ready.cwd; }
      if (!this.active) return;
      const started = this.marker(`${this.active.run_id}.start`);
      if (started && ["QUEUED", "UNCERTAIN"].includes(this.active.status)) {
        this.active = { ...this.active, status: "RUNNING", started_at: started.timestamp, cwd_start: started.cwd };
        this.interruptDeadline = 0;
        this.save(this.active);
      }
      const done = this.marker(`${this.active.run_id}.done`);
      if (done) {
        const result: CommandRun = { ...this.active, status: "COMPLETED", ended_at: done.timestamp, exit_code: done.value, reason: "command_exit", cwd_end: done.cwd, end_seq: this.io.seq() };
        this.save(result);
        this.cwd = done.cwd;
        this.active = null;
        this.interruptDeadline = 0;
        return;
      }
      if (this.interruptDeadline > 0 && Date.now() >= this.interruptDeadline) {
        if (this.submitting && !started) return;
        if (["QUEUED", "UNCERTAIN"].includes(this.active.status) && !started) {
          this.interruptDeadline = 0;
          this.finish(130, "INTERRUPTED", "soft_stop_before_start");
          return;
        }
        this.interruptDeadline = 0;
      }
    } catch (error) { this.lastError = error instanceof Error ? error.message : String(error); }
  }

  private save(run: CommandRun): void {
    try {
      atomicWriteFileSync(path.join(this.directory, `${run.run_id}.json`), JSON.stringify(run) + "\n");
    } catch (error) {
      this.lastError = error instanceof Error ? error.message : String(error);
      // Daemon sqlite still needs the in-memory status; a stale QUEUED sidecar
      // must not be the only copy of a command that already ran.
      this.io.changed(run);
      throw error;
    }
    this.io.changed(run);
    if (runFinished(run)) {
      // Keep result metadata, remove executable copies of the command.
      for (const suffix of [".command.sh", ".command.ps1", ".run.sh", ".run.ps1", ".start", ".done"]) {
        try { fs.unlinkSync(path.join(this.directory, run.run_id + suffix)); } catch { /* already absent */ }
      }
    }
  }
}
