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

/** Matches package.json `engines.node`; a unit test keeps the two equal. */
export const MIN_NODE_VERSION = "22.13.0";

/**
 * The wrapper runs the node that ran install while that binary still exists,
 * then the Homebrew / /usr/local links, then PATH. TERMBRIDGE_NODE, when set,
 * is an explicit override and wins. Whatever it picks must meet engines.node,
 * or the wrapper stops with a clear message rather than a syntax error deep in
 * the bundle.
 */
export function unixNodeResolverPreamble(installNode: string = process.execPath): string {
  const [major, minor] = MIN_NODE_VERSION.split(".");
  const quote = (value: string) => `'${value.replace(/'/g, "'\\''")}'`;
  return `resolve_node() {
  if [ -n "$TERMBRIDGE_NODE" ] && [ -x "$TERMBRIDGE_NODE" ]; then
    printf %s "$TERMBRIDGE_NODE"
    return
  fi
  for c in ${quote(installNode)} /opt/homebrew/opt/node/bin/node /usr/local/opt/node/bin/node /opt/homebrew/bin/node /usr/local/bin/node; do
    if [ -f "$c" ] && [ -x "$c" ]; then
      printf %s "$c"
      return
    fi
  done
  command -v node
}
NODE=$(resolve_node) || { echo "termbridge: node not found" >&2; exit 127; }
NODE_VERSION=$("$NODE" --version 2>/dev/null) || NODE_VERSION=
NODE_MAJOR=\${NODE_VERSION#v}
NODE_MINOR=\${NODE_MAJOR#*.}
NODE_MAJOR=\${NODE_MAJOR%%.*}
NODE_MINOR=\${NODE_MINOR%%.*}
case "$NODE_MAJOR.$NODE_MINOR" in
  *[!0-9.]*|.*|*.) NODE_MAJOR=0 NODE_MINOR=0 ;;
esac
if [ "$NODE_MAJOR" -lt ${major} ] || { [ "$NODE_MAJOR" -eq ${major} ] && [ "$NODE_MINOR" -lt ${minor} ]; }; then
  echo "termbridge: Node.js \${NODE_VERSION:-(unknown version)} at $NODE is too old; TermBridge needs Node.js ${MIN_NODE_VERSION} or newer. Upgrade Node, or set TERMBRIDGE_NODE to a newer node." >&2
  exit 1
fi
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
