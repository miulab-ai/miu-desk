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
 *                                 text frame `{"deviceKey": "..."}` (for Node 22 built-in WebSocket)
 *   POST   /d/<deviceId>/rpc      remote client, `Content-Type: text/plain`, body `e1.<ciphertext>`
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
  const desk = env.DESK.get(env.DESK.idFromName(id));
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

type Pending = { resolve: (r: Response) => void; timer: ReturnType<typeof setTimeout> };

export class Desk implements DurableObject {
  private pending = new Map<string, Pending>();
  private unauthed = new WeakMap<WebSocket, { keyHash: string; timer: ReturnType<typeof setTimeout> }>();

  constructor(private state: DurableObjectState, private env: Env) {
    state.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

  async fetch(request: Request): Promise<Response> {
    switch (new URL(request.url).pathname) {
      case "/connect": return this.attach(request);
      case "/rpc": return this.forward(request);
      case "/kick":
        for (const ws of this.state.getWebSockets()) ws.close(4001, "device key changed");
        return new Response(null, { status: 204 });
    }
    return new Response("not found", { status: 404 });
  }

  private authedSockets(): WebSocket[] {
    return this.state.getWebSockets().filter((ws) => ws.deserializeAttachment()?.authed === true);
  }

  private attach(request: Request): Response {
    if (request.headers.get("Upgrade") !== "websocket") return new Response("expected websocket", { status: 426 });
    const keyHash = request.headers.get("X-Desk-Key-Hash") ?? "";
    const preAuthed = request.headers.get("X-Desk-PreAuthed") === "1";
    const pair = new WebSocketPair();
    const server = pair[1];
    this.state.acceptWebSocket(server);
    if (preAuthed) {
      for (const old of this.state.getWebSockets()) if (old !== server) old.close(4000, "replaced by a newer connection");
      server.serializeAttachment({ authed: true });
      this.state.waitUntil(Promise.all([
        this.state.storage.put("desk_colo", request.headers.get("X-Relay-Colo") ?? ""),
        this.state.storage.setAlarm(Date.now() + KEEPALIVE_MS),
      ]));
    } else {
      server.serializeAttachment({ authed: false, colo: request.headers.get("X-Relay-Colo") ?? "" });
      const timer = setTimeout(() => {
        if (this.unauthed.has(server)) {
          this.unauthed.delete(server);
          try { server.close(4003, "auth timeout"); } catch { /* closing */ }
        }
      }, AUTH_TIMEOUT_MS);
      this.unauthed.set(server, { keyHash, timer });
    }
    return new Response(null, { status: 101, webSocket: pair[0] });
  }

  async alarm(): Promise<void> {
    const sockets = this.authedSockets();
    if (sockets.length === 0) return;
    if (this.env.MOVED) {
      for (const ws of sockets) { try { ws.close(1012, "moved"); } catch { /* closing */ } }
      return;
    }
    for (const ws of sockets) { try { ws.send("k"); } catch { /* closing */ } }
    await this.state.storage.setAlarm(Date.now() + KEEPALIVE_MS);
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
      this.pending.set(id, { resolve, timer });
    });
    try {
      socket.send(JSON.stringify({ id, body }));
    } catch {
      const p = this.pending.get(id);
      if (p) { clearTimeout(p.timer); this.pending.delete(id); }
      try { socket.close(1011, "gone"); } catch { /* already closed */ }
      return json(503, { error: "the computer is offline", code: "desk_offline" });
    }
    return answer;
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    if (typeof message !== "string") return;
    const auth = this.unauthed.get(ws);
    if (auth) {
      clearTimeout(auth.timer);
      this.unauthed.delete(ws);
      let first: { deviceKey?: string };
      try { first = JSON.parse(message); } catch { ws.close(4003, "bad auth frame"); return; }
      const given = String(first?.deviceKey ?? "");
      if (!given || !timingSafeEqual(await sha256(given), auth.keyHash)) {
        ws.close(4003, "device key mismatch");
        return;
      }
      for (const old of this.state.getWebSockets()) if (old !== ws) old.close(4000, "replaced by a newer connection");
      const meta = ws.deserializeAttachment() || {};
      ws.serializeAttachment({ authed: true });
      this.state.waitUntil(Promise.all([
        this.state.storage.put("desk_colo", String(meta.colo ?? "")),
        this.state.storage.setAlarm(Date.now() + KEEPALIVE_MS),
      ]));
      return;
    }

    if (ws.deserializeAttachment()?.authed !== true) { ws.close(4003, "unauthorized"); return; }
    let reply: { id?: string; status?: number; body?: string; ms?: number };
    try { reply = JSON.parse(message); } catch { return; }
    const p = reply.id ? this.pending.get(reply.id) : undefined;
    if (!p) return;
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
    const auth = this.unauthed.get(ws);
    if (auth) { clearTimeout(auth.timer); this.unauthed.delete(ws); }
    try { ws.close(code === 1005 || code === 1006 ? 1000 : code, "bye"); } catch { /* closing */ }
    this.failAll("the computer disconnected");
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    const auth = this.unauthed.get(ws);
    if (auth) { clearTimeout(auth.timer); this.unauthed.delete(ws); }
    this.failAll("the computer connection failed");
  }

  private failAll(reason: string) {
    if (this.authedSockets().length > 0) return;
    for (const [id, p] of this.pending) {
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
