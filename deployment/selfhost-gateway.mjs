import { createHmac } from "node:crypto";
import { createServer } from "node:http";
import { isIP } from "node:net";
import { pathToFileURL } from "node:url";
import { readFileSync } from "node:fs";
import maxmind from "maxmind";
import { languageForCountry } from "../api/locale.js";

const routePattern = /^\/api\/(?:health|(?:admin|onboarding)\/[a-zA-Z0-9/-]+|receipt\/[a-f0-9]{64})$/;
const loopback = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);
const forwardedHeaders = [
  "origin",
  "cookie",
  "authorization",
  "x-csrf-token",
  "content-type",
];
const responseHeaders = [
  "content-type",
  "retry-after",
  "x-ratelimit-limit",
  "x-ratelimit-remaining",
  "x-ratelimit-reset",
];

export function createGateway({ secret, backend, countryLookup }) {
  if (typeof secret !== "string" || secret.length < 32)
    throw new Error("A relay secret of at least 32 characters is required");
  if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(backend))
    throw new Error("Backend must be bound to IPv4 loopback");
  return createServer((req, res) => {
    const handle = async () => {
    const fail = (status, error) => {
      res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(JSON.stringify({ error }));
    };
    // Caddy overwrites this header with its actual peer address. The gateway
    // itself is loopback-only and refuses any request from outside that socket.
    const ip = req.headers["x-cardea-client-ip"];
    if (!loopback.has(req.socket.remoteAddress) || typeof ip !== "string" || !isIP(ip))
      return fail(403, "Trusted gateway required");
    if (req.headers.host !== "cardea.website")
      return fail(403, "Unexpected host");
    if (req.method !== "GET" && req.method !== "HEAD" && req.method !== "POST")
      return fail(405, "Method not allowed");
    const target = new URL(req.url ?? "/", "http://localhost");
    if (target.search || target.hash) return fail(400, "Query not supported");
    const path = target.pathname;
    res.setHeader("cache-control", "private, no-store");
    if (path === "/api/locale") {
      if (req.method !== "GET" && req.method !== "HEAD")
        return fail(405, "Method not allowed");
      let country = null;
      try { country = countryLookup(ip); } catch {}
      res.setHeader("content-type", "application/json");
      return res.end(req.method === "HEAD" ? undefined : JSON.stringify({ language: languageForCountry(country) }));
    }
    if (!routePattern.test(path)) return fail(404, "Not found");
    let body;
    if (req.method === "POST") {
      const chunks = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > 32000) return fail(413, "Request too large");
        chunks.push(chunk);
      }
      body = Buffer.concat(chunks);
    }
    const time = String(Math.floor(Date.now() / 1000));
    const headers = {
      "x-cardea-ip": ip,
      "x-cardea-time": time,
      "x-cardea-signature": createHmac("sha256", secret)
        .update(JSON.stringify([req.method, path, ip, time]))
        .digest("hex"),
    };
    for (const name of forwardedHeaders)
      if (typeof req.headers[name] === "string") headers[name] = req.headers[name];
    try {
      const upstream = await fetch(backend + path, {
        method: req.method,
        headers,
        body,
        redirect: "error",
        signal: AbortSignal.timeout(25000),
      });
      for (const name of responseHeaders)
        if (upstream.headers.has(name)) res.setHeader(name, upstream.headers.get(name));
      if (req.method === "GET" && /^\/api\/onboarding\/widget\/[0-9a-f-]{36}$/.test(path))
        res.setHeader("access-control-allow-origin", "*");
      const cookies = upstream.headers.getSetCookie();
      if (cookies.length) res.setHeader("set-cookie", cookies);
      res.statusCode = upstream.status;
      res.end(req.method === "HEAD" ? undefined : Buffer.from(await upstream.arrayBuffer()));
    } catch {
      fail(503, "Request could not be completed. Check its status before retrying.");
    }
    };
    void handle().catch(() => {
      if (res.headersSent) res.destroy();
      else {
        res.writeHead(503, { "content-type": "application/json", "cache-control": "no-store" });
        res.end(JSON.stringify({ error: "Request could not be completed. Check its status before retrying." }));
      }
    });
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const secretFile = process.env.CARDEA_RELAY_SECRET_FILE;
  if (!secretFile) throw new Error("CARDEA_RELAY_SECRET_FILE is required");
  const secret = readFileSync(secretFile, "utf8").trim();
  const db = process.env.CARDEA_GEOIP_DB;
  if (!db) throw new Error("CARDEA_GEOIP_DB is required");
  const reader = await maxmind.open(db);
  const gateway = createGateway({
    secret,
    backend: "http://127.0.0.1:4322",
    countryLookup: (ip) => reader.get(ip)?.country?.iso_code ?? null,
  });
  gateway.listen(4323, "127.0.0.1");
}
