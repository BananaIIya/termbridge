/** Quote one literal argument for POSIX shells, including paths with spaces or $. */
export function quotePosixArg(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export const LAUNCH_AGENT_LABEL = "io.termbridge.daemon";
