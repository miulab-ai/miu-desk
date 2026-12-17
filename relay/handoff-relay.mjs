#!/usr/bin/env node
// The meeting point for a hand-off: the Mac that shows a window (the host) and the owner's
// browser (the guest) both connect out to this process, and it passes sealed messages between
// them. It cannot read them: the key is in the part of the link after #, which browsers keep
// to themselves.
//
//   GET /h/<id>                    the page
//   WS  /h/<id>/host               the host. Its first message is {"hostKey": …}, which opens the
//                                  session (or rejoins it). After that each binary message is 4 bytes
//                                  naming the guest it is for (0: every guest), 1 byte of flags (1: may be
//                                  dropped when that guest is behind, as a video frame may) and a sealed
//                                  message, passed on as it is. The text message "end" ends the hand-off.
//                                  It is sent {"guests": [n, …]} whenever guests come and go, and each
//                                  guest's sealed messages led by 4 bytes of its number.
//   WS  /h/<id>/guest              a guest (a browser that opened the link): receives sealed messages,
//                                  sends sealed input. Any number may be open at once, from any device;
//                                  each connection is a guest of its own.
//
// A WebSocket each way, so a picture or a key press crosses in one direction without waiting for
// a request to come back. The two ends also use it to set up a direct connection between them
// (the page allows WebRTC for that); when that works, this process only sees the introduction. No packages: the few lines of the protocol needed are below.
// A hand-off lasts as long as its host keeps it (the host ends it when the task it belongs to
// ends), up to a day. Nothing is written to disk.
// Close codes: 4403 not yours, 4404 no such hand-off, 4410 ended, 4429 too many open at once.
import http from "node:http";
import crypto from "node:crypto";
import fs from "node:fs";

const rawPort = process.env.PORT;
const PORT = rawPort === undefined || rawPort === "" ? 8791 : Number(rawPort);
const BIND = process.env.BIND ?? "127.0.0.1";
const PAGE = fs.readFileSync(new URL("./page.html", import.meta.url));
const ID = /^[A-Za-z0-9_-]{20,64}$/;
const SAFE_HOST = /^[A-Za-z0-9.:[\]-]+$/;
const MAX_FRAME = 3 << 20, MAX_EVENT = 64 << 10, MAX_PARTS = 256;
const HOST_GONE_MS = 5 * 60_000, LIFE_MS = 24 * 60 * 60_000, MAX_GUESTS = 8, MAX_SESSIONS = 1024;
const HOST_AUTH_MS = Number(process.env.HOST_AUTH_MS) || 10_000;
const HEARTBEAT_MS = Number(process.env.RELAY_HEARTBEAT_MS) || 20_000;
const HEARTBEAT_TIMEOUT_MS = Number(process.env.RELAY_HEARTBEAT_TIMEOUT_MS) || 50_000;
const BEHIND = 4 << 20, MAX_BACKLOG = 16 << 20;

const sessions = new Map();
const sha = (s) => crypto.createHash("sha256").update(String(s)).digest("hex");

// ---- the WebSocket protocol, server side --------------------------------------------------
const head = (op, len) => {
  if (len < 126) return Buffer.from([0x80 | op, len]);
  if (len < 65536) { const h = Buffer.alloc(4); h[0] = 0x80 | op; h[1] = 126; h.writeUInt16BE(len, 2); return h; }
  const h = Buffer.alloc(10); h[0] = 0x80 | op; h[1] = 127; h.writeBigUInt64BE(BigInt(len), 2); return h;
};

/** Answers the upgrade and returns { send, ping, close, socket }. A text message arrives as a string, a binary one as a Buffer. */
function accept(req, socket, headBuf, max, onMessage, onClose) {
  const key = req.headers["sec-websocket-key"];
  if (!key || String(req.headers.upgrade).toLowerCase() !== "websocket") { socket.destroy(); return null; }
  const answer = crypto.createHash("sha1").update(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
  try {
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${answer}\r\n\r\n`);
  } catch { try { socket.destroy(); } catch {} return null; }
  socket.setNoDelay(true);
  const maxBuf = max * 2 + 65536;
  let buf = headBuf && headBuf.length ? Buffer.from(headBuf) : Buffer.alloc(0);
  let parts = [], kind = 0, size = 0, closed = false, lastSeen = Date.now();
  const gone = () => { if (!closed) { closed = true; onClose(); } };
  const conn = {
    socket,
    get lastSeen() { return lastSeen; },
    send(data) {
      if (closed || socket.destroyed) return;
      if (socket.writableLength > MAX_BACKLOG) return conn.close(1008);
      const p = Buffer.isBuffer(data) ? data : Buffer.from(data);
      try {
        socket.write(head(Buffer.isBuffer(data) ? 2 : 1, p.length));
        socket.write(p);
      } catch { conn.close(1011); }
    },
    ping() {
      if (closed || socket.destroyed) return;
      if (socket.writableLength > MAX_BACKLOG) return conn.close(1008);
      try { socket.write(head(9, 0)); } catch { conn.close(1011); }
    },
    close(code = 1000) {
      if (closed) return;
      const b = Buffer.alloc(2); b.writeUInt16BE(code);
      try { if (!socket.destroyed) socket.end(Buffer.concat([head(8, 2), b])); } catch {}
      setTimeout(() => { try { if (!socket.destroyed) socket.destroy(); } catch {} }, 1000).unref();
      gone();
    },
  };
  const drain = () => {
    for (;;) {
      if (closed || buf.length < 2) break;
      const fin = buf[0] & 0x80, op = buf[0] & 0x0f, masked = buf[1] & 0x80;
      let len = buf[1] & 0x7f, at = 2;
      if (len === 126) { if (buf.length < 4) break; len = buf.readUInt16BE(2); at = 4; }
      else if (len === 127) { if (buf.length < 10) break; const big = buf.readBigUInt64BE(2); if (big > BigInt(max)) return conn.close(1009); len = Number(big); at = 10; }
      if (!masked) return conn.close(1002);
      if (len > max) return conn.close(1009);
      if (buf.length < at + 4 + len) break;
      const mask = buf.subarray(at, at + 4), payload = Buffer.from(buf.subarray(at + 4, at + 4 + len));
      for (let i = 0; i < len; i++) payload[i] ^= mask[i & 3];
      buf = buf.subarray(at + 4 + len);
      if (op === 8) return conn.close(1000);
      lastSeen = Date.now();
      if (op === 9) {
        if (!closed && !socket.destroyed) {
          try { socket.write(Buffer.concat([head(10, payload.length), payload])); } catch { return conn.close(1011); }
        }
        continue;
      }
      if (op === 10) continue;
      if (op === 1 || op === 2) { parts = [payload]; kind = op; size = len; }
      else if (op === 0 && kind) {
        parts.push(payload);
        size += len;
        if (parts.length > MAX_PARTS || size > max) return conn.close(1009);
      } else return conn.close(1002);
      if (fin) {
        const whole = parts.length === 1 ? parts[0] : Buffer.concat(parts);
        const text = kind === 1;
        parts = []; kind = 0; size = 0;
        try { onMessage(text ? whole.toString() : whole); } catch {}
        if (closed) return;
      }
    }
    if (!buf.length) buf = Buffer.alloc(0);
    else if (buf.buffer.byteLength > buf.length * 4) buf = Buffer.from(buf);
  };
  socket.on("error", gone);
  socket.on("close", gone);
  socket.on("data", (d) => {
    if (closed) return;
    if (buf.length + d.length > maxBuf) return conn.close(1009);
    buf = buf.length ? Buffer.concat([buf, d]) : d;
    drain();
  });
  if (buf.length) {
    if (buf.length > maxBuf) { conn.close(1009); return conn; }
    queueMicrotask(() => { if (!closed && buf.length) drain(); });
  }
  return conn;
}

// ---- sessions -----------------------------------------------------------------------------
function end(id, s) {
  if (s.ended) return;
  s.ended = true;
  s.host?.close(4410);
  for (const g of s.guests.values()) g.close(4410);
  setTimeout(() => sessions.delete(id), 60_000).unref();
}

setInterval(() => {
  const now = Date.now();
  for (const [id, s] of sessions) {
    if (s.ended) continue;
    if ((!s.host && now - s.hostGone > HOST_GONE_MS) || now - s.created > LIFE_MS) { end(id, s); continue; }
    if (s.host) {
      if (now - s.host.lastSeen > HEARTBEAT_TIMEOUT_MS) s.host.close(1001);
      else s.host.ping();
    }
    for (const g of [...s.guests.values()]) {
      if (now - g.lastSeen > HEARTBEAT_TIMEOUT_MS) g.close(1001);
      else g.ping();
    }
  }
}, HEARTBEAT_MS).unref();

const server = http.createServer((req, res) => {
  let url;
  try { url = new URL(req.url || "", "http://x"); }
  catch { res.writeHead(400, { "content-length": 11 }); return res.end("bad request"); }
  const m = url.pathname.match(/^\/h\/([^/]+)$/);
  if (!m || !ID.test(m[1]) || req.method !== "GET") { res.writeHead(404, { "content-length": 9 }); return res.end("not found"); }
  const at = typeof req.headers.host === "string" && SAFE_HOST.test(req.headers.host) ? req.headers.host : "";
  const connectSrc = at ? `'self' ws://${at} wss://${at}` : "'self' ws: wss:";
  res.writeHead(200, {
    "content-type": "text/html; charset=utf-8", "content-length": PAGE.length, "cache-control": "no-store",
    "referrer-policy": "no-referrer", "x-frame-options": "DENY",
    "content-security-policy": `default-src 'self' 'unsafe-inline' blob:; img-src blob:; connect-src ${connectSrc}`,
  });
  res.end(PAGE);
});

server.on("upgrade", (req, socket, headBuf) => {
  let url;
  try { url = new URL(req.url || "", "http://x"); }
  catch {
    try { socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n"); } catch {}
    setTimeout(() => { try { socket.destroy(); } catch {} }, 500).unref();
    return;
  }
  const m = url.pathname.match(/^\/h\/([^/]+)\/(host|guest)$/);
  if (!m || !ID.test(m[1])) return socket.destroy();
  const [, id, side] = m;

  if (side === "host") {
    let s = null;
    let authTimer = null;
    const conn = accept(req, socket, headBuf, MAX_FRAME, (msg) => {
      if (!s) {
        // The first message opens the session and fixes its key, or rejoins it after a dropped connection.
        let hostKey;
        try { hostKey = JSON.parse(msg).hostKey; } catch {}
        if (typeof hostKey !== "string" || hostKey.length < 20) return conn.close(4403);
        let found = sessions.get(id);
        if (!found) {
          if (sessions.size >= MAX_SESSIONS) return conn.close(4429);
          found = { hostKey: sha(hostKey), host: null, hostGone: 0, guests: new Map(), next: 1, created: Date.now(), ended: false };
          sessions.set(id, found);
        }
        if (sha(hostKey) !== found.hostKey) return conn.close(4403);
        if (found.ended) return conn.close(4410);
        clearTimeout(authTimer); authTimer = null;
        s = found;
        const old = s.host;
        s.host = conn;
        old?.close(1000);
        return conn.send(guestList(s));
      }
      if (typeof msg === "string") { if (msg === "end") end(id, s); return; }
      if (msg.length < 5) return;
      const to = msg.readUInt32BE(0), droppable = (msg[4] & 1) === 1, body = msg.subarray(5);
      for (const [n, g] of s.guests) {
        if (to && n !== to) continue;
        if (droppable && g.socket.writableLength > BEHIND) continue;   // that browser is behind: it will ask for a key frame
        g.send(body);
      }
    }, () => {
      clearTimeout(authTimer); authTimer = null;
      if (s && s.host === conn) { s.host = null; s.hostGone = Date.now(); }
    });
    if (!conn) return;
    authTimer = setTimeout(() => { if (!s) conn.close(4403); }, HOST_AUTH_MS);
    authTimer.unref();
    return;
  }

  const s = sessions.get(id);
  let n = 0;
  const conn = accept(req, socket, headBuf, MAX_EVENT, (msg) => {
    if (!Buffer.isBuffer(msg) || !s || s.ended || !n) return;
    const lead = Buffer.alloc(4); lead.writeUInt32BE(n);
    s.host?.send(Buffer.concat([lead, msg]));
  }, () => {
    if (s && n && s.guests.get(n) === conn) { s.guests.delete(n); s.host?.send(guestList(s)); }
  });
  if (!conn) return;
  if (!s) return conn.close(4404);
  if (s.ended) return conn.close(4410);
  if (s.guests.size >= MAX_GUESTS) return conn.close(4429);
  n = s.next++;
  s.guests.set(n, conn);
  s.host?.send(guestList(s));   // the host greets the newcomer
});

function guestList(s) { return JSON.stringify({ guests: [...s.guests.keys()] }); }

server.listen(PORT, BIND, () => {
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : PORT;
  console.log(`hand-off relay on http://${BIND}:${port}`);
});
