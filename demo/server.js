// Minimal proxy server: fetches data from an upstream API (keeping the API key
// server-side), caches it briefly, and serves it to a static HTML dashboard.
// Zero dependencies — needs Node 18+ (built-in fetch).

const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");

const PORT = process.env.PORT || 3000;

// ---- Configuration (set these as env vars on Render) -----------------------
const UPSTREAM_URL =
  process.env.UPSTREAM_URL || "https://api.coinlore.net/api/tickers/?start=0&limit=10";
const UPSTREAM_API_KEY = process.env.UPSTREAM_API_KEY || "";
const UPSTREAM_AUTH_HEADER = process.env.UPSTREAM_AUTH_HEADER || "Authorization";
const UPSTREAM_AUTH_PREFIX = process.env.UPSTREAM_AUTH_PREFIX ?? "Bearer "; // set "" for raw keys
const DATA_PATH = process.env.DATA_PATH ?? "data"; // dot path to the array inside the JSON; "" = root
const CACHE_TTL_MS = Number(process.env.CACHE_TTL_SECONDS || 30) * 1000;
const TITLE = process.env.DASHBOARD_TITLE || "API Dashboard";

const PUBLIC_DIR = path.join(__dirname, "public");
const MIME = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css" };

let cache = { at: 0, body: null };

function pick(obj, dotPath) {
  if (!dotPath) return obj;
  return dotPath.split(".").reduce((o, k) => (o == null ? o : o[k]), obj);
}

async function getData() {
  if (cache.body && Date.now() - cache.at < CACHE_TTL_MS) return { ...cache.body, cached: true };

  const headers = { Accept: "application/json" };
  if (UPSTREAM_API_KEY) headers[UPSTREAM_AUTH_HEADER] = UPSTREAM_AUTH_PREFIX + UPSTREAM_API_KEY;

  const res = await fetch(UPSTREAM_URL, { headers, signal: AbortSignal.timeout(10_000) });
  if (!res.ok) throw new Error(`Upstream responded ${res.status}`);
  const json = await res.json();

  const body = { fetchedAt: new Date().toISOString(), data: pick(json, DATA_PATH) };
  cache = { at: Date.now(), body };
  return { ...body, cached: false };
}

function sendJson(res, status, obj) {
  res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  res.end(JSON.stringify(obj));
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://localhost");

  if (url.pathname === "/healthz") return sendJson(res, 200, { ok: true });

  if (url.pathname === "/api/config") return sendJson(res, 200, { title: TITLE });

  if (url.pathname === "/api/data") {
    try {
      return sendJson(res, 200, await getData());
    } catch (err) {
      console.error("Upstream error:", err.message);
      // Serve stale data if we have it, rather than failing the dashboard.
      if (cache.body) return sendJson(res, 200, { ...cache.body, cached: true, stale: true });
      return sendJson(res, 502, { error: "Could not reach upstream API" });
    }
  }

  // Static files
  const rel = url.pathname === "/" ? "index.html" : url.pathname.slice(1);
  const file = path.join(PUBLIC_DIR, rel);
  if (!file.startsWith(PUBLIC_DIR) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
    res.writeHead(404);
    return res.end("Not found");
  }
  res.writeHead(200, { "Content-Type": MIME[path.extname(file)] || "application/octet-stream" });
  fs.createReadStream(file).pipe(res);
});

server.listen(PORT, () => console.log(`Listening on :${PORT} → proxying ${UPSTREAM_URL}`));
