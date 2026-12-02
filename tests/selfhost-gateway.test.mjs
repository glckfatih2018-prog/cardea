import assert from "node:assert/strict";
import { createServer, request } from "node:http";
import { test } from "node:test";
import { relayIdentity } from "../src/relay-auth.ts";
import { createGateway } from "../deployment/selfhost-gateway.mjs";

test("self-hosted gateway attests client IP, preserves API response, and selects country language", async () => {
  const secret = "s".repeat(64);
  const backend = createServer((req, res) => {
    const identity = relayIdentity(req.method, req.url, req.headers, req.socket.remoteAddress, secret);
    res.setHeader("content-type", "application/json");
    res.setHeader("set-cookie", "cardea_session=example; Secure; HttpOnly; SameSite=Strict");
    res.end(JSON.stringify({ identity, path: req.url, origin: req.headers.origin }));
  });
  await new Promise((resolve) => backend.listen(0, "127.0.0.1", resolve));
  const gateway = createGateway({
    secret,
    backend: `http://127.0.0.1:${backend.address().port}`,
    countryLookup: () => "TR",
  });
  await new Promise((resolve) => gateway.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${gateway.address().port}`;
  const headers = { host: "cardea.website", "x-cardea-client-ip": "198.51.100.9" };
  const get = (path, requestHeaders) => new Promise((resolve, reject) => {
    const req = request(url + path, { headers: requestHeaders }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: JSON.parse(Buffer.concat(chunks).toString()) }));
    });
    req.on("error", reject);
    req.end();
  });
  try {
    const locale = await get("/api/locale", headers);
    assert.deepEqual(locale.body, { language: "tr" });
    const api = await get("/api/onboarding/network", { ...headers, origin: "https://cardea.website" });
    assert.deepEqual(api.body, {
      identity: "198.51.100.9",
      path: "/api/onboarding/network",
      origin: "https://cardea.website",
    });
    assert.match(api.headers["set-cookie"][0], /Secure; HttpOnly/);
    assert.equal((await get("/api/health", { ...headers, host: "evil.example" })).status, 403);
    assert.equal((await get("/api/health", { host: "cardea.website" })).status, 403);
    assert.equal((await get("/api/health?foo=1", headers)).status, 400);
    assert.equal((await get("/api/../admin/login", headers)).status, 404);
  } finally {
    gateway.close();
    backend.close();
  }
});
