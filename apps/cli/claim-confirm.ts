import readline from "node:readline/promises";
import { escapeForDisplay, hasUnsafeDisplayChars } from "../../packages/protocol/display-safety.js";

/**
 * A claim that starts a command asks first, on a terminal. The pasted line
 * already shows the command, but someone told "paste this so I can see your
 * terminal" may not read it; the question makes them.
 */
export async function confirmClaimCommand(command: string, cwd: string, io: { input: NodeJS.ReadStream; output: NodeJS.WriteStream } = { input: process.stdin, output: process.stdout }): Promise<boolean> {
  if (!io.input.isTTY || !io.output.isTTY) {
    io.output.write("This claim starts a command, so it must be confirmed in an interactive terminal.\n");
    return false;
  }
  // Escape anything that could hide or reorder what is shown, and refuse it:
  // the daemon never prepares such a command, so a pasted one was altered.
  if (hasUnsafeDisplayChars(command)) {
    io.output.write(`\nThis claim's command contains control or bidirectional formatting characters, which can make it look like something else:\n\n  ${escapeForDisplay(command)}\n\nNot running it.\n`);
    return false;
  }
  io.output.write(`\nThis claim starts a new managed shell here and runs:\n\n  ${escapeForDisplay(command)}\n\nin ${escapeForDisplay(cwd)}, as you, outside any sandbox.\n`);
  const prompt = readline.createInterface({ input: io.input, output: io.output });
  try {
    const answer = (await prompt.question("Run it? [y/N] ")).trim().toLowerCase();
    return answer === "y" || answer === "yes";
  } finally {
    prompt.close();
  }
}
