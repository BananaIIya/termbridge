import http from "node:http";

import { DaemonClient } from "../../packages/ipc-client/index.js";
import { PRODUCT_VERSION } from "../../packages/protocol/index.js";
import { statusPage } from "./ui-page.js";

export async function runUi(port: number, project = process.cwd()): Promise<void> {
  const client = new DaemonClient();
  await client.ensureDaemon();

  const server = http.createServer((req, res) => {
    void handle(req, res);
  });

  async function handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const remote = req.socket.remoteAddress || "";
    if (remote !== "127.0.0.1" && remote !== "::1" && remote !== "::ffff:127.0.0.1") {
      res.writeHead(403, { "content-type": "text/plain; charset=utf-8" });
      res.end("localhost only");
      return;
    }
    if (!isLocalUiRequest(req.headers, port)) {
      res.writeHead(403); res.end("invalid host or origin"); return;
    }
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Content-Security-Policy", "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; connect-src 'self'; frame-ancestors 'none'");
    if (req.method !== "GET") {
      res.writeHead(405);
      res.end();
      return;
    }
    const parsedUrl = new URL(req.url || "/", `http://127.0.0.1:${port}`);
    const url = parsedUrl.pathname;
    const routes: Record<string, string> = { "/status.json": "ui.status", "/diagnostics.json": "terminal.diagnostics", "/events.json": "terminal.events", "/history.json": "terminal.history", "/history-read.json": "terminal.history_read", "/history-search.json": "terminal.history_search" };
    if (routes[url]) {
      try {
        const params = Object.fromEntries(["id", "generation", "cursor", "query"].flatMap(key => parsedUrl.searchParams.has(key) ? [[key, parsedUrl.searchParams.get(key)!]] : []));
        const status = await client.request(routes[url]!, { ...params, project_root: project, bundle: url === "/diagnostics.json", timeout_ms: 0 }, 15000);
        res.writeHead(200, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
        res.end(JSON.stringify(status));
      } catch (error) {
        res.writeHead(502, { "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: false, message: error instanceof Error ? error.message : String(error) }));
      }
      return;
    }
    if (url !== "/" && url !== "/index.html") {
      res.writeHead(404);
      res.end("not found");
      return;
    }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
    res.end(statusPage());
  }

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => resolve());
  });
  process.stdout.write(`TermBridge UI ${PRODUCT_VERSION} http://127.0.0.1:${port}/\n`);

  const stop = () => {
    server.close();
    process.exit(0);
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}

export function isLocalUiRequest(headers: http.IncomingHttpHeaders, port: number): boolean {
  const hosts = [`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`];
  if (!headers.host || !hosts.includes(headers.host)) return false;
  if (headers.origin && headers.origin !== `http://${headers.host}`) return false;
  return headers["sec-fetch-site"] !== "cross-site";
}
