// A hand-off the owner can take from anywhere: a link that shows one window of this Mac in
// their browser and passes their clicks and typing back to it.
//
// Three parties. This file is the host: a small process on the Mac, started by handOff() and
// stopped by takeBack(). It gets the window from Miu Desk and sends the owner's input back to
// Miu Desk (needs Node 22 or newer, for its WebSocket).
//
// The window and the input go straight between the Mac and the owner's browser when the two can
// reach each other (WebRTC: on the same network, or through most home routers); the relay then
// only introduces them. A window of the Mac then goes as video (H.264 from the Mac's hardware
// encoder, played by the browser's <video>), and input on a data channel beside it. When the two
// cannot reach each other, or for a browser tab, the window goes as pictures (the whole of it,
// then the parts that change), through the relay if need be, which is slower. Direct connections
// need the optional package node-datachannel.
//
// The relay (relay/handoff-relay.mjs, on a machine both sides can reach) passes messages between
// the host and the owner's browser. Both connect out to it, so the Mac opens no port. Everything
// is sealed with a key that exists only here and in the part of the link after #, which a
// browser does not send to any server: the relay sees neither the window nor what is typed. The
// video is encrypted by WebRTC between the two ends, whose fingerprints cross the relay sealed.
//
// What the owner types goes to the window as key events. It is not printed, logged or returned,
// so it never reaches the agent.
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { HOME, RUN, DESK_SOCK, HOLDER, EGO, chord, readJson, rpc } from "./base.mjs";

const MINUTES = 15;
const file = join(RUN, `handoff-${HOLDER.replace(/[^\w.-]+/g, "_")}.json`);
const b64 = (buf) => Buffer.from(buf).toString("base64url");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Where hand-offs meet, and `handoff.done`: a shell command run when the owner presses "done" (it gets MIU_USE_HOLDER, the task that handed off, so that whatever waits for the owner can be told).
 * Where hand-offs meet: `handoff.relay` in config.json is the address this Mac connects to, `handoff.link` the one the owner's browser uses (the same unless set). Unset: no links. */
function relay() {
  const conf = readJson(join(HOME, "config.json"), {})?.handoff || {};
  const base = (process.env.MIU_USE_RELAY || conf.relay || "").replace(/\/+$/, "");
  const stun = Array.isArray(conf.stun) ? conf.stun : ["stun:stun.miwifi.com:3478", "stun:stun.cloudflare.com:3478"];
  return base ? { base, stun, onDone: process.env.MIU_USE_HANDOFF_DONE || (typeof conf.done === "string" ? conf.done : ""), link: (process.env.MIU_USE_RELAY_LINK || conf.link || base).replace(/\/+$/, "") } : null;
}

/** Starts the host for one Mac window ({ window }) or one browser tab ({ kind: "tab", space, label }). Returns { url, minutes }, or null when no relay is configured. */
export async function startHandoff({ kind = "mac", window, space, label, app, reason = "" }) {
  const r = relay();
  if (!r) return null;
  await stopHandoff();
  const state = { id: b64(crypto.randomBytes(18)), hostKey: b64(crypto.randomBytes(24)), key: b64(crypto.randomBytes(32)), relay: r.base, stun: r.stun, onDone: r.onDone, holder: HOLDER, kind, window, space, label, app, reason, started: Date.now(), done: false };
  fs.mkdirSync(RUN, { recursive: true });
  fs.writeFileSync(file, JSON.stringify(state), { mode: 0o600 });
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url), file], { detached: true, stdio: "ignore", env: process.env });
  child.unref();
  fs.writeFileSync(file, JSON.stringify({ ...state, pid: child.pid }), { mode: 0o600 });
  return { url: `${r.link}/h/${state.id}#k=${state.key}`, minutes: MINUTES };
}

/** Ends the hand-off in progress, if any. Returns { done } (whether the owner pressed "done"), or null. */
export async function stopHandoff() {
  const state = readJson(file, null);
  if (!state) return null;
  if (state.pid) {
    try { process.kill(state.pid, "SIGTERM"); } catch {}
    for (let i = 0; i < 20; i++) { try { process.kill(state.pid, 0); } catch { break; } await sleep(100); }
  }
  const done = readJson(file, state).done === true;
  for (const ext of [".json", ".jpg", ".png", ".log"]) { try { fs.rmSync(file.replace(/\.json$/, ext), { force: true }); } catch {} }
  return { done };
}

// ---- the host process -------------------------------------------------------------------
async function host(path) {
  const state = readJson(path, null);
  if (!state) process.exit(1);
  const key = Buffer.from(state.key, "base64url");
  const log = (text) => { try { fs.appendFileSync(path.replace(/\.json$/, ".log"), `${new Date().toISOString()} ${text}\n`); } catch {} };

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
  const frame = (head, picture = Buffer.alloc(0)) => {
    const h = Buffer.from(JSON.stringify(head));
    const n = Buffer.alloc(4);
    n.writeUInt32BE(h.length);
    return seal(Buffer.concat([n, h, picture]));
  };

  // One connection out to the relay, kept open: pictures go up it, the owner's input comes down.
  let ws = null, watching = false, over = false, lastHash = "";
  let pc = null, dc = null;                              // the direct connection, when there is one
  let seq = 0, acked = 0, needFull = true, lastSend = 0; // pictures sent, pictures the browser has shown
  let wake = () => {};
  const nap = (ms) => new Promise((r) => { const t = setTimeout(r, ms); wake = () => { clearTimeout(t); r(); }; });
  const up = () => ws && ws.readyState === 1;
  const direct = () => { try { return !!dc && dc.isOpen(); } catch { return false; } };
  // A picture or a notice to the browser: straight to it when connected, else through the relay.
  // The direct channel carries it in pieces of 16 KB, each led by one byte: 1 on the last piece.
  const toBrowser = (buf) => {
    if (direct()) { for (let at = 0; at < buf.length; at += 16000) { const end = Math.min(buf.length, at + 16000); dc.sendMessageBinary(Buffer.concat([Buffer.from([end === buf.length ? 1 : 0]), buf.subarray(at, end)])); } }
    else if (up()) ws.send(buf);
  };

  const finish = async (message, done = false) => {
    if (over) return;
    over = true;
    if (done) {
      fs.writeFileSync(path, JSON.stringify({ ...readJson(path, state), done: true }), { mode: 0o600 });
      if (state.onDone) { try { spawn("/bin/sh", ["-c", state.onDone], { detached: true, stdio: "ignore", env: { ...process.env, MIU_USE_HOLDER: state.holder } }).unref(); } catch (err) { log(`done command: ${err.message}`); } }
    }
    try { toBrowser(frame({ closed: message })); if (up()) { ws.send(frame({ closed: message })); ws.send("end"); } await sleep(500); } catch {}
    log(`over: ${message}`);
    process.exit(0);
  };
  process.on("SIGTERM", () => finish("助理已经接回这个窗口，可以关掉这个页面。"));
  setTimeout(() => finish("这个链接过期了。需要的话请让助理重新发一个。"), MINUTES * 60_000);

  // ---- what is shown and operated: a window of this Mac, or a tab of the browser ----
  const shot = path.replace(/\.json$/, state.kind === "tab" ? ".png" : ".jpg");
  const desk = (req) => rpc(DESK_SOCK, { ...req, window: state.window, owner: true }, 30_000);
  // One run of the browser's own script command; the script gets A and `page`.
  const tab = (body, args = {}) => new Promise((resolve) => {
    const child = spawn(EGO, ["nodejs"], { stdio: ["pipe", "pipe", "pipe"] });
    let text = "";
    const timer = setTimeout(() => child.kill(), 30_000);
    child.stdout.on("data", (d) => (text += d));
    child.stderr.on("data", (d) => (text += d));
    child.on("error", () => { clearTimeout(timer); resolve({ ok: false, error: "browser command not found" }); });
    child.on("close", () => {
      clearTimeout(timer);
      const line = text.split("\n").find((l) => l.startsWith("\u0001r\u0001"));
      try { resolve(JSON.parse(line.slice(3))); } catch { resolve({ ok: false, error: text.trim().slice(-200) || "no result" }); }
    });
    child.stdin.end(`await 0;
const A = ${JSON.stringify({ space: state.space, label: state.label, shot, ...args })};
let R;
try { const task = await taskSpace(A.space); const page = task.page(A.label); R = { ok: true, ...(await (async () => { ${body} })()) }; }
catch (e) { R = { ok: false, error: String(e?.message || e) }; }
console.log("\\u0001r\\u0001" + JSON.stringify(R));`);
  });
  const target = state.kind === "tab" ? {
    type: "image/png",
    look: async () => { const r = await tab(`const i = await page.info(); await page.screenshot({ path: A.shot }); return { frameW: i.w, frameH: i.h, title: i.title };`); return r; },
    click: (e) => tab(`await page.mouse.click(A.x, A.y, A.opts);`, { x: e.x, y: e.y, opts: { ...(e.right ? { button: "right" } : {}), ...(e.count > 1 ? { clickCount: 2 } : {}) } }),
    drag: (e) => tab(`await page.mouse.move(A.x, A.y); await page.mouse.down(); for (let i = 1; i <= 12; i++) await page.mouse.move(A.x + (A.x2 - A.x) * i / 12, A.y + (A.y2 - A.y) * i / 12); await page.mouse.up();`, e),
    scroll: (e) => tab(`await page.mouse.move(A.x, A.y); await page.mouse.wheel(A.dx * A.unit, A.dy * A.unit);`, { ...e, unit: e.pixels ? 1 : 60 }),
    type: (e) => tab(`await page.keyboard.type(A.text);`, { text: e.text }),
    key: (e) => tab(`await page.keyboard.press(A.chord);`, { chord: chord(e.combo) }),
  } : {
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

  // The owner's input, in the order it was made.
  const queue = [];
  let busy = false, held = null;
  const pump = async () => {
    if (busy) return;
    busy = true;
    while (queue.length && !over) {
      const e = queue.shift();
      const n = (v) => Number(v) || 0;
      let out;
      if (e.t === "click") out = await target.click({ x: n(e.x), y: n(e.y), right: e.right === true, count: n(e.count) });
      else if (e.t === "drag") out = await target.drag({ x: n(e.x), y: n(e.y), x2: n(e.x2), y2: n(e.y2) });
      else if (e.t === "scroll") out = await target.scroll({ x: n(e.x), y: n(e.y), dx: Math.trunc(n(e.dx)), dy: Math.trunc(n(e.dy)), pixels: e.pixels === true });
      else if (e.t === "mouse") {
        const m = { phase: String(e.phase), x: n(e.x), y: n(e.y), right: e.right === true, count: Math.max(1, Math.min(3, n(e.count) || 1)) };
        if (target.mouse) out = await target.mouse(m);
        // Where the pointer cannot be held down (a browser tab), the three steps become one click or one drag.
        else if (m.phase === "down") held = m;
        else if (m.phase === "up" && held) {
          const from = held; held = null;
          out = Math.hypot(m.x - from.x, m.y - from.y) > 6 ? await target.drag({ x: from.x, y: from.y, x2: m.x, y2: m.y }) : await target.click({ x: m.x, y: m.y, right: from.right, count: from.count });
        }
      }
      else if (e.t === "type") out = await target.type({ text: String(e.text ?? "").slice(0, 2000) });
      else if (e.t === "key") out = await target.key({ combo: String(e.combo ?? "") });
      else if (e.t === "done") return finish("已经交还给助理，可以关掉这个页面。", true);
      if (out && !out.ok) log(`${e.t} refused: ${out.error}`);   // never the text that was typed
      wake();   // look again now, not at the next tick
    }
    busy = false;
  };

  // The direct connection. The browser asks for it and this end offers, through the relay and
  // sealed like everything else, so only the holder of the link can be the other end. It carries
  // a data channel (input, notices, pictures) and, for a window of the Mac, a video track.
  let ndc = null;
  try { ndc = (await import("node-datachannel")).default; } catch { log("node-datachannel is not installed: no direct connections, everything goes through the relay"); }
  let cast = null, videoOn = false, meta = null;
  const sendMeta = () => { if (meta) toBrowser(frame({ meta: { ...meta, app: state.app, reason: state.reason } })); };
  const stopCast = () => { const c = cast; cast = null; videoOn = false; try { c?.destroy(); } catch {} };
  // The video of the window, from Miu Desk (see Caster there) onto the track, one frame at a time.
  const startCast = (track, cfg, mine) => {
    stopCast();
    const sock = cast = net.connect(DESK_SOCK);
    const base = crypto.randomBytes(4).readUInt32BE();
    let buf = Buffer.alloc(0), frames = 0;
    sock.on("connect", () => sock.write(JSON.stringify({ cmd: "cast", window: state.window, fps: 30, bitrate: 6_000_000 }) + "\n"));
    sock.on("data", (d) => {
      buf = buf.length ? Buffer.concat([buf, d]) : d;
      while (buf.length >= 5) {
        const len = buf.readUInt32BE(0);
        if (buf.length < 4 + len) break;
        const kind = buf[4], body = buf.subarray(5, 4 + len);
        buf = buf.subarray(4 + len);
        if (cast !== sock || pc !== mine) continue;
        try {
          if (kind === 77) { meta = JSON.parse(body.toString()); sendMeta(); }
          else if (kind === 69) { log(`video: ${JSON.parse(body.toString()).error}`); }
          else if (kind === 86 && track.isOpen()) {
            cfg.timestamp = (base + Math.round(Number(body.readBigUInt64BE(1)) * 0.09)) >>> 0;
            track.sendMessageBinary(body.subarray(9));
            if (!videoOn) { videoOn = true; log("video is flowing"); }
            if (++frames % 900 === 0) log(`video: ${frames} frames`);
          }
        } catch (err) { log(`video: ${err.message}`); }
      }
    });
    const gone = () => { if (cast === sock) { cast = null; videoOn = false; needFull = true; acked = seq; wake(); } };
    sock.on("error", gone);
    sock.on("close", gone);
  };
  const keyFrame = () => { try { cast?.write("k"); } catch {} };

  const introduce = (e) => {
    if (!ndc) return;
    try {
      if (e.hello) {
        try { pc?.close(); } catch {}
        dc = null;
        stopCast();
        const mine = pc = new ndc.PeerConnection("host", { iceServers: state.stun || [], disableAutoNegotiation: true });
        mine.onLocalDescription((sdp, type) => { if (up()) ws.send(frame({ rtc: { desc: { sdp, type } } })); });
        mine.onLocalCandidate((candidate, mid) => { if (up()) ws.send(frame({ rtc: { cand: { candidate, sdpMid: mid } } })); });
        mine.onStateChange((s) => { if (pc === mine && (s === "failed" || s === "closed" || s === "disconnected")) { stopCast(); needFull = true; acked = seq; wake(); } });
        if (state.kind !== "tab" && e.video !== false) {
          const ssrc = 1 + crypto.randomBytes(3).readUIntBE(0, 3);
          const video = new ndc.Video("video", "SendOnly");
          video.addH264Codec(96);
          video.addSSRC(ssrc, "miu", "miu", "window");
          const track = mine.addTrack(video);
          const cfg = new ndc.RtpPacketizationConfig(ssrc, "miu", 96, 90000);
          const packetizer = new ndc.H264RtpPacketizer("StartSequence", cfg);
          packetizer.addToChain(new ndc.RtcpSrReporter(cfg));
          packetizer.addToChain(new ndc.RtcpNackResponder());
          track.setMediaHandler(packetizer);
          track.onOpen(() => { if (pc === mine) startCast(track, cfg, mine); });
          track.onClosed(() => { if (pc === mine) stopCast(); });
        }
        const ch = mine.createDataChannel("h");
        ch.onMessage((m) => { if (typeof m !== "string") incoming(Buffer.from(m)); });
        ch.onClosed(() => { if (dc === ch) { dc = null; needFull = true; acked = seq; log("direct connection closed, back to the relay"); stopCast(); wake(); } });
        ch.onOpen(() => { if (pc !== mine) return; dc = ch; needFull = true; acked = seq; log("direct connection open"); sendMeta(); wake(); });
        mine.setLocalDescription("offer");
      } else if (e.desc && pc) pc.setRemoteDescription(String(e.desc.sdp), String(e.desc.type));
      else if (e.cand && pc) pc.addRemoteCandidate(String(e.cand.candidate), String(e.cand.sdpMid ?? "0"));
    } catch (err) { log(`direct connection: ${err.message}`); }
  };

  // Something sealed from the browser, by either way.
  function incoming(buf) {
    let e;
    try { e = JSON.parse(open(buf).toString()); } catch { return; }   // not sealed with our key
    if (e.t === "ack") { acked = Math.max(acked, Math.min(seq, Number(e.n) || 0)); return wake(); }
    if (e.t === "full") { needFull = true; acked = seq; return wake(); }
    if (e.t === "ping") return toBrowser(frame({ pong: Number(e.n) || 0, direct: direct() }));
    if (e.t === "rtc") return introduce(e);
    if (e.t === "keyframe") return keyFrame();
    // A pointer on the move, or a finger scrolling: only where it has got to matters.
    const tail = queue[queue.length - 1];
    if (tail && e.t === "mouse" && e.phase === "move" && tail.t === "mouse" && tail.phase === "move") { queue[queue.length - 1] = e; return; }
    if (tail && e.t === "scroll" && e.pixels && tail.t === "scroll" && tail.pixels) { tail.dx = (Number(tail.dx) || 0) + (Number(e.dx) || 0); tail.dy = (Number(tail.dy) || 0) + (Number(e.dy) || 0); return; }
    queue.push(e);
    pump();
  }

  const connect = () => {
    if (over) return;
    const w = new WebSocket(`${state.relay.replace(/^http/, "ws")}/h/${state.id}/host`);
    w.binaryType = "arraybuffer";
    w.onopen = () => { w.send(JSON.stringify({ hostKey: state.hostKey })); ws = w; needFull = true; acked = seq; wake(); };
    w.onmessage = (m) => {
      if (typeof m.data !== "string") return incoming(Buffer.from(m.data));
      try { const c = JSON.parse(m.data); if (typeof c.watching === "boolean") { watching = c.watching; if (watching) { needFull = true; acked = seq; } wake(); } } catch {}
    };
    w.onerror = () => {};
    w.onclose = (e) => {
      if (ws === w) ws = null;
      if (e.code === 4410 || e.code === 4403) return finish("交接结束了。");
      log(`relay connection closed (${e.code}), connecting again`);
      setTimeout(connect, 1000);
    };
  };
  connect();

  // Pictures, while no video is flowing: all of the window once, then only what changed. At most two are on their way at a
  // time: the next waits until the browser says it has shown one, so a slow line shows fewer
  // pictures instead of older ones.
  let misses = 0, same = 0;
  while (!over) {
    if (!up() && !direct()) { await nap(300); continue; }
    if (!watching && !direct()) { await nap(1000); continue; }
    if (videoOn) { await nap(500); continue; }
    if (seq - acked >= 2) {
      if (Date.now() - lastSend < 4000) { await nap(40); continue; }
      acked = seq; needFull = true;   // the browser went quiet: start over with a whole picture
    }
    const full = needFull;
    const res = await target.look(full);
    if (!res?.ok) {
      log(`could not look: ${res?.error || "no answer"}`);
      if (++misses >= 3) return finish(state.kind === "tab" ? "这个网页已经关掉了。" : "这个窗口已经关掉了。");
      await sleep(700);
      continue;
    }
    misses = 0;
    let changed = !res.same, picture = null;
    if (changed) {
      try { picture = fs.readFileSync(shot); } catch { await sleep(300); continue; }
      if (!res.patch) {   // a whole picture every time (a browser tab): send it only when it differs
        const hash = crypto.createHash("sha1").update(picture).digest("hex");
        changed = full || hash !== lastHash;
        lastHash = hash;
      }
    }
    if (changed) {
      toBrowser(frame({ n: ++seq, w: res.frameW, h: res.frameH, pw: res.pixelW, ph: res.pixelH, patch: res.patch, app: state.app, title: res.title, reason: state.reason, type: target.type }, picture));
      needFull = false; lastSend = Date.now(); same = 0;
    } else same++;
    await nap(same < 40 ? 30 : 250);
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url) && process.argv[2]) {
  host(process.argv[2]).catch(() => process.exit(1));
}
