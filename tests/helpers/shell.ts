import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { quotePosixArg } from "../../packages/platform/index.js";

// Keep the user's interactive zsh customizations out of automated PTY tests.
// spawnManagedPty strips a host ZDOTDIR unless TERMBRIDGE_ZDOTDIR is set (or
// ZDOTDIR lives under TERMBRIDGE_HOME). Setting only ZDOTDIR in tmp therefore
// does nothing: workers start with the user's real startup files.
if (process.platform !== "win32") {
  const zdotdir = fs.mkdtempSync(path.join(os.tmpdir(), "tb-zsh-test-"));
  process.env.ZDOTDIR = zdotdir;
  process.env.TERMBRIDGE_ZDOTDIR = zdotdir;
  process.on("exit", () => fs.rmSync(zdotdir, { recursive: true, force: true }));
}

export function outputCommand(text: string): string {
  return process.platform === "win32"
    ? `Write-Output '${text.replace(/'/g, "''")}'`
    : `printf '%s\\n' ${quotePosixArg(text)}`;
}

/** The output marker never appears literally in the echoed command. */
export function joinedOutput(left: string, right: string): string {
  return process.platform === "win32"
    ? `Write-Output ('${left}' + '${right}')`
    : `printf '%s%s\\n' ${quotePosixArg(left)} ${quotePosixArg(right)}`;
}
