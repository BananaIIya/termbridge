import fs from "node:fs";
import path from "node:path";

/**
 * Prefer a PATH/Homebrew-stable node over process.execPath, which Node resolves
 * into a Cellar version directory that disappears on `brew upgrade node`.
 */
export function resolveStableNodePath(): string {
  const exec = process.execPath;
  if (process.platform === "win32") return exec;
  const cellar = /\/(?:opt\/homebrew|usr\/local)\/Cellar\/node\/[^/]+\/bin\/node$/.exec(exec);
  if (cellar) {
    const prefixes = exec.startsWith("/opt/homebrew/")
      ? ["/opt/homebrew/opt/node/bin/node", "/opt/homebrew/bin/node"]
      : ["/usr/local/opt/node/bin/node", "/usr/local/bin/node"];
    for (const candidate of prefixes) {
      if (fs.existsSync(candidate)) return candidate;
    }
  }
  const argv0 = process.argv[0];
  if (argv0 && path.isAbsolute(argv0) && !argv0.includes("/Cellar/") && fs.existsSync(argv0)) {
    return argv0;
  }
  for (const candidate of ["/opt/homebrew/opt/node/bin/node", "/opt/homebrew/bin/node", "/usr/local/opt/node/bin/node", "/usr/local/bin/node"]) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return exec;
}

export function unixNodeResolverPreamble(): string {
  return `resolve_node() {
  if [ -n "$TERMBRIDGE_NODE" ] && [ -x "$TERMBRIDGE_NODE" ]; then
    printf %s "$TERMBRIDGE_NODE"
    return
  fi
  for c in /opt/homebrew/opt/node/bin/node /usr/local/opt/node/bin/node /opt/homebrew/bin/node /usr/local/bin/node; do
    if [ -x "$c" ]; then
      printf %s "$c"
      return
    fi
  done
  command -v node
}
NODE=$(resolve_node) || { echo "termbridge: node not found" >&2; exit 127; }
`;
}

export function sanitizedLaunchPath(nodePath = resolveStableNodePath()): string {
  const extras = [path.dirname(nodePath)];
  const allow = [
    ...extras,
    "/opt/homebrew/bin",
    "/opt/homebrew/sbin",
    "/usr/local/bin",
    "/usr/local/sbin",
    "/usr/bin",
    "/bin",
    "/usr/sbin",
    "/sbin"
  ];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const dir of allow) {
    if (!dir || seen.has(dir)) continue;
    seen.add(dir);
    out.push(dir);
  }
  return out.join(":") || "/usr/bin:/bin:/usr/sbin:/sbin";
}
