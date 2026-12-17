/**
 * Miu Desk control relay (Cloudflare Worker + Durable Object, e.g. https://desk.miulab.ai).
 *
 * A computer registers itself and receives a deviceId, deviceKey, and public deskUrl; its local
 * `miu-desk agent` then maintains one outbound WebSocket to that device's Durable Object. Remote
 * clients (cloud Miu containers) POST end-to-end encrypted (`e1.`) RPC envelopes to `/d/<id>/rpc`
 * and the object forwards each ciphertext over the socket and returns the computer's sealed reply.
 *
 * The relay is a zero-knowledge pipe: it never sees `MIU_DESK_TOKEN`, rejects non-`e1.` payloads,
 * and stores no screenshots, input, or command history.
 *
 *   POST   /api/desks             {name, hardware} -> {deviceId, deviceKey, deskUrl}
 *   WSS    /d/<deviceId>/connect  desktop agent; auth via `X-Device-Key` header OR first JSON
 *                                 text frame `{"deviceKey": "..."}` (replies `{"authed":true}`)
 *   POST   /d/<deviceId>/rpc      remote client, `Content-Type: text/plain`, body `e1.<ciphertext>`
 *
 * Close codes:
 *   4000 replaced by a newer connection
 *   4001 device key changed (permanent; agent stops)
 *   4003 device key mismatch / unauthorized (permanent; agent stops)
 *   4008 auth timeout (transient; agent may reconnect)
 */

export interface Env {
  DESK: DurableObjectNamespace;
  DB: D1Database;
  REGISTER_LIMIT?: RateLimit;
  MOVED?: string;
}

const DEVICE_ID = /^[A-Za-z0-9_-]{22,64}$/;
const HARDWARE_ID = /^[A-Za-z0-9_-]{32,64}$/;
const MAX_PENDING = 16;
const REQUEST_TIMEOUT_MS = 130_000;
const MAX_BODY = 2 * 1024 * 1024; // 2 MiB (supports inline base64 screenshots)
const MAX_NEW_DESKS_PER_DAY = 30;
const KEEPALIVE_MS = 120_000;
const AUTH_TIMEOUT_MS = 10_000;

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    try {
      if (request.method === "POST" && url.pathname === "/api/desks") {
        return await registerDesk(request, env, url);
      }
      const m = url.pathname.match(/^\/d\/([^/]+)\/(connect|rpc)$/);
      if (m && DEVICE_ID.test(m[1])) {
        return await routeDevice(request, env, m[1], m[2] as "connect" | "rpc");
      }
      if (url.pathname === "/" || url.pathname === "/health") {
        return new Response("Miu Desk control relay\n", { headers: { "Content-Type": "text/plain; charset=utf-8" } });
      }
      return json(404, { error: "not found", code: "not_found" });
    } catch (e) {
      if (e instanceof HttpError) return json(e.status, { error: e.message, code: e.code });
      console.error(e);
      return json(500, { error: "Internal error", code: "internal" });
    }
  },
};

async function registerDesk(request: Request, env: Env, url: URL): Promise<Response> {
  const body = await readJson(request);
  const hardware = String(body.hardware ?? "");
  if (!HARDWARE_ID.test(hardware)) throw new HttpError(400, "bad_request", "invalid hardware id");
  const ip = request.headers.get("CF-Connecting-IP") ?? "unknown";
  if (env.REGISTER_LIMIT && !(await env.REGISTER_LIMIT.limit({ key: ip })).success) {
    throw new HttpError(429, "rate_limited", "Too many requests");
  }
  const name = String(body.name ?? "").trim().slice(0, 60) || "Desktop";
  const key = randomB64(32);
  const keyHash = await sha256(key);
  const hardwareHash = await sha256(`desk-hw:${hardware}`);
  const known = await env.DB.prepare("SELECT id FROM desks WHERE hardware_hash = ?").bind(hardwareHash).first<string>("id");
  if (known) {
    await env.DB.prepare("UPDATE desks SET key_hash = ?, name = ? WHERE id = ?").bind(keyHash, name, known).run();
    const obj = env.DESK.get(env.DESK.idFromName(known));
    await obj.fetch("https://relay/kick");
    return json(200, { deviceId: known, deviceKey: key, deskUrl: `${url.origin}/d/${known}/rpc` });
  }
  const origin = await sha256(`ip:${ip}:${new Date().toISOString().slice(0, 10)}`);
  const today = await env.DB.prepare("SELECT COUNT(*) AS n FROM desks WHERE origin = ?").bind(origin).first<number>("n");
  if ((today ?? 0) >= MAX_NEW_DESKS_PER_DAY) throw new HttpError(429, "rate_limited", "Too many registrations today");
  const id = randomB64(18);
  await env.DB.prepare("INSERT INTO desks (id, name, key_hash, created_at, hardware_hash, origin) VALUES (?, ?, ?, ?, ?, ?)")
    .bind(id, name, keyHash, Date.now(), hardwareHash, origin).run();
  return json(200, { deviceId: id, deviceKey: key, deskUrl: `${url.origin}/d/${id}/rpc` });
}

async function routeDevice(request: Request, env: Env, id: string, kind: "connect" | "rpc"): Promise<Response> {
  if (env.MOVED && kind === "connect") {
    return json(503, { error: "this relay has moved", code: "moved" });
  }
  if (kind === "connect") {
    const row = await env.DB.prepare("SELECT key_hash FROM desks WHERE id = ?").bind(id).first<{ key_hash: string }>();
    if (!row) return json(404, { error: "unknown device", code: "not_found" });
    const headerKey = request.headers.get("X-Device-Key") ?? "";
    const preAuthed = Boolean(headerKey);
    if (preAuthed && !timingSafeEqual(await sha256(headerKey), row.key_hash)) {
      return json(403, { error: "device key mismatch", code: "unauthorized" });
    }
    await env.DB.prepare("UPDATE desks SET last_seen_at = ? WHERE id = ?").bind(Date.now(), id).run();
    const desk = env.DESK.get(env.DESK.idFromName(id));
    const attach = new Request("https://relay/connect", request);
    attach.headers.set("X-Desk-Key-Hash", row.key_hash);
    attach.headers.set("X-Desk-PreAuthed", preAuthed ? "1" : "0");
    attach.headers.set("X-Relay-Colo", String((request as { cf?: { colo?: string } }).cf?.colo ?? ""));
    return desk.fetch(attach);
  }

  if (request.method !== "POST") return json(405, { error: "method not allowed", code: "bad_request" });
  const start = Date.now();
  const body = await request.text();
  if (body.length > MAX_BODY) return json(413, { error: "request too large", code: "too_large" });
  if (!body.startsWith("e1.")) return json(400, { error: "encrypted e1. payload required", code: "bad_request" });

  // Verify the device exists before instantiating a Durable Object.
  const exists = await env.DB.prepare("SELECT 1 AS ok FROM desks WHERE id = ?").bind(id).first<{ ok: number }>();
  if (!exists) return json(404, { error: "unknown device", code: "not_found" });

  const desk = env.DESK.get(env.DESK.idFromName(id));
  const forwarded = new Request("https://relay/rpc", { method: "POST", body });
  const answer = await desk.fetch(forwarded);
  const inside = answer.headers.get("Server-Timing");
  const traced = new Response(answer.body, answer);
  const colo = String((request as { cf?: { colo?: string } }).cf?.colo ?? "");
  const hop = Math.max(0, Date.now() - start - Number(answer.headers.get("X-Relay-Ms") ?? 0));
  traced.headers.delete("X-Relay-Ms");
  traced.headers.set("Server-Timing", [`edge;desc="${colo}";dur=${hop}`, inside].filter(Boolean).join(", "));
  return traced;
}

type Pending = { resolve: (r: Response) => void; timer: ReturnType<typeof setTimeout>; ws: WebSocket };
type WsAttachment = { authed: boolean; keyHash?: string; authDeadline?: number; colo?: string };

export class Desk implements DurableObject {
  private pending = new Map<string, Pending>();

  constructor(private state: DurableObjectState, private env: Env) {
    state.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

  async fetch(request: Request): Promise<Response> {
    switch (new URL(request.url).pathname) {
      case "/connect": return this.attach(request);
      case "/rpc": return this.forward(request);
      case "/kick":
        for (const ws of this.state.getWebSockets()) {
          this.retire(ws, 4001, "device key changed");
        }
        return new Response(null, { status: 204 });
    }
    return new Response("not found", { status: 404 });
  }

  private meta(ws: WebSocket): WsAttachment {
    return (ws.deserializeAttachment() as WsAttachment | null) ?? { authed: false };
  }

  private isOpen(ws: WebSocket): boolean {
    return ws.readyState === 1;
  }

  private retire(ws: WebSocket, code: number, reason: string) {
    try { ws.serializeAttachment({ authed: false } satisfies WsAttachment); } catch { /* closing */ }
    this.failFor(ws, reason);
    try { ws.close(code, reason); } catch { /* closing */ }
  }

  private authedSockets(): WebSocket[] {
    return this.state.getWebSockets().filter((ws) => this.isOpen(ws) && this.meta(ws).authed === true);
  }

  private scheduleAlarm(): Promise<void> {
    const now = Date.now();
    let next = Infinity;
    for (const ws of this.state.getWebSockets()) {
      if (!this.isOpen(ws)) continue;
      const m = this.meta(ws);
      if (!m.authed && m.authDeadline) next = Math.min(next, m.authDeadline);
      else if (m.authed) next = Math.min(next, now + KEEPALIVE_MS);
    }
    if (Number.isFinite(next)) return this.state.storage.setAlarm(Math.max(now + 100, next));
    return Promise.resolve();
  }

  private replaceOthers(keep: WebSocket) {
    for (const old of this.state.getWebSockets()) {
      if (old === keep) continue;
      this.retire(old, 4000, "replaced by a newer connection");
    }
  }

  private attach(request: Request): Response {
    if (request.headers.get("Upgrade") !== "websocket") return new Response("expected websocket", { status: 426 });
    const keyHash = request.headers.get("X-Desk-Key-Hash") ?? "";
    const preAuthed = request.headers.get("X-Desk-PreAuthed") === "1";
    const colo = request.headers.get("X-Relay-Colo") ?? "";
    const pair = new WebSocketPair();
    const server = pair[1];
    this.state.acceptWebSocket(server);
    if (preAuthed) {
      this.replaceOthers(server);
      server.serializeAttachment({ authed: true, colo } satisfies WsAttachment);
      try { server.send(JSON.stringify({ authed: true })); } catch { /* closing */ }
      this.state.waitUntil(Promise.all([
        this.state.storage.put("desk_colo", colo),
        this.scheduleAlarm(),
      ]));
    } else {
      server.serializeAttachment({
        authed: false,
        keyHash,
        authDeadline: Date.now() + AUTH_TIMEOUT_MS,
        colo,
      } satisfies WsAttachment);
      this.state.waitUntil(this.scheduleAlarm());
    }
    return new Response(null, { status: 101, webSocket: pair[0] });
  }

  async alarm(): Promise<void> {
    const now = Date.now();
    for (const ws of this.state.getWebSockets()) {
      if (!this.isOpen(ws)) continue;
      const m = this.meta(ws);
      if (!m.authed) {
        if (m.authDeadline && now >= m.authDeadline) {
          this.retire(ws, 4008, "auth timeout");
        }
        continue;
      }
      if (this.env.MOVED) {
        this.retire(ws, 1012, "moved");
        continue;
      }
      try { ws.send("k"); } catch { /* closing */ }
    }
    await this.scheduleAlarm();
  }

  private async forward(request: Request): Promise<Response> {
    const received = Date.now();
    const socket = this.authedSockets()[0];
    if (!socket) return json(503, { error: "the computer is offline", code: "desk_offline" });
    const body = await request.text();
    const ready = Date.now();
    const sent = await this.send(socket, body);
    const deskMs = Number(sent.headers.get("X-Desk-Ms") ?? 0);
    const answer = new Response(sent.body, sent);
    answer.headers.delete("X-Desk-Ms");
    const done = Date.now();
    answer.headers.set("X-Relay-Ms", String(done - received));
    answer.headers.set("Server-Timing", [
      `relay;dur=${ready - received}`,
      `link;desc="${(await this.state.storage.get<string>("desk_colo")) ?? ""}";dur=${Math.max(0, done - ready - deskMs)}`,
      `desk;dur=${deskMs}`,
    ].join(", "));
    return answer;
  }

  private async send(socket: WebSocket, body: string): Promise<Response> {
    if (this.pending.size >= MAX_PENDING) {
      return json(429, { error: "too many requests are waiting on this computer", code: "desk_busy" });
    }
    const id = crypto.randomUUID();
    const answer = new Promise<Response>((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        resolve(json(504, { error: "the computer did not answer in time", code: "relay_timeout" }));
      }, REQUEST_TIMEOUT_MS);
      this.pending.set(id, { resolve, timer, ws: socket });
    });
    try {
      socket.send(JSON.stringify({ id, body }));
    } catch {
      const p = this.pending.get(id);
      if (p) { clearTimeout(p.timer); this.pending.delete(id); }
      this.retire(socket, 1011, "gone");
      return json(503, { error: "the computer is offline", code: "desk_offline" });
    }
    return answer;
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    if (typeof message !== "string") return;
    const m = this.meta(ws);
    if (!m.authed) {
      if (!m.keyHash) { this.retire(ws, 4008, "auth state missing"); return; }
      let first: { deviceKey?: string };
      try { first = JSON.parse(message); } catch { this.retire(ws, 4003, "bad auth frame"); return; }
      const given = String(first?.deviceKey ?? "");
      const givenHash = given ? await sha256(given) : "";
      // Re-check after the async hash: /kick, alarm, or a newer connection may have retired `ws` while awaiting.
      const current = this.meta(ws);
      if (!this.isOpen(ws) || current.authed || current.keyHash !== m.keyHash) return;
      if (!given || !timingSafeEqual(givenHash, m.keyHash)) {
        this.retire(ws, 4003, "device key mismatch");
        return;
      }
      this.replaceOthers(ws);
      ws.serializeAttachment({ authed: true, colo: current.colo } satisfies WsAttachment);
      try { ws.send(JSON.stringify({ authed: true })); } catch { /* closing */ }
      this.state.waitUntil(Promise.all([
        this.state.storage.put("desk_colo", String(current.colo ?? "")),
        this.scheduleAlarm(),
      ]));
      return;
    }

    let reply: { id?: string; status?: number; body?: string; ms?: number };
    try { reply = JSON.parse(message); } catch { return; }
    const p = reply.id ? this.pending.get(reply.id) : undefined;
    if (!p || p.ws !== ws) return;
    this.pending.delete(reply.id!);
    clearTimeout(p.timer);
    const status = reply.status ?? 502;
    const isEncrypted = typeof reply.body === "string" && reply.body.startsWith("e1.");
    p.resolve(new Response(reply.body ?? null, {
      status,
      headers: {
        "Content-Type": isEncrypted ? "text/plain; charset=utf-8" : "application/json; charset=utf-8",
        "X-Desk-Ms": String(Number(reply.ms) || 0),
      },
    }));
  }

  async webSocketClose(ws: WebSocket, code: number): Promise<void> {
    try { ws.serializeAttachment({ authed: false } satisfies WsAttachment); } catch { /* closing */ }
    try { ws.close(code === 1005 || code === 1006 ? 1000 : code, "bye"); } catch { /* closing */ }
    this.failFor(ws, "the computer disconnected");
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    try { ws.serializeAttachment({ authed: false } satisfies WsAttachment); } catch { /* closing */ }
    this.failFor(ws, "the computer connection failed");
  }

  private failFor(ws: WebSocket, reason: string) {
    for (const [id, p] of this.pending) {
      if (p.ws !== ws) continue;
      clearTimeout(p.timer);
      p.resolve(json(502, { error: `${reason}; the action may or may not have happened`, code: "disconnected" }));
      this.pending.delete(id);
    }
  }
}

class HttpError extends Error {
  constructor(public status: number, public code: string, message: string) { super(message); }
}

async function readJson(request: Request): Promise<Record<string, unknown>> {
  try {
    const v = await request.json();
    if (v && typeof v === "object") return v as Record<string, unknown>;
  } catch { /* fall through */ }
  throw new HttpError(400, "bad_request", "Bad request");
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json; charset=utf-8" } });
}

function hex(buf: ArrayBuffer | Uint8Array): string {
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function randomB64(bytes: number): string {
  const s = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(bytes))));
  return s.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function sha256(s: string): Promise<string> {
  return hex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)));
}

function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}
