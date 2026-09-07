import http from "node:http";

import { DaemonClient } from "../../packages/ipc-client/index.js";
import { PRODUCT_VERSION } from "../../packages/protocol/index.js";

export async function runUi(port: number): Promise<void> {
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
    res.setHeader("Content-Security-Policy", "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'");
    if (req.method !== "GET") {
      res.writeHead(405);
      res.end();
      return;
    }
    const url = req.url || "/";
    if (url === "/status.json") {
      try {
        const status = await client.request("ui.status", {}, 8000);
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

function statusPage(): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8"/>
  <title>TermBridge</title>
  <style>
    :root { color-scheme: dark; }
    body { font: 14px/1.45 ui-sans-serif, system-ui, sans-serif; margin: 24px; background: #111; color: #eee; }
    h1 { font-size: 18px; margin: 0 0 8px; }
    .meta, td, th { color: #ccc; }
    table { border-collapse: collapse; width: 100%; margin-top: 16px; }
    th, td { text-align: left; padding: 6px 8px; border-bottom: 1px solid #333; vertical-align: top; }
    .ok { color: #8fd19e; }
    .bad { color: #f0a0a0; }
    code { font-family: ui-monospace, Consolas, monospace; }
  </style>
</head>
<body>
  <h1>TermBridge</h1>
  <div class="meta" id="meta">loading…</div>
  <table>
    <thead>
      <tr><th>Name</th><th>Status</th><th>Gen</th><th>Reachable</th><th>Worker</th><th>Lease</th><th>Id</th></tr>
    </thead>
    <tbody id="rows"></tbody>
  </table>
  <script>
    async function refresh() {
      const res = await fetch("/status.json");
      const data = await res.json();
      const daemon = data.daemon || {};
      const meta = document.getElementById("meta");
      meta.innerHTML = [
        "pid " + (daemon.pid ?? "?"),
        "independent " + String(daemon.independent),
        "live " + ((daemon.live_terminals || []).length)
      ].join(" · ");
      const rows = document.getElementById("rows");
      rows.innerHTML = "";
      for (const t of data.terminals || []) {
        const tr = document.createElement("tr");
        const lease = t.lease ? t.lease.holder : "";
        tr.innerHTML = [
          esc(t.name),
          esc(t.status),
          esc(t.generation),
          t.reachable ? '<span class="ok">yes</span>' : '<span class="bad">no</span>',
          esc(t.worker_pid ?? ""),
          esc(lease),
          "<code>" + esc(t.id) + "</code>"
        ].map((cell) => "<td>" + cell + "</td>").join("");
        rows.appendChild(tr);
      }
      if (!(data.terminals || []).length) {
        rows.innerHTML = '<tr><td colspan="7">No terminals</td></tr>';
      }
    }
    function esc(value) {
      return String(value ?? "").replace(/[&<>"]/g, (ch) => ({
        "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;"
      }[ch]));
    }
    refresh();
    setInterval(refresh, 2000);
  </script>
</body>
</html>`;
}
