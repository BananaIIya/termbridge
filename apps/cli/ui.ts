import http from "node:http";
import { randomBytes, timingSafeEqual } from "node:crypto";

import { DaemonClient } from "../../packages/ipc-client/index.js";
import { PRODUCT_VERSION } from "../../packages/protocol/index.js";
import { statusPage } from "./ui-page.js";
import { recordDiagnostic, recordThrottled } from "../../packages/diagnostics/index.js";

export async function runUi(port: number, project = process.cwd()): Promise<void> {
  const client = new DaemonClient();
  await client.ensureDaemon();
  // Loopback is reachable by every local account and process, so the page
  // shows nothing without the key printed below (then a cookie).
  const key = randomBytes(24).toString("hex");

  const server = http.createServer((req, res) => {
    void handle(req, res);
  });

  async function handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const remote = req.socket.remoteAddress || "";
    if (remote !== "127.0.0.1" && remote !== "::1" && remote !== "::ffff:127.0.0.1") {
      recordThrottled("ui_access:remote", 5000, "ui_access", { outcome: "denied_remote" });
      res.writeHead(403, { "content-type": "text/plain; charset=utf-8" });
      res.end("localhost only");
      return;
    }
    if (!isLocalUiRequest(req.headers, port)) {
      recordThrottled("ui_access:host", 5000, "ui_access", { outcome: "denied_host_or_origin" });
      res.writeHead(403); res.end("invalid host or origin"); return;
    }
    const access = uiAccess(req, key, port);
    if (access === "deny") {
      recordThrottled("ui_access:key", 5000, "ui_access", { outcome: "denied_no_key" });
      res.writeHead(401, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" });
      res.end("Open the link that `termbridge ui` printed.");
      return;
    }
    if (access === "grant") {
      recordDiagnostic("ui_access", { outcome: "granted" });
      // Trade the key in the URL for a cookie and drop it from the address bar.
      res.writeHead(303, { "set-cookie": `${uiCookieName(port)}=${key}; HttpOnly; SameSite=Strict; Path=/`, location: "/", "cache-control": "no-store" });
      res.end();
      return;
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
        recordThrottled(`ui_access:proxy:${url}`, 5000, "ui_access", { outcome: "proxy_failed", route: url });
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
  process.stdout.write(`TermBridge UI ${PRODUCT_VERSION} http://127.0.0.1:${port}/?k=${key}\nThe key is needed to open the page; do not share the link.\n`);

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

export const uiCookieName = (port: number) => `tb_ui_${port}`;

function sameSecret(candidate: string | null | undefined, key: string): boolean {
  if (!candidate) return false;
  const a = Buffer.from(candidate), b = Buffer.from(key);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** ok: the cookie matches. grant: the key is in the query (first visit). */
export function uiAccess(req: Pick<http.IncomingMessage, "headers" | "url">, key: string, port: number): "ok" | "grant" | "deny" {
  const name = uiCookieName(port);
  const cookie = (req.headers.cookie ?? "").split(";").map(part => part.trim().split("=")).find(([cookieName]) => cookieName === name)?.[1];
  if (sameSecret(cookie, key)) return "ok";
  const query = new URL(req.url || "/", "http://127.0.0.1").searchParams.get("k");
  return sameSecret(query, key) ? "grant" : "deny";
}
