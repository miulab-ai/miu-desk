#!/usr/bin/env node
// Standalone zero-dependency Node.js control relay implementing the exact same protocol as
// `relay/control-worker/` (POST /api/desks, WSS /d/<id>/connect, POST /d/<id>/rpc).
// Used both for self-hosting without Cloudflare and for offline end-to-end tests.
import crypto from "node:crypto";
import http from "node:http";
import { fileURLToPath } from "node:url";

const DEVICE_ID = /^[A-Za-z0-9_-]{22,64}$/;
const HARDWARE_ID = /^[A-Za-z0-9_-]{32,64}$/;
const SAFE_HOST = /^[A-Za-z0-9.:[\]-]+$/;
const MAX_BODY = 2 * 1024 * 1024;
const MAX_PENDING = 16;
const MAX_DEVICES = 1024;
const MAX_REG_PER_MIN = 30;

const sha = (s) => crypto.createHash("sha256").update(String(s)).digest("hex");
const randomB64 = (n) => crypto.randomBytes(n).toString("base64url");
const eqHex = (a, b) => a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));

const wsHead = (op, len) => {
  if (len < 126) return Buffer.from([0x80 | op, len]);
  if (len < 65536) { const h = Buffer.alloc(4); h[0] = 0x80 | op; h[1] = 126; h.writeUInt16BE(len, 2); return h; }
  const h = Buffer.alloc(10); h[0] = 0x80 | op; h[1] = 127; h.writeBigUInt64BE(BigInt(len), 2); return h;
};

function acceptWs(req, socket, headBuf, max, onMessage, onClose) {
  const key = req.headers["sec-websocket-key"];
  if (!key || String(req.headers.upgrade).toLowerCase() !== "websocket") { socket.destroy(); return null; }
  const answer = crypto.createHash("sha1").update(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${answer}\r\n\r\n`);
  socket.setNoDelay(true);
  let buf = headBuf?.length ? Buffer.from(headBuf) : Buffer.alloc(0);
  let parts = [], kind = 0, size = 0, closed = false;
  const gone = () => { if (!closed) { closed = true; onClose(); } };
  const conn = {
    send(text) {
      if (closed || socket.destroyed) return;
      const p = Buffer.from(String(text), "utf8");
      try { socket.write(wsHead(1, p.length)); socket.write(p); } catch { conn.close(1011); }
    },
    close(code = 1000, reason = "") {
      if (closed) return;
      const r = Buffer.from(reason, "utf8");
      const b = Buffer.alloc(2 + r.length); b.writeUInt16BE(code, 0); r.copy(b, 2);
      try { if (!socket.destroyed) socket.end(Buffer.concat([wsHead(8, b.length), b])); } catch {}
      setTimeout(() => { try { if (!socket.destroyed) socket.destroy(); } catch {} }, 500).unref();
      gone();
    },
  };
  const drain = () => {
    for (;;) {
      if (closed || buf.length < 2) break;
      const fin = buf[0] & 0x80, op = buf[0] & 0x0f, masked = buf[1] & 0x80;
      let len = buf[1] & 0x7f, at = 2;
      if (len === 126) { if (buf.length < 4) break; len = buf.readUInt16BE(2); at = 4; }
      else if (len === 127) { if (buf.length < 10) break; len = Number(buf.readBigUInt64BE(2)); at = 10; }
      if (!masked || len > max) return conn.close(1009);
      if (buf.length < at + 4 + len) break;
      const mask = buf.subarray(at, at + 4);
      const payload = Buffer.from(buf.subarray(at + 4, at + 4 + len));
      for (let i = 0; i < len; i++) payload[i] ^= mask[i & 3];
      buf = buf.subarray(at + 4 + len);
      if (op === 8) return conn.close(1000);
      if (op === 9) { try { socket.write(Buffer.concat([wsHead(10, payload.length), payload])); } catch {} continue; }
      if (op === 10) continue;
      if (op === 1 || op === 2) { parts = [payload]; kind = op; size = len; }
      else if (op === 0 && kind) { parts.push(payload); size += len; if (size > max) return conn.close(1009); }
      else return conn.close(1002);
      if (fin) {
        const whole = parts.length === 1 ? parts[0] : Buffer.concat(parts);
        parts = []; size = 0;
        if (kind === 1) onMessage(whole.toString("utf8"));
      }
    }
  };
  socket.on("data", (d) => { buf = buf.length ? Buffer.concat([buf, d]) : Buffer.from(d); drain(); });
  socket.on("close", gone);
  socket.on("error", gone);
  if (buf.length) drain();
  return conn;
}

export function createControlRelay({
  requestTimeoutMs = 130_000,
  authTimeoutMs = 10_000,
  publicOrigin = process.env.PUBLIC_ORIGIN || "",
  maxDevices = MAX_DEVICES,
} = {}) {
  const byId = new Map(); // id -> { id, name, keyHash, hardwareHash, ws, pending: Map }
  const byHw = new Map(); // hardwareHash -> id
  const regHits = new Map(); // ip -> timestamps[]

  const writeJson = (res, status, body) => {
    if (res.writableEnded) return;
    res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify(body));
  };

  const readBody = (req) => new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let done = false;
    const finish = (fn, v) => { if (!done) { done = true; fn(v); } };
    req.on("data", (c) => {
      total += c.length;
      if (total > MAX_BODY) { finish(reject, Object.assign(new Error("request too large"), { status: 413 })); req.destroy(); return; }
      chunks.push(c);
    });
    req.on("end", () => finish(resolve, Buffer.concat(chunks).toString("utf8")));
    req.on("aborted", () => finish(reject, Object.assign(new Error("client aborted"), { status: 400 })));
    req.on("close", () => { if (!req.complete) finish(reject, Object.assign(new Error("connection closed"), { status: 400 })); });
    req.on("error", (e) => finish(reject, e));
  });

  const failPendingFor = (dev, ws, reason) => {
    for (const [id, p] of dev.pending) {
      if (p.ws !== ws) continue;
      clearTimeout(p.timer);
      p.resolve({ status: 502, body: JSON.stringify({ error: reason, code: "disconnected" }), encrypted: false });
      dev.pending.delete(id);
    }
  };

  const replaceWs = (dev, nextWs, code = 4000, reason = "replaced by a newer connection") => {
    const prev = dev.ws;
    dev.ws = nextWs;
    if (prev && prev !== nextWs) {
      failPendingFor(dev, prev, reason);
      prev.close(code, reason);
    }
  };

  const allowRegister = (ip) => {
    const now = Date.now();
    const list = (regHits.get(ip) || []).filter((t) => now - t < 60_000);
    if (list.length >= MAX_REG_PER_MIN) { regHits.set(ip, list); return false; }
    list.push(now);
    regHits.set(ip, list);
    if (regHits.size > 1024) {
      for (const [k, v] of regHits) {
        if (!v.some((t) => now - t < 60_000)) regHits.delete(k);
      }
    }
    return true;
  };

  const resolveOrigin = (req) => {
    if (publicOrigin) return publicOrigin.replace(/\/+$/, "");
    const host = String(req.headers.host || "").trim();
    if (!host || !SAFE_HOST.test(host)) return null;
    const isLocal = req.socket.remoteAddress === "127.0.0.1" || req.socket.remoteAddress === "::1" || req.socket.remoteAddress === "::ffff:127.0.0.1";
    const proto = isLocal && req.headers["x-forwarded-proto"] === "https" ? "https" : "http";
    return `${proto}://${host}`;
  };

  const server = http.createServer(async (req, res) => {
    const rawHost = String(req.headers.host || "127.0.0.1");
    if (!SAFE_HOST.test(rawHost)) return writeJson(res, 400, { error: "invalid host" });
    let url;
    try { url = new URL(req.url || "/", `http://${rawHost}`); } catch { return writeJson(res, 400, { error: "bad_request" }); }
    try {
      if (req.method === "POST" && url.pathname === "/api/desks") {
        const ip = req.socket.remoteAddress || "unknown";
        if (!allowRegister(ip)) return writeJson(res, 429, { error: "too many registrations", code: "rate_limited" });
        let body;
        try { body = JSON.parse(await readBody(req)); } catch { return writeJson(res, 400, { error: "bad_request" }); }
        const hardware = String(body?.hardware ?? "");
        if (!HARDWARE_ID.test(hardware)) return writeJson(res, 400, { error: "invalid hardware id", code: "bad_request" });
        const name = String(body?.name ?? "").trim().slice(0, 60) || "Desktop";
        const deviceKey = randomB64(32);
        const keyHash = sha(deviceKey);
        const hwHash = sha(`desk-hw:${hardware}`);
        let dev = byHw.has(hwHash) ? byId.get(byHw.get(hwHash)) : null;
        if (dev) {
          dev.keyHash = keyHash;
          dev.name = name;
          replaceWs(dev, null, 4001, "device key changed");
        } else {
          if (byId.size >= maxDevices) return writeJson(res, 503, { error: "relay device capacity reached", code: "capacity" });
          const id = randomB64(18);
          dev = { id, name, keyHash, hardwareHash: hwHash, ws: null, pending: new Map() };
          byId.set(id, dev);
          byHw.set(hwHash, id);
        }
        const origin = resolveOrigin(req);
        if (!origin) return writeJson(res, 400, { error: "invalid host" });
        return writeJson(res, 200, { deviceId: dev.id, deviceKey, deskUrl: `${origin}/d/${dev.id}/rpc` });
      }

      const m = url.pathname.match(/^\/d\/([^/]+)\/rpc$/);
      if (m && DEVICE_ID.test(m[1])) {
        if (req.method !== "POST") return writeJson(res, 405, { error: "method not allowed" });
        const raw = await readBody(req);
        if (!raw.startsWith("e1.")) return writeJson(res, 400, { error: "encrypted e1. payload required", code: "bad_request" });
        const dev = byId.get(m[1]);
        if (!dev) return writeJson(res, 404, { error: "unknown device", code: "not_found" });
        const targetWs = dev.ws;
        if (!targetWs) return writeJson(res, 503, { error: "the computer is offline", code: "desk_offline" });
        if (dev.pending.size >= MAX_PENDING) return writeJson(res, 429, { error: "too many requests", code: "desk_busy" });

        const reqId = crypto.randomUUID();
        const result = await new Promise((resolve) => {
          const timer = setTimeout(() => {
            dev.pending.delete(reqId);
            resolve({ status: 504, body: JSON.stringify({ error: "the computer did not answer in time", code: "relay_timeout" }), encrypted: false });
          }, requestTimeoutMs);
          dev.pending.set(reqId, { resolve, timer, ws: targetWs });
          targetWs.send(JSON.stringify({ id: reqId, body: raw }));
        });
        res.writeHead(result.status, { "Content-Type": result.encrypted ? "text/plain; charset=utf-8" : "application/json; charset=utf-8" });
        return res.end(result.body);
      }

      if (url.pathname === "/" || url.pathname === "/health") {
        res.writeHead(200, { "Content-Type": "text/plain" });
        return res.end("Miu Desk control relay\n");
      }
      return writeJson(res, 404, { error: "not found" });
    } catch (e) {
      return writeJson(res, e.status || 500, { error: e.message || "internal error" });
    }
  });

  server.on("upgrade", (req, socket, headBuf) => {
    let url;
    try { url = new URL(req.url || "/", "http://127.0.0.1"); } catch { socket.write("HTTP/1.1 400 Bad Request\r\n\r\n"); socket.destroy(); return; }
    const m = url.pathname.match(/^\/d\/([^/]+)\/connect$/);
    if (!m || !DEVICE_ID.test(m[1])) { socket.write("HTTP/1.1 404 Not Found\r\n\r\n"); socket.destroy(); return; }
    const dev = byId.get(m[1]);
    if (!dev) { socket.write("HTTP/1.1 404 Not Found\r\n\r\n"); socket.destroy(); return; }
    const headerKey = String(req.headers["x-device-key"] || "");
    let authed = false;
    if (headerKey) {
      if (!eqHex(sha(headerKey), dev.keyHash)) { socket.write("HTTP/1.1 403 Forbidden\r\n\r\n"); socket.destroy(); return; }
      authed = true;
    }

    let authTimer = null;
    const conn = acceptWs(req, socket, headBuf, MAX_BODY + 65536, (text) => {
      if (text === "ping") { conn.send("pong"); return; }
      if (!authed) {
        if (authTimer) { clearTimeout(authTimer); authTimer = null; }
        let msg;
        try { msg = JSON.parse(text); } catch { conn.close(4003, "bad auth"); return; }
        const given = String(msg?.deviceKey || "");
        if (!given || !eqHex(sha(given), dev.keyHash)) { conn.close(4003, "device key mismatch"); return; }
        authed = true;
        replaceWs(dev, conn);
        conn.send(JSON.stringify({ authed: true }));
        return;
      }
      let reply;
      try { reply = JSON.parse(text); } catch { return; }
      const p = reply?.id ? dev.pending.get(reply.id) : null;
      if (!p || p.ws !== conn) return;
      dev.pending.delete(reply.id);
      clearTimeout(p.timer);
      const body = typeof reply.body === "string" ? reply.body : "";
      p.resolve({ status: reply.status || 502, body, encrypted: body.startsWith("e1.") });
    }, () => {
      if (authTimer) { clearTimeout(authTimer); authTimer = null; }
      if (dev.ws === conn) dev.ws = null;
      failPendingFor(dev, conn, "the computer disconnected");
    });

    if (!conn) return;
    if (authed) {
      replaceWs(dev, conn);
      conn.send(JSON.stringify({ authed: true }));
    } else {
      authTimer = setTimeout(() => { if (!authed) conn.close(4008, "auth timeout"); }, authTimeoutMs);
      authTimer.unref();
    }
  });

  return { server, devices: byId };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const port = Number(process.env.PORT) || 8792;
  const bind = process.env.BIND || "127.0.0.1";
  const { server } = createControlRelay();
  server.listen(port, bind, () => process.stderr.write(`miu-desk control relay on http://${bind}:${port}\n`));
}
