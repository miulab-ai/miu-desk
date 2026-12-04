#!/usr/bin/env node
// The meeting point for a hand-off: the Mac that shows a window (the host) and the owner's
// browser (the guest) both connect out to this process, and it passes sealed messages between
// them. It cannot read them: the key is in the part of the link after #, which browsers keep
// to themselves.
//
//   GET /h/<id>                    the page
//   WS  /h/<id>/host               the host. Its first message is {"hostKey": …}, which opens the
//                                  session (or rejoins it). After that every binary message is the
//                                  newest picture, sealed; the text message "end" ends the hand-off.
//                                  It is sent {"watching": true|false} and the guest's sealed input.
//   WS  /h/<id>/guest?c=<guest>    the guest: receives pictures, sends sealed input events.
//
// A WebSocket each way, so a picture or a key press crosses in one direction without waiting for
// a request to come back. No packages: the few lines of the protocol needed are below.
// The first browser to open a link is the only one served. Nothing is written to disk.
// Close codes: 4403 not yours, 4404 no such hand-off, 4410 ended.
import http from "node:http";
import crypto from "node:crypto";
import fs from "node:fs";

const PORT = Number(process.env.PORT ?? 8791);
const BIND = process.env.BIND ?? "127.0.0.1";
const PAGE = fs.readFileSync(new URL("./page.html", import.meta.url));
const ID = /^[A-Za-z0-9_-]{20,64}$/;
const MAX_FRAME = 3 << 20, MAX_EVENT = 16 << 10;
const HOST_GONE_MS = 90_000, LIFE_MS = 30 * 60_000, BEHIND = 256 << 10;

const sessions = new Map();
const sha = (s) => crypto.createHash("sha256").update(String(s)).digest("hex");

// ---- the WebSocket protocol, server side --------------------------------------------------
const head = (op, len) => {
  if (len < 126) return Buffer.from([0x80 | op, len]);
  if (len < 65536) { const h = Buffer.alloc(4); h[0] = 0x80 | op; h[1] = 126; h.writeUInt16BE(len, 2); return h; }
  const h = Buffer.alloc(10); h[0] = 0x80 | op; h[1] = 127; h.writeBigUInt64BE(BigInt(len), 2); return h;
};

/** Answers the upgrade and returns { send, ping, close, socket }. A text message arrives as a string, a binary one as a Buffer. */
function accept(req, socket, max, onMessage, onClose) {
  const key = req.headers["sec-websocket-key"];
  if (!key || String(req.headers.upgrade).toLowerCase() !== "websocket") { socket.destroy(); return null; }
  const answer = crypto.createHash("sha1").update(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${answer}\r\n\r\n`);
  socket.setNoDelay(true);
  let buf = Buffer.alloc(0), parts = [], kind = 0, size = 0, closed = false;
  const gone = () => { if (!closed) { closed = true; onClose(); } };
  const conn = {
    socket,
    send(data) { if (closed) return; const p = Buffer.isBuffer(data) ? data : Buffer.from(data); socket.write(head(Buffer.isBuffer(data) ? 2 : 1, p.length)); socket.write(p); },
    ping() { if (!closed) socket.write(head(9, 0)); },
    close(code = 1000) {
      if (closed) return;
      const b = Buffer.alloc(2); b.writeUInt16BE(code);
      try { socket.end(Buffer.concat([head(8, 2), b])); } catch {}
      gone();
    },
  };
  socket.on("error", gone);
  socket.on("close", gone);
  socket.on("data", (d) => {
    if (closed) return;
    buf = buf.length ? Buffer.concat([buf, d]) : d;
    for (;;) {
      if (buf.length < 2) return;
      const fin = buf[0] & 0x80, op = buf[0] & 0x0f, masked = buf[1] & 0x80;
      let len = buf[1] & 0x7f, at = 2;
      if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); at = 4; }
      else if (len === 127) { if (buf.length < 10) return; const big = buf.readBigUInt64BE(2); if (big > BigInt(max)) return conn.close(1009); len = Number(big); at = 10; }
      if (!masked) return conn.close(1002);
      if (len > max) return conn.close(1009);
      if (buf.length < at + 4 + len) return;
      const mask = buf.subarray(at, at + 4), payload = Buffer.from(buf.subarray(at + 4, at + 4 + len));
      for (let i = 0; i < len; i++) payload[i] ^= mask[i & 3];
      buf = buf.subarray(at + 4 + len);
      if (op === 8) return conn.close(1000);
      if (op === 9) { socket.write(Buffer.concat([head(10, payload.length), payload])); continue; }
      if (op === 10) continue;
      if (op === 1 || op === 2) { parts = [payload]; kind = op; size = len; }
      else if (op === 0 && kind) { parts.push(payload); size += len; if (size > max) return conn.close(1009); }
      else return conn.close(1002);
      if (fin) {
        const whole = parts.length === 1 ? parts[0] : Buffer.concat(parts);
        const text = kind === 1;
        parts = []; kind = 0;
        try { onMessage(text ? whole.toString() : whole); } catch {}
        if (closed) return;
      }
    }
  });
  return conn;
}

// ---- sessions -----------------------------------------------------------------------------
function end(id, s) {
  if (s.ended) return;
  s.ended = true;
  s.host?.close(4410);
  s.guest?.close(4410);
  setTimeout(() => sessions.delete(id), 60_000).unref();
}

/** Sends the guest the newest picture it has not had. A guest that is behind skips the ones in between. */
function push(s) {
  const g = s.guest;
  if (!g || !s.pending) return;
  if (g.socket.writableLength > BEHIND) {
    if (!g.waiting) { g.waiting = true; g.socket.once("drain", () => { g.waiting = false; push(s); }); }
    return;
  }
  const picture = s.pending;
  s.pending = null;
  g.send(picture);
}

setInterval(() => {
  const now = Date.now();
  for (const [id, s] of sessions) {
    if (s.ended) continue;
    if ((!s.host && now - s.hostGone > HOST_GONE_MS) || now - s.created > LIFE_MS) { end(id, s); continue; }
    s.host?.ping();
    s.guest?.ping();
  }
}, 20_000).unref();

const server = http.createServer((req, res) => {
  const url = new URL(req.url, "http://x");
  const m = url.pathname.match(/^\/h\/([^/]+)$/);
  if (!m || !ID.test(m[1]) || req.method !== "GET") { res.writeHead(404, { "content-length": 9 }); return res.end("not found"); }
  const at = req.headers.host || "";
  res.writeHead(200, {
    "content-type": "text/html; charset=utf-8", "content-length": PAGE.length, "cache-control": "no-store",
    "referrer-policy": "no-referrer", "x-frame-options": "DENY",
    "content-security-policy": `default-src 'self' 'unsafe-inline' blob:; img-src blob:; connect-src 'self' ws://${at} wss://${at}`,
  });
  res.end(PAGE);
});

server.on("upgrade", (req, socket) => {
  const url = new URL(req.url, "http://x");
  const m = url.pathname.match(/^\/h\/([^/]+)\/(host|guest)$/);
  if (!m || !ID.test(m[1])) return socket.destroy();
  const [, id, side] = m;

  if (side === "host") {
    let s = null;
    const conn = accept(req, socket, MAX_FRAME, (msg) => {
      if (!s) {
        // The first message opens the session and fixes its key, or rejoins it after a dropped connection.
        let hostKey;
        try { hostKey = JSON.parse(msg).hostKey; } catch {}
        if (typeof hostKey !== "string" || hostKey.length < 20) return conn.close(4403);
        let found = sessions.get(id);
        if (!found) { found = { hostKey: sha(hostKey), host: null, hostGone: 0, guest: null, guestId: null, frame: null, pending: null, created: Date.now(), ended: false }; sessions.set(id, found); }
        if (sha(hostKey) !== found.hostKey) return conn.close(4403);
        if (found.ended) return conn.close(4410);
        s = found;
        const old = s.host;
        s.host = conn;
        old?.close(1000);
        return conn.send(JSON.stringify({ watching: !!s.guest }));
      }
      if (typeof msg === "string") { if (msg === "end") end(id, s); return; }
      s.frame = s.pending = msg;
      push(s);
    }, () => { if (s && s.host === conn) { s.host = null; s.hostGone = Date.now(); } });
    return;
  }

  const s = sessions.get(id);
  const guestId = url.searchParams.get("c") || "";
  const conn = accept(req, socket, MAX_EVENT, (msg) => { if (Buffer.isBuffer(msg) && s && !s.ended) s.host?.send(msg); }, () => {
    if (s && s.guest === conn) { s.guest = null; s.host?.send(JSON.stringify({ watching: false })); }
  });
  if (!conn) return;
  if (!s) return conn.close(4404);
  if (s.ended) return conn.close(4410);
  if (!/^[A-Za-z0-9_-]{16,64}$/.test(guestId)) return conn.close(4403);
  if (s.guestId === null) s.guestId = guestId;
  if (s.guestId !== guestId) return conn.close(4403);
  const old = s.guest;
  s.guest = conn;
  old?.close(1000);
  s.host?.send(JSON.stringify({ watching: true }));
  s.pending = s.frame;
  push(s);
});

server.listen(PORT, BIND, () => console.log(`hand-off relay on http://${BIND}:${PORT}`));
