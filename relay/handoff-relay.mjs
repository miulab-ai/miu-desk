#!/usr/bin/env node
// The meeting point for a hand-off: the Mac that shows a window (the host) and the owner's
// browser (the guest) both connect out to this process, and it passes sealed messages between
// them. It cannot read them: the key is in the part of the link after #, which browsers keep
// to themselves.
//
//   GET  /h/<id>                 the page
//   POST /h/<id>/frame           host (X-Host-Key): the newest picture, sealed       -> {watching}
//   GET  /h/<id>/frame?after=N&c=<guest>   guest: waits for a picture newer than N   -> bytes, X-Seq
//   POST /h/<id>/event?c=<guest> guest: one sealed input event
//   GET  /h/<id>/events          host (X-Host-Key): waits for input events           -> {events: [base64]}
//   POST /h/<id>/end             host (X-Host-Key): the hand-off is over
//
// Plain HTTP with long polls, no WebSocket: it passes through any proxy and needs no packages.
// A session exists from the host's first request until it ends or goes quiet. The first browser
// to open the link is the only one served.
import http from "node:http";
import crypto from "node:crypto";
import fs from "node:fs";

const PORT = Number(process.env.PORT ?? 8791);
const BIND = process.env.BIND ?? "127.0.0.1";
const PAGE = fs.readFileSync(new URL("./page.html", import.meta.url));
const ID = /^[A-Za-z0-9_-]{20,64}$/;
const MAX_FRAME = 3 << 20, MAX_EVENT = 16 << 10, MAX_QUEUE = 200;
const POLL_MS = 25_000, QUIET_MS = 5 * 60_000, LIFE_MS = 30 * 60_000;

const sessions = new Map();
const sha = (s) => crypto.createHash("sha256").update(String(s)).digest("hex");

function body(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (d) => { size += d.length; if (size > limit) { reject(new Error("too large")); req.destroy(); } else chunks.push(d); });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

const send = (res, code, data, headers = {}) => {
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(data === undefined ? "" : typeof data === "string" ? data : JSON.stringify(data));
  res.writeHead(code, { "content-length": buf.length, "cache-control": "no-store", ...(Buffer.isBuffer(data) ? { "content-type": "application/octet-stream" } : typeof data === "string" ? {} : { "content-type": "application/json" }), ...headers });
  res.end(buf);
};

function end(id, s) {
  s.ended = true;
  for (const w of s.frameWaiters.splice(0)) w(null);
  for (const w of s.eventWaiters.splice(0)) w();
  setTimeout(() => sessions.delete(id), 60_000).unref();
}

setInterval(() => {
  const now = Date.now();
  for (const [id, s] of sessions) if (!s.ended && (now - s.touched > QUIET_MS || now - s.created > LIFE_MS)) end(id, s);
}, 15_000).unref();

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, "http://x");
    const m = url.pathname.match(/^\/h\/([^/]+)(?:\/(frame|event|events|end))?$/);
    if (!m || !ID.test(m[1])) return send(res, 404, "not found");
    const [, id, what] = m;

    if (!what) {
      if (req.method !== "GET") return send(res, 405, "");
      return send(res, 200, PAGE, { "content-type": "text/html; charset=utf-8", "referrer-policy": "no-referrer", "x-frame-options": "DENY", "content-security-policy": "default-src 'self' 'unsafe-inline' blob:; img-src blob:" });
    }

    let s = sessions.get(id);
    const hostKey = req.headers["x-host-key"];
    if (hostKey !== undefined) {
      // The host's side. Its first request opens the session and fixes the key.
      if (!s) {
        if (what !== "frame") return send(res, 404, { error: "no such hand-off" });
        s = { hostKey: sha(hostKey), frame: null, seq: 0, frameWaiters: [], events: [], eventWaiters: [], guest: null, guestSeen: 0, created: Date.now(), touched: Date.now(), ended: false };
        sessions.set(id, s);
      }
      if (sha(hostKey) !== s.hostKey) return send(res, 403, { error: "wrong host key" });
      if (s.ended) return send(res, 410, { error: "ended" });
      s.touched = Date.now();
      if (what === "frame" && req.method === "POST") {
        s.frame = await body(req, MAX_FRAME);
        s.seq++;
        for (const w of s.frameWaiters.splice(0)) w(s);
        return send(res, 200, { watching: Date.now() - s.guestSeen < 40_000 });
      }
      if (what === "events" && req.method === "GET") {
        if (!s.events.length) await new Promise((resolve) => { s.eventWaiters.push(resolve); setTimeout(resolve, POLL_MS); });
        return send(res, s.ended ? 410 : 200, { events: s.events.splice(0).map((b) => b.toString("base64")) });
      }
      if (what === "end" && req.method === "POST") { end(id, s); return send(res, 200, { ok: true }); }
      return send(res, 405, "");
    }

    // The guest's side.
    if (!s) return send(res, 404, { error: "no such hand-off" });
    if (s.ended) return send(res, 410, { error: "ended" });
    const guest = url.searchParams.get("c") || "";
    if (!/^[A-Za-z0-9_-]{16,64}$/.test(guest)) return send(res, 400, { error: "no guest id" });
    if (s.guest === null) s.guest = guest;
    if (s.guest !== guest) return send(res, 403, { error: "this link is already open in another browser" });
    s.guestSeen = Date.now();
    if (what === "frame" && req.method === "GET") {
      const after = Number(url.searchParams.get("after") || 0);
      if (!(s.frame && s.seq > after)) {
        const got = await new Promise((resolve) => { s.frameWaiters.push(resolve); setTimeout(() => resolve(undefined), POLL_MS); });
        if (got === null || s.ended) return send(res, 410, { error: "ended" });
        if (!(s.frame && s.seq > after)) return send(res, 204, "");
      }
      s.guestSeen = Date.now();
      return send(res, 200, s.frame, { "x-seq": String(s.seq) });
    }
    if (what === "event" && req.method === "POST") {
      const data = await body(req, MAX_EVENT);
      if (s.events.length < MAX_QUEUE) s.events.push(data);
      for (const w of s.eventWaiters.splice(0)) w();
      return send(res, 204, "");
    }
    return send(res, 405, "");
  } catch (e) {
    try { send(res, 400, { error: String(e.message || e) }); } catch {}
  }
});

server.listen(PORT, BIND, () => console.log(`hand-off relay on http://${BIND}:${PORT}`));
