// A hand-off the owner can take from anywhere: a link that shows one window of this Mac (or the
// phone's background display) in their browser and passes their clicks, touches and typing back.
//
// Three parties. This file is the host: a small process on the Mac, started by startHandoff() and
// stopped by stopHandoff(). It gets the picture from Miu Desk (a window) or from a screen that
// streams itself (Miu Bridge's cast socket), and sends the owner's input back the same way (needs
// Node 22 or newer, for its WebSocket).
//
// A link is a window onto that screen for as long as the task it was made for lasts, not a
// one-off: it can be opened again and again, on several devices at once, and closes when the task
// ends or the agent takes the screen back. Control switches back and forth continuously on the
// page ("接管" ↔ "交给助理") without closing the link: what the owner does (opened it, operating,
// handed control back, took control, closed it) is told to the task (`handoff.event` in config.json).
//
// Each browser that opens the link reaches this Mac straight when it can (WebRTC: on the same
// network, or through most home routers); the relay then only introduces them. Video goes as
// H.264 from the hardware encoder, the phone's sound (the apps on its background display) as Opus,
// input on a data channel beside them. When a browser cannot reach the Mac, the same video and
// sound go through the relay as sealed messages, which the page decodes itself (WebCodecs); a
// window of the Mac then goes as pictures instead (the whole of it, then the parts that change).
// Direct connections need the optional package node-datachannel.
//
// The relay (relay/handoff-relay.mjs, on a machine both sides can reach) passes messages between
// the host and the browsers. Both connect out to it, so the Mac opens no port. Everything is
// sealed with a key that exists only here and in the part of the link after #, which a browser
// does not send to any server: the relay sees neither the screen nor what is typed. Direct media
// is encrypted by WebRTC between the two ends, whose fingerprints cross the relay sealed.
//
// What the owner types goes to the screen as key events. It is not printed, logged or returned,
// so it never reaches the agent.
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { HOME, RUN, DESK_SOCK, HOLDER, readJson, rpc } from "./base.mjs";

/** The longest a link stays open, whatever the task does. */
const MAX_HOURS = 12;
/** After the owner has operated and then stopped for this long, control returns to the agent automatically. */
const IDLE_MS = Number(process.env.MIU_DESK_IDLE_MS) || 120_000;
/** After an explicit page close (pagehide), wait briefly so a reload can reconnect before firing closed. */
const BYE_MS = Number(process.env.MIU_DESK_BYE_MS) || 5_000;
/** After an unannounced disconnect (backgrounded mobile browser / 2FA switch / network drop), wait longer before falling back to closed. */
const GONE_MS = Number(process.env.MIU_DESK_GONE_MS) || 120_000;
/** If a connected browser stops sending its 2s keepalive pings (half-open mobile socket), treat it as disconnected. */
const GUEST_STALE_MS = Number(process.env.MIU_DESK_GUEST_STALE_MS) || 30_000;
const file = join(RUN, `handoff-${HOLDER.replace(/[^\w.-]+/g, "_")}.json`);
const b64 = (buf) => Buffer.from(buf).toString("base64url");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const writeState = (path, obj) => {
  const tmp = `${path}.tmp.${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(obj), { mode: 0o600 });
  fs.renameSync(tmp, path);
};

/** Whether a live hand-off for this holder currently gives control to the owner. */
export function ownerHasControl() {
  const s = readJson(file, null);
  return !!(s && s.pid && alive(s.pid) && s.control === "owner");
}

/**
 * Where hand-offs meet: `handoff.relay` in config.json is the address this Mac connects to,
 * `handoff.link` the one the owner's browser uses (the same unless set). Unset: no links.
 * `handoff.event`: a shell command run for what the owner does on a link, with MIU_DESK_HOLDER (the
 * task that handed off), MIU_DESK_EVENT (opened, operating, return, takeover, idle, closed, viewers) and
 * MIU_DESK_TEXT (one sentence saying it), so that the task can be told.
 */
function relay() {
  const conf = readJson(join(HOME, "config.json"), {})?.handoff || {};
  const base = (process.env.MIU_DESK_RELAY || conf.relay || "").replace(/\/+$/, "");
  const stun = Array.isArray(conf.stun) ? conf.stun : ["stun:stun.miwifi.com:3478", "stun:stun.cloudflare.com:3478"];
  const onEvent = process.env.MIU_DESK_HANDOFF_EVENT || (typeof conf.event === "string" ? conf.event : "");
  return base ? { base, stun, onEvent, link: (process.env.MIU_DESK_RELAY_LINK || conf.link || base).replace(/\/+$/, "") } : null;
}

/**
 * Starts the host for one window of this Mac (`window`, 0 for the whole main display), or for
 * `stream`: "host:port" of a screen that sends its own video and takes touches (the cast socket of
 * Miu Bridge, through adb forward). The same screen handed off again by the same holder while its
 * link is open gives the same link. Returns { url, again }, or null when no relay is configured.
 */
export async function startHandoff({ window, app, reason = "", stream }) {
  const r = relay();
  if (!r) return null;
  const was = readJson(file, null);
  if (was && was.pid && alive(was.pid) && was.window === window && (was.stream || "") === (stream || "") && was.relay === r.base) {
    writeState(file, { ...was, app: app ?? was.app, reason: reason || was.reason });
    try { process.kill(was.pid, "SIGUSR1"); } catch {}
    return { url: `${r.link}/h/${was.id}#k=${was.key}`, again: true };
  }
  await stopHandoff();
  // A stream's source may have gone to sleep by the time someone opens the link: MIU_DESK_STREAM_WAKE is a shell command that brings it back.
  const state = { id: b64(crypto.randomBytes(18)), hostKey: b64(crypto.randomBytes(24)), key: b64(crypto.randomBytes(32)), relay: r.base, stun: r.stun, onEvent: r.onEvent, holder: HOLDER, window, app, stream, reason, wake: stream ? process.env.MIU_DESK_STREAM_WAKE || "" : "", started: Date.now(), operated: false, control: "agent" };
  fs.mkdirSync(RUN, { recursive: true });
  writeState(file, state);
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url), file], { detached: true, stdio: "ignore", env: process.env });
  child.unref();
  writeState(file, { ...state, pid: child.pid });
  return { url: `${r.link}/h/${state.id}#k=${state.key}`, again: false };
}

/**
 * Ends the hand-off in progress, if any; `why` is what the open pages then say. Returns { operated }
 * (whether the owner ever touched or typed on it), or null when there was none.
 */
export async function stopHandoff(why) {
  const state = readJson(file, null);
  if (!state) return null;
  if (why) writeState(file, { ...state, why });
  if (state.pid) {
    try { process.kill(state.pid, "SIGTERM"); } catch {}
    for (let i = 0; i < 100 && alive(state.pid); i++) await sleep(20);
    if (alive(state.pid)) {
      try { process.kill(state.pid, "SIGKILL"); } catch {}
      for (let i = 0; i < 25 && alive(state.pid); i++) await sleep(20);
    }
  }
  const operated = readJson(file, state).operated === true;
  for (const ext of [".json", ".jpg", ".log"]) { try { fs.rmSync(file.replace(/\.json$/, ext), { force: true }); } catch {} }
  return { operated };
}

// ---- the host process -------------------------------------------------------------------
async function host(path) {
  const state = readJson(path, null);
  if (!state) process.exit(1);
  const key = Buffer.from(state.key, "base64url");
  const logPath = path.replace(/\.json$/, ".log");
  const MAX_LOG_BYTES = 256 * 1024;
  const KEEP_LOG_BYTES = 64 * 1024;
  const log = (text) => {
    try {
      try {
        const st = fs.statSync(logPath);
        if (st.size > MAX_LOG_BYTES) {
          const buf = fs.readFileSync(logPath);
          fs.writeFileSync(logPath, buf.subarray(Math.max(0, buf.length - KEEP_LOG_BYTES)));
        }
      } catch {}
      fs.appendFileSync(logPath, `${new Date().toISOString()} ${text}\n`);
    } catch {}
  };
  const seal = (plain) => {
    const iv = crypto.randomBytes(12);
    const c = crypto.createCipheriv("aes-256-gcm", key, iv);
    return Buffer.concat([iv, c.update(plain), c.final(), c.getAuthTag()]);
  };
  const open = (buf) => {
    const d = crypto.createDecipheriv("aes-256-gcm", key, buf.subarray(0, 12));
    d.setAuthTag(buf.subarray(buf.length - 16));
    return Buffer.concat([d.update(buf.subarray(12, buf.length - 16)), d.final()]);
  };
  // A message for the page: 4 bytes of the length of a JSON head, the head, then any bytes (a picture, a frame).
  const frame = (head, body = Buffer.alloc(0)) => {
    const h = Buffer.from(JSON.stringify(head));
    const n = Buffer.alloc(4);
    n.writeUInt32BE(h.length);
    return seal(Buffer.concat([n, h, body]));
  };

  // Pictures sent and shown (for a window of the Mac reached through the relay), and the loop that sends them.
  let seq = 0, acked = 0, needFull = true, lastSend = 0, misses = 0, same = 0;
  let wake = () => {};
  const nap = (ms) => new Promise((r) => { const t = setTimeout(r, ms); wake = () => { clearTimeout(t); r(); }; });

  // ---- the browsers that have the link open: each its own connection ----
  // n → { pc, dc, video, audio (open tracks: { track, cfg, base }), at (last heard from) }
  const guests = new Map();
  const staleGuests = new Set();
  let ws = null, over = false;
  const up = () => ws && ws.readyState === 1;
  const isOpen = (x) => { try { return !!x && x.isOpen(); } catch { return false; } };
  // To one browser (n), or every one (0): straight when it is reached directly, else through the relay.
  // The direct channel carries a message in pieces of 16 KB, each led by one byte: 1 on the last piece.
  const MAX_WS_BUFFER = 2 * 1024 * 1024;
  const viaRelay = (n, sealed, droppable = false) => {
    if (!up()) return;
    if (droppable && ws.bufferedAmount > MAX_WS_BUFFER) return;
    const lead = Buffer.alloc(5);
    lead.writeUInt32BE(n);
    lead[4] = droppable ? 1 : 0;
    try { ws.send(Buffer.concat([lead, sealed])); }
    catch (err) { log(`relay send: ${err?.message || err}`); }
  };
  const toGuest = (n, sealed, droppable = false) => {
    const g = guests.get(n);
    if (g && isOpen(g.dc)) {
      try {
        for (let at = 0; at < sealed.length; at += 16000) {
          const end = Math.min(sealed.length, at + 16000);
          g.dc.sendMessageBinary(Buffer.concat([Buffer.from([end === sealed.length ? 1 : 0]), sealed.subarray(at, end)]));
        }
        return;
      } catch (err) {
        log(`browser ${n}: direct send failed, back to the relay (${err?.message || err})`);
        const dc = g.dc;
        g.dc = null;
        try { dc?.close(); } catch {}
        needFull = true;
      }
    }
    viaRelay(n, sealed, droppable);
  };
  const toAll = (sealed, droppable = false) => { for (const n of guests.keys()) toGuest(n, sealed, droppable); };

  // ---- continuous two-state control ("owner" ↔ "agent") and events told to the task ----
  // Never lock out the agent with `control = "owner"` while zero browsers have connected:
  // grant control immediately when the owner opens the link (`grantOnJoin`).
  let control = "agent", grantOnJoin = true;
  let operated = state.operated === true, actedInTurn = false, idleTimer = null, closedTimer = null, everOpened = false;
  const save = (patch) => { try { writeState(path, { ...readJson(path, state), ...patch }); } catch {} };
  const tell = (event, text) => {
    log(`event: ${event}`);
    if (!state.onEvent) return;
    try { spawn("/bin/sh", ["-c", state.onEvent], { detached: true, stdio: "ignore", env: { ...process.env, MIU_DESK_HOLDER: state.holder, MIU_DESK_EVENT: event, MIU_DESK_TEXT: text } }).unref(); }
    catch (err) { log(`event command: ${err.message}`); }
  };
  const clearIdle = () => { clearTimeout(idleTimer); idleTimer = null; };
  const armIdle = () => {
    clearIdle();
    if (control !== "owner" || !actedInTurn || !guests.size) return;
    idleTimer = setTimeout(() => {
      idleTimer = null;
      if (control !== "owner" || !guests.size) return;
      control = "agent";
      queue.length = 0;
      actedInTurn = false;
      save({ control: "agent" });
      broadcastStatus();
      tell("idle", `主人在交接页面上操作过,已经 ${Math.round(IDLE_MS / 1000)} 秒没有再操作,控制权已自动交回给助理。`);
    }, IDLE_MS);
  };
  const setControl = (who, { notify = true } = {}) => {
    if ((who !== "owner" && who !== "agent") || control === who) return;
    control = who;
    if (who === "agent") queue.length = 0;
    actedInTurn = false;
    clearIdle();
    save({ control });
    broadcastStatus();
    if (!notify) return;
    if (who === "agent") tell("return", "主人在交接页面上点了「交给助理」,控制权已交回给助理。");
    else tell("takeover", "主人在交接页面上点了「接管」,当前由主人控制屏幕(期间屏幕写入操作会被拒并返回 DESK_OWNER_BUSY,读屏仍可用)。");
  };
  const ownerActs = () => {
    actedInTurn = true;
    if (!operated) {
      operated = true;
      save({ operated: true });
      tell("operating", "主人开始在交接页面上操作了。");
    }
    armIdle();
  };
  const viewersChanged = (before, now, explicitBye = false) => {
    if (now > 0) {
      clearTimeout(closedTimer); closedTimer = null;
      if (before === 0 && grantOnJoin) {
        grantOnJoin = false;
        control = "owner";
        actedInTurn = false;
        clearIdle();
        save({ control });
      }
      if (actedInTurn && control === "owner" && !idleTimer) armIdle();
    }
    if (before === 0 && now > 0) {
      if (!everOpened) tell("opened", "主人打开了交接页面。");
      everOpened = true;
    }
    if (now > before && now >= 2) tell("viewers", `交接页面现在有 ${now} 处同时开着(拿到链接的人都能看、能操作)。`);
    if (now === 0 && before > 0) {
      clearIdle();
      clearTimeout(closedTimer);
      // Only fall back to `closed` if the owner still held control when leaving; if they already
      // handed control back to the agent, closing the page after watching should not interrupt it.
      if (control !== "owner") return;
      closedTimer = setTimeout(() => {
        closedTimer = null;
        if (guests.size || control !== "owner") return;
        control = "agent";
        queue.length = 0;
        actedInTurn = false;
        save({ control: "agent" });
        tell("closed", operated ? "主人关掉了交接页面(期间操作过),控制权已自动交回给助理。" : "主人打开过交接页面,未操作即关闭,控制权已自动交回给助理。");
      }, explicitBye ? BYE_MS : GONE_MS);
    }
  };

  let staleTimer = null;
  let reconnectTimer = null;
  const finish = async (message, { selfExit = false } = {}) => {
    if (over) return;
    over = true;
    clearIdle();
    clearTimeout(closedTimer);
    closedTimer = null;
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
    clearInterval(staleTimer);
    staleTimer = null;
    clearTimeout(agentTimer);
    agentTimer = null;
    if (selfExit) {
      if (control === "owner" || everOpened) {
        control = "agent";
        tell("closed", `${message} 控制权已交回给助理。`);
      }
      try {
        const cur = readJson(path, null);
        if (!cur || cur.pid === process.pid) {
          for (const ext of [".json", ".jpg"]) { try { fs.rmSync(path.replace(/\.json$/, ext), { force: true }); } catch {} }
        }
      } catch {}
    }
    try {
      if (guests.size) {
        toAll(frame({ closed: message }));
        await sleep(300);
      }
      if (up()) {
        const w = ws;
        const closed = new Promise((r) => {
          const t = setTimeout(r, 300);
          w.addEventListener("close", () => { clearTimeout(t); r(); }, { once: true });
        });
        w.send("end");
        await closed;
      }
    } catch {}
    log(`over: ${message}`);
    process.exit(0);
  };
  // Re-handed off by the same task while the link is still open: update reason/app, give control
  // back to the owner immediately if a browser is connected, or arm grantOnJoin without locking
  // out the agent while nobody has the page open.
  process.on("SIGUSR1", () => {
    const next = readJson(path, state);
    state.app = next.app ?? state.app;
    state.reason = next.reason ?? state.reason;
    actedInTurn = false;
    clearIdle();
    clearTimeout(closedTimer);
    closedTimer = null;
    if (guests.size > 0) {
      control = "owner";
      grantOnJoin = false;
    } else {
      control = "agent";
      grantOnJoin = true;
    }
    save({ control });
    sendMeta(0);
    broadcastStatus();
  });
  process.on("SIGTERM", () => finish(readJson(path, state).why || `助理已经收回${state.window === 0 ? "屏幕" : state.stream ? "手机" : "这个窗口"},可以关掉这个页面。`, { selfExit: false }));
  setTimeout(() => finish(`这个链接开了 ${MAX_HOURS} 个小时,已经关掉。需要的话请让助理重新发一个。`, { selfExit: true }), MAX_HOURS * 3600_000);

  // ---- what is shown and operated: one window of this Mac, or a screen that streams itself ----
  const shot = path.replace(/\.json$/, ".jpg");
  let cast = null, meta = null, agentAt = 0, agentTimer = null;
  // To a stream, one JSON line per action on the connection the video comes by; without video, nowhere.
  const line = (o) => { if (!cast) return { ok: false, error: "no video connection" }; try { cast.write(JSON.stringify(o) + "\n"); return { ok: true }; } catch (err) { return { ok: false, error: err.message }; } };
  const finger = (phase, x, y) => line({ t: "touch", phase, x, y });
  const streamed = {
    look: async () => ({ ok: false, error: "a stream shows itself by video only" }),
    click: (e) => (finger("down", e.x, e.y), finger("up", e.x, e.y)),
    drag: (e) => (finger("down", e.x, e.y), finger("move", e.x2, e.y2), finger("up", e.x2, e.y2)),
    scroll: (e) => line({ t: "scroll", x: e.x, y: e.y, dx: e.dx, dy: e.dy }),
    mouse: (e) => finger(e.phase, e.x, e.y),
    type: (e) => line({ t: "text", text: e.text }),
    key: (e) => line({ t: "key", combo: e.combo }),
  };
  const desk = (req) => rpc(DESK_SOCK, { ...req, window: state.window, owner: true }, 30_000);
  const target = state.stream ? streamed : {
    type: "image/jpeg",
    // The screen's own pixels (clicks stay in points), and after the first picture only what changed.
    look: (full) => desk({ cmd: "state", text: false, shot, native: true, delta: state.id, full }),
    click: (e) => desk({ cmd: "click", x: e.x, y: e.y, ...(e.right ? { button: "right" } : {}), ...(e.count > 1 ? { count: 2 } : {}) }),
    drag: (e) => desk({ cmd: "drag", x: e.x, y: e.y, x2: e.x2, y2: e.y2 }),
    scroll: (e) => desk({ cmd: "scroll", x: e.x, y: e.y, dx: e.dx, dy: e.dy, pixels: e.pixels }),
    mouse: (e) => desk({ cmd: "mouse", phase: e.phase, x: e.x, y: e.y, count: e.count, ...(e.right ? { button: "right" } : {}) }),
    type: (e) => desk({ cmd: "type", text: e.text }),
    key: (e) => desk({ cmd: "key", combo: e.combo }),
  };
  let source = "ok";   // the screen's own connection: ok, waking (its source is being woken), lost
  const status = () => ({ status: { viewers: guests.size, control, owner: control === "owner", agent: Date.now() - agentAt < 4000, source } });
  const broadcastStatus = () => toAll(frame(status()));
  const sendMeta = (n) => { if (!meta) return; const m = frame({ meta: { ...meta, app: state.app, reason: state.reason, screen: state.stream ? "phone" : state.window === 0 ? "screen" : "window", ...(state.window === 0 ? { title: "" } : {}) } }); n ? toGuest(n, m) : toAll(m); };

  // The owner's input, in the order it was made, from whichever browser.
  const MAX_QUEUE = 256;
  const queue = [];
  let busy = false;
  const pump = async () => {
    if (busy) return;
    busy = true;
    try {
      while (queue.length && !over && control === "owner") {
        const e = queue.shift();
        const n = (v) => Number(v) || 0;
        let out;
        try {
          if (e.t === "click") out = await target.click({ x: n(e.x), y: n(e.y), right: e.right === true, count: n(e.count) });
          else if (e.t === "drag") out = await target.drag({ x: n(e.x), y: n(e.y), x2: n(e.x2), y2: n(e.y2) });
          else if (e.t === "scroll") out = await target.scroll({ x: n(e.x), y: n(e.y), dx: Math.trunc(n(e.dx)), dy: Math.trunc(n(e.dy)), pixels: e.pixels === true });
          else if (e.t === "mouse") out = await target.mouse({ phase: String(e.phase), x: n(e.x), y: n(e.y), right: e.right === true, count: Math.max(1, Math.min(3, n(e.count) || 1)) });
          else if (e.t === "type") out = await target.type({ text: String(e.text ?? "").slice(0, 2000) });
          else if (e.t === "key") out = await target.key({ combo: String(e.combo ?? "") });
        } catch (err) {
          log(`${e.t} error: ${err?.message || err}`);
          continue;
        }
        if (out && !out.ok) log(`${e.t} refused: ${out.error}`);   // never the text that was typed
        wake();
      }
      if (control !== "owner") queue.length = 0;
    } finally {
      busy = false;
    }
  };

  // ---- the video (and the phone's sound), from Miu Desk (see Caster there) or the stream ----
  // Both send the same frames: 4 bytes of length, a kind (M meta, V video, A sound, S status, E error), the payload.
  // One connection whatever the number of browsers; every frame goes to each: onto its tracks when it
  // is reached directly, else sealed through the relay for the page to decode. Started while anyone
  // watches who needs it (a stream: everyone; a window: those reached directly), stopped when nobody does.
  let ndc = null;
  try { ndc = (await import("node-datachannel")).default; } catch { log("node-datachannel is not installed: no direct connections, everything goes through the relay"); }
  const [streamHost, streamPort] = String(state.stream || "").split(/:(?=\d+$)/);
  let vseq = 0, aseq = 0, frames = 0, flowing = false;
  const needsCast = () => [...guests.values()].some((g) => state.stream || g.video);
  const stopCast = () => { const c = cast; cast = null; flowing = false; try { c?.destroy(); } catch {} };
  const keyFrame = () => { if (state.stream) line({ t: "k" }); else try { cast?.write("k"); } catch {} };
  const MAX_CAST_FRAME = 8 << 20;
  const startCast = () => {
    if (cast || over) return;
    const sock = cast = state.stream ? net.connect({ host: streamHost, port: Number(streamPort) }) : net.connect(DESK_SOCK);
    let buf = Buffer.alloc(0);
    // Through adb forward a source that is not there still "connects", then closes without a word.
    let heard = false;
    sock.on("connect", () => sock.write(JSON.stringify(state.stream ? { fps: 30, bitrate: 3_000_000, maxSide: 1600, audio: true } : { cmd: "cast", window: state.window, owner: true, fps: 30, bitrate: 6_000_000 }) + "\n"));
    sock.on("data", (d) => {
      heard = true;
      if (source !== "ok") { source = "ok"; broadcastStatus(); }
      if (buf.length + d.length > MAX_CAST_FRAME * 2 + 65536) { log("video: frame buffer exceeded limit"); sock.destroy(); return; }
      buf = buf.length ? Buffer.concat([buf, d]) : d;
      while (buf.length >= 5) {
        const len = buf.readUInt32BE(0);
        if (len < 1 || len > MAX_CAST_FRAME) { log(`video: invalid frame length ${len}`); sock.destroy(); return; }
        if (buf.length < 4 + len) break;
        const kind = buf[4], body = Buffer.from(buf.subarray(5, 4 + len));
        buf = buf.subarray(4 + len);
        if (cast !== sock) continue;
        try {
          if (kind === 77) { meta = JSON.parse(body.toString()); sendMeta(0); }
          else if (kind === 83) {
            agentAt = Date.now();
            broadcastStatus();
            clearTimeout(agentTimer);
            agentTimer = setTimeout(() => { agentTimer = null; broadcastStatus(); }, 4100);
          }
          else if (kind === 69) log(`video: ${JSON.parse(body.toString()).error}`);
          else if (kind === 86) media(true, body);
          else if (kind === 65) media(false, body);
        } catch (err) { log(`video: ${err.message}`); }
      }
      buf = buf.length ? Buffer.from(buf) : Buffer.alloc(0);
    });
    const gone = () => { if (cast === sock) { if (state.stream && !heard) revive(); cast = null; flowing = false; gop = []; needFull = true; acked = seq; wake(); if (needsCast() && !over) setTimeout(startCast, 1500); } };
    sock.on("error", gone);
    sock.on("close", gone);
  };
  // The source is not there (the phone's helper rests after a while unused): wake it, at most every 20 s.
  let wokeAt = 0;
  const revive = () => {
    if (source === "ok") { source = state.wake ? "waking" : "lost"; broadcastStatus(); }
    if (!state.wake || Date.now() - wokeAt < 20_000) return;
    wokeAt = Date.now();
    log("the stream is not there: waking its source");
    try { spawn("/bin/sh", ["-c", state.wake], { detached: true, stdio: "ignore", env: { ...process.env, MIU_DESK_HOLDER: state.holder } }).unref(); } catch (err) { log(`wake: ${err.message}`); }
  };
  const keepCast = () => { if (needsCast()) startCast(); else if (cast) stopCast(); };

  // The frames since the last key frame: a still screen sends no new frame, so a browser that comes
  // late (or lost some) is given these at once instead of waiting for the screen to change.
  let gop = [];
  const replay = (n) => {
    const g = guests.get(n);
    if (!g || !gop.length) return;
    if (g.video && isOpen(g.video.track)) {
      for (const f of gop) { g.video.cfg.timestamp = (g.video.base + Math.round(f.us * 0.09)) >>> 0; try { g.video.track.sendMessageBinary(f.data); } catch {} }
    } else if (state.stream) for (const f of gop) viaRelay(n, frame({ v: f.seq, k: f.key, t: f.us }, f.data));
  };

  // One video frame (1 byte key, 8 bytes µs, H.264) or sound packet (1 byte, 8 bytes µs, Opus), to every browser.
  function media(isVideo, body) {
    const us = Number(body.readBigUInt64BE(1)), data = body.subarray(9), key = isVideo && body[0] === 1;
    if (isVideo && !flowing) { flowing = true; log("video is flowing"); }
    if (isVideo && ++frames % 900 === 0) log(`video: ${frames} frames`);
    const seq = isVideo ? ++vseq : ++aseq;
    if (isVideo) {
      if (key) gop = [];
      if (key || (gop.length && gop.length < 300)) gop.push({ seq, key, us, data: Buffer.from(data) });
      else gop = [];
    }
    let sealed = null;
    for (const [n, g] of guests) {
      const t = isVideo ? g.video : g.audio;
      if (t && isOpen(t.track)) {
        t.cfg.timestamp = (t.base + Math.round(us * (isVideo ? 0.09 : 0.048))) >>> 0;
        try { t.track.sendMessageBinary(data); } catch {}
      } else if (state.stream && !g.video) {
        // Through the relay, for the page to decode itself. Video may be dropped for a browser that is behind: it then waits for a key frame.
        sealed ??= frame(isVideo ? { v: seq, k: key, t: us } : { a: seq, t: us }, data);
        viaRelay(n, sealed, true);
      }
    }
  }

  // ---- the direct connection of one browser: it asks through the relay, sealed; this end offers ----
  const introduce = (n, e) => {
    const g = guests.get(n);
    if (!ndc || !g) return;
    try {
      if (e.hello) {
        drop(g);
        const mine = g.pc = new ndc.PeerConnection(`host-${n}`, { iceServers: state.stun || [], disableAutoNegotiation: true });
        mine.onLocalDescription((sdp, type) => viaRelay(n, frame({ rtc: { desc: { sdp, type } } })));
        mine.onLocalCandidate((candidate, mid) => viaRelay(n, frame({ rtc: { cand: { candidate, sdpMid: mid } } })));
        mine.onStateChange((s) => { if (g.pc === mine && (s === "failed" || s === "closed" || s === "disconnected")) { drop(g); needFull = true; wake(); keepCast(); } });
        const track = (audio) => {
          const ssrc = 1 + crypto.randomBytes(3).readUIntBE(0, 3);
          const m = audio ? new ndc.Audio("audio", "SendOnly") : new ndc.Video("video", "SendOnly");
          if (audio) m.addOpusCodec(111); else m.addH264Codec(96);
          m.addSSRC(ssrc, "miu", "miu", audio ? "sound" : "screen");
          const t = mine.addTrack(m);
          const cfg = new ndc.RtpPacketizationConfig(ssrc, "miu", audio ? 111 : 96, audio ? 48000 : 90000);
          const p = audio ? new ndc.RtpPacketizer(cfg) : new ndc.H264RtpPacketizer("StartSequence", cfg);
          p.addToChain(new ndc.RtcpSrReporter(cfg));
          p.addToChain(new ndc.RtcpNackResponder());
          t.setMediaHandler(p);
          const mineTrack = { track: t, cfg, base: crypto.randomBytes(4).readUInt32BE() };
          t.onOpen(() => {
            if (g.pc !== mine) return;
            if (audio) g.audio = mineTrack; else { g.video = mineTrack; keepCast(); keyFrame(); replay(n); }
          });
          t.onClosed(() => { if (audio) { if (g.audio === mineTrack) g.audio = null; } else if (g.video === mineTrack) { g.video = null; keepCast(); } });
        };
        if (e.video !== false) track(false);
        if (e.audio && state.stream) track(true);
        const ch = mine.createDataChannel("h");
        ch.onMessage((m) => { if (typeof m !== "string") incoming(n, Buffer.from(m)); });
        ch.onClosed(() => { if (g.dc === ch) { g.dc = null; needFull = true; log(`browser ${n}: direct connection closed, back to the relay`); wake(); } });
        ch.onOpen(() => { if (g.pc !== mine) return; g.dc = ch; log(`browser ${n}: direct connection open`); sendMeta(n); toGuest(n, frame(status())); needFull = true; wake(); });
        mine.setLocalDescription("offer");
      } else if (e.desc && g.pc) g.pc.setRemoteDescription(String(e.desc.sdp), String(e.desc.type));
      else if (e.cand && g.pc) g.pc.addRemoteCandidate(String(e.cand.candidate), String(e.cand.sdpMid ?? "0"));
    } catch (err) { log(`browser ${n}: direct connection: ${err.message}`); }
  };
  function drop(g) {
    const pc = g.pc;
    g.pc = null; g.dc = null; g.video = null; g.audio = null;
    try { pc?.close(); } catch {}
  }

  // Something sealed from a browser, by either way.
  function incoming(n, buf) {
    let e;
    try { e = JSON.parse(open(buf).toString()); } catch { return; }   // not sealed with our key
    let g = guests.get(n);
    if (!g && staleGuests.has(n)) {
      staleGuests.delete(n);
      const before = guests.size;
      g = { pc: null, dc: null, video: null, audio: null, bye: false, at: Date.now() };
      guests.set(n, g);
      viewersChanged(before, guests.size, false);
      sendMeta(n);
      broadcastStatus();
      keepCast();
      wake();
    }
    if (g) g.at = Date.now();
    if (e.t === "ack") { acked = Math.max(acked, Math.min(seq, Number(e.n) || 0)); return wake(); }
    if (e.t === "full") { needFull = true; acked = seq; return wake(); }
    if (e.t === "ping") return toGuest(n, frame({ pong: Number(e.n) || 0, direct: isOpen(g?.dc) }));
    if (e.t === "rtc") return introduce(n, e);
    if (e.t === "keyframe") { keyFrame(); return replay(n); }
    if (e.t === "bye") { if (g) g.bye = true; return; }
    if (e.t === "control") { setControl(e.who); return; }
    if (!["click", "drag", "scroll", "mouse", "type", "key"].includes(e.t)) return;
    if (control !== "owner") return;
    if (!(e.t === "mouse" && e.phase === "move")) ownerActs();
    // A pointer on the move, or a finger scrolling: only where it has got to matters.
    const tail = queue[queue.length - 1];
    if (tail && e.t === "mouse" && e.phase === "move" && tail.t === "mouse" && tail.phase === "move") { queue[queue.length - 1] = e; return; }
    if (tail && e.t === "scroll" && e.pixels && tail.t === "scroll" && tail.pixels) { tail.dx = (Number(tail.dx) || 0) + (Number(e.dx) || 0); tail.dy = (Number(tail.dy) || 0) + (Number(e.dy) || 0); return; }
    if (queue.length >= MAX_QUEUE) return;
    queue.push(e);
    pump();
  }

  let reconnectBackoffMs = 1000;
  const connect = () => {
    if (over) return;
    const w = new WebSocket(`${state.relay.replace(/^http/, "ws")}/h/${state.id}/host`);
    w.binaryType = "arraybuffer";
    w.onopen = () => { reconnectBackoffMs = 1000; try { w.send(JSON.stringify({ hostKey: state.hostKey })); } catch {} ws = w; needFull = true; acked = seq; wake(); };
    w.onmessage = (m) => {
      if (typeof m.data !== "string") { const b = Buffer.from(m.data); if (b.length > 4) incoming(b.readUInt32BE(0), b.subarray(4)); return; }
      let c;
      try { c = JSON.parse(m.data); } catch { return; }
      if (!Array.isArray(c.guests)) return;
      const before = guests.size;
      const now = new Set(c.guests.map(Number));
      let explicitBye = false;
      const joined = [];
      for (const [n, g] of guests) if (!now.has(n)) { if (g.bye) explicitBye = true; drop(g); guests.delete(n); }
      for (const n of [...staleGuests]) if (!now.has(n)) staleGuests.delete(n);
      for (const n of now) if (!guests.has(n) && !staleGuests.has(n)) {
        guests.set(n, { pc: null, dc: null, video: null, audio: null, bye: false, at: Date.now() });
        joined.push(n);
      }
      if (guests.size !== before) { viewersChanged(before, guests.size, explicitBye); broadcastStatus(); }
      else if (joined.length) { const st = frame(status()); for (const n of joined) toGuest(n, st); }
      for (const n of joined) {
        sendMeta(n);
        if (state.stream) { keyFrame(); replay(n); }   // a browser decoding through the relay starts at a key frame
        needFull = true; acked = seq;
      }
      keepCast();
      wake();
    };
    w.onerror = () => {};
    w.onclose = (e) => {
      if (ws === w) ws = null;
      if (over) return;
      if (e.code === 4410 || e.code === 4403) return finish("交接结束了。", { selfExit: true });
      const delay = Math.round(reconnectBackoffMs * (0.85 + Math.random() * 0.3));
      reconnectBackoffMs = Math.min(30_000, Math.round(reconnectBackoffMs * 2));
      log(`relay connection closed (${e.code}), connecting again in ${delay}ms`);
      reconnectTimer = setTimeout(() => { reconnectTimer = null; connect(); }, delay);
    };
  };
  connect();
  // Drop half-open guests whose browser stopped sending 2s keepalive pings (e.g. killed mobile WebView).
  staleTimer = setInterval(() => {
    if (over || !guests.size) return;
    const now = Date.now();
    const before = guests.size;
    let explicitBye = false;
    for (const [n, g] of [...guests]) {
      if (now - g.at <= GUEST_STALE_MS) continue;
      log(`browser ${n}: silent for ${Math.round((now - g.at) / 1000)}s, dropping`);
      if (g.bye) explicitBye = true;
      drop(g);
      guests.delete(n);
      staleGuests.add(n);
    }
    if (guests.size !== before) {
      viewersChanged(before, guests.size, explicitBye);
      broadcastStatus();
      keepCast();
      wake();
    }
  }, Math.min(5_000, Math.max(50, Math.floor(GUEST_STALE_MS / 4))));
  staleTimer.unref?.();

  // Pictures of a window of the Mac, for the browsers not getting its video: all of the window once,
  // then only what changed. At most two are on their way at a time: the next waits until a browser
  // says it has shown one, so a slow line shows fewer pictures instead of older ones.
  const wantPictures = () => !state.stream && [...guests.values()].some((g) => !g.video);
  while (!over) {
    if (!up() || !wantPictures()) { await nap(500); continue; }
    if (seq - acked >= 2) {
      if (Date.now() - lastSend < 4000) { await nap(40); continue; }
      acked = seq; needFull = true;   // the browsers went quiet: start over with a whole picture
    }
    const full = needFull;
    const res = await target.look(full);
    if (!res?.ok) {
      log(`could not look: ${res?.error || "no answer"}`);
      const windowGone = res?.code === "no_window" || /\bno window \d+ on screen\b|the window is closed/i.test(res?.error || "");
      if (windowGone) {
        if (++misses >= 3) return finish("这个窗口已经关掉了。", { selfExit: true });
      } else {
        misses = 0;
      }
      await nap(windowGone ? 700 : 1500);
      continue;
    }
    misses = 0;
    let picture = null;
    if (!res.same) {
      try { picture = await fs.promises.readFile(shot); } catch { await sleep(300); continue; }
      const sealed = frame({ n: ++seq, w: res.frameW, h: res.frameH, pw: res.pixelW, ph: res.pixelH, patch: res.patch, app: state.app, title: state.window === 0 ? "" : res.title, reason: state.reason, type: target.type }, picture);
      for (const [n, g] of guests) if (!g.video) toGuest(n, sealed);
      needFull = false; lastSend = Date.now(); same = 0;
    } else same++;
    await nap(same < 40 ? 30 : 250);
  }
}

const isMain = (() => {
  if (!process.argv[1]) return false;
  try { return fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url); }
  catch { return process.argv[1] === fileURLToPath(import.meta.url); }
})();
if (isMain && process.argv[2]) {
  host(process.argv[2]).catch(() => process.exit(1));
}
