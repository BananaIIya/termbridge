import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { quotePosixArg } from "../../packages/platform/index.js";

// Keep the user's interactive zsh customizations out of automated PTY tests.
if (process.platform !== "win32") {
  process.env.ZDOTDIR = fs.mkdtempSync(path.join(os.tmpdir(), "tb-zsh-test-"));
  process.on("exit", () => fs.rmSync(process.env.ZDOTDIR!, { recursive: true, force: true }));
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
