// A hand-off the owner can take from anywhere: a link that shows one window of this Mac in
// their browser and passes their clicks and typing back to it.
//
// Three parties. This file is the host: a small process on the Mac, started by handOff() and
// stopped by takeBack(). It takes pictures of the window through Miu Desk and sends the owner's
// input back to Miu Desk (needs Node 22 or newer, for its WebSocket). The relay (relay/handoff-relay.mjs, on a machine both sides can reach)
// passes messages between the host and the owner's browser. Both connect out to it, so the Mac
// opens no port. Everything is sealed with a key that exists only here and in the part of the
// link after #, which a browser does not send to any server: the relay sees neither the
// pictures nor what is typed.
//
// What the owner types goes to the window as key events. It is not printed, logged or returned,
// so it never reaches the agent.
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { HOME, RUN, DESK_SOCK, HOLDER, EGO, chord, readJson, rpc } from "./base.mjs";

const MINUTES = 15;
const file = join(RUN, `handoff-${HOLDER.replace(/[^\w.-]+/g, "_")}.json`);
const b64 = (buf) => Buffer.from(buf).toString("base64url");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Where hand-offs meet: `handoff.relay` in config.json is the address this Mac connects to, `handoff.link` the one the owner's browser uses (the same unless set). Unset: no links. */
function relay() {
  const conf = readJson(join(HOME, "config.json"), {})?.handoff || {};
  const base = (process.env.MIU_USE_RELAY || conf.relay || "").replace(/\/+$/, "");
  return base ? { base, link: (process.env.MIU_USE_RELAY_LINK || conf.link || base).replace(/\/+$/, "") } : null;
}

/** Starts the host for one Mac window ({ window }) or one browser tab ({ kind: "tab", space, label }). Returns { url, minutes }, or null when no relay is configured. */
export async function startHandoff({ kind = "mac", window, space, label, app, reason = "" }) {
  const r = relay();
  if (!r) return null;
  await stopHandoff();
  const state = { id: b64(crypto.randomBytes(18)), hostKey: b64(crypto.randomBytes(24)), key: b64(crypto.randomBytes(32)), relay: r.base, kind, window, space, label, app, reason, started: Date.now(), done: false };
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
  let wake = () => {};
  const nap = (ms) => new Promise((r) => { const t = setTimeout(r, ms); wake = () => { clearTimeout(t); r(); }; });
  const up = () => ws && ws.readyState === 1;

  const finish = async (message, done = false) => {
    if (over) return;
    over = true;
    if (done) fs.writeFileSync(path, JSON.stringify({ ...readJson(path, state), done: true }), { mode: 0o600 });
    try { if (up()) { ws.send(frame({ closed: message })); ws.send("end"); await sleep(500); } } catch {}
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
    scroll: (e) => tab(`await page.mouse.move(A.x, A.y); await page.mouse.wheel(A.dx * 60, A.dy * 60);`, e),
    type: (e) => tab(`await page.keyboard.type(A.text);`, { text: e.text }),
    key: (e) => tab(`await page.keyboard.press(A.chord);`, { chord: chord(e.combo) }),
  } : {
    type: "image/jpeg",
    look: () => desk({ cmd: "state", text: false, shot, native: true }),   // the screen's own pixels; clicks stay in points
    click: (e) => desk({ cmd: "click", x: e.x, y: e.y, ...(e.right ? { button: "right" } : {}), ...(e.count > 1 ? { count: 2 } : {}) }),
    drag: (e) => desk({ cmd: "drag", x: e.x, y: e.y, x2: e.x2, y2: e.y2 }),
    scroll: (e) => desk({ cmd: "scroll", x: e.x, y: e.y, dx: e.dx, dy: e.dy }),
    type: (e) => desk({ cmd: "type", text: e.text }),
    key: (e) => desk({ cmd: "key", combo: e.combo }),
  };

  // The owner's input, in the order it was made.
  const queue = [];
  let busy = false;
  const pump = async () => {
    if (busy) return;
    busy = true;
    while (queue.length && !over) {
      let e;
      try { e = JSON.parse(open(queue.shift()).toString()); } catch { continue; }   // not sealed with our key
      const n = (v) => Number(v) || 0;
      if (e.t === "ping") { if (up()) ws.send(frame({ pong: n(e.n) })); continue; }   // the page measures the way here and back
      let out;
      if (e.t === "click") out = await target.click({ x: n(e.x), y: n(e.y), right: e.right === true, count: n(e.count) });
      else if (e.t === "drag") out = await target.drag({ x: n(e.x), y: n(e.y), x2: n(e.x2), y2: n(e.y2) });
      else if (e.t === "scroll") out = await target.scroll({ x: n(e.x), y: n(e.y), dx: Math.trunc(n(e.dx)), dy: Math.trunc(n(e.dy)) });
      else if (e.t === "type") out = await target.type({ text: String(e.text ?? "").slice(0, 2000) });
      else if (e.t === "key") out = await target.key({ combo: String(e.combo ?? "") });
      else if (e.t === "done") return finish("已经交还给助理，可以关掉这个页面。", true);
      if (out && !out.ok) log(`${e.t} refused: ${out.error}`);   // never the text that was typed
      wake();   // look again now, not at the next tick
    }
    busy = false;
  };

  const connect = () => {
    if (over) return;
    const w = new WebSocket(`${state.relay.replace(/^http/, "ws")}/h/${state.id}/host`);
    w.binaryType = "arraybuffer";
    w.onopen = () => { w.send(JSON.stringify({ hostKey: state.hostKey })); ws = w; lastHash = ""; wake(); };
    w.onmessage = (m) => {
      if (typeof m.data !== "string") { queue.push(Buffer.from(m.data)); return void pump(); }
      try { const c = JSON.parse(m.data); if (typeof c.watching === "boolean") { watching = c.watching; wake(); } } catch {}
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

  // Pictures: a new one whenever what is shown looks different. While the owner is watching, look
  // often, and right after each thing they do; otherwise only keep the relay's copy fresh.
  let misses = 0, same = 0;
  while (!over) {
    if (!up()) { await nap(300); continue; }
    const res = await target.look();
    if (!res?.ok) {
      log(`could not look: ${res?.error || "no answer"}`);
      if (++misses >= 3) return finish(state.kind === "tab" ? "这个网页已经关掉了。" : "这个窗口已经关掉了。");
      await sleep(700);
      continue;
    }
    misses = 0;
    let picture;
    try { picture = fs.readFileSync(shot); } catch { await sleep(300); continue; }
    const hash = crypto.createHash("sha1").update(picture).digest("hex");
    if (hash === lastHash) same++;
    else if (up() && ws.bufferedAmount < 64_000) {   // a slow line skips pictures instead of queueing them
      ws.send(frame({ w: res.frameW, h: res.frameH, app: state.app, title: res.title, reason: state.reason, type: target.type }, picture));
      lastHash = hash;
      same = 0;
    }
    await nap(!watching ? 2000 : same < 30 ? 50 : 250);
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url) && process.argv[2]) {
  host(process.argv[2]).catch(() => process.exit(1));
}
