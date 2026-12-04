// miu-use: one script interface for an agent to operate a Mac's apps, an Android phone and
// browser tabs.
//
// Three layers:
//   backends   desk (the Miu Desk helper on this Mac, over a Unix socket)
//              phone (Miu Bridge on an Android phone, over HTTPS or through a broker)
//              browser (ego lite, through its ego-browser command)
//   targets    App, Phone and Tab: the same verbs (snapshot, click, type, key, scroll, wait, handOff),
//              the same selectors, a receipt for every action
//   session    what a script touched, so the state after its last action is printed without
//              being asked for, and so the next script gets a diff instead of the whole tree
//
// A broker is optional. When MIU_USE_BROKER names a Unix socket (the miumiu daemon's), devices
// are leased through it so only one task uses a screen at a time, and phone calls are made by
// it so the phone's token never reaches the agent's shell.
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";

export const HOME = process.env.MIU_USE_HOME || join(homedir(), ".miu-use");
const RUN = join(HOME, "run");
const DESK_SOCK = process.env.MIU_USE_DESK_SOCK || join(RUN, "desk.sock");
const BROKER = process.env.MIU_USE_BROKER || "";
const HOLDER = process.env.MIU_USE_HOLDER || process.env.MIU_TASK || "manual";
const OUT = process.env.MIU_USE_OUT || join(RUN, "shots");
const EGO = process.env.MIU_USE_EGO || "ego-browser";

export class UseError extends Error {
  constructor(message, code = "failed") { super(message); this.code = code; }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const readJson = (path, fallback) => { try { return JSON.parse(fs.readFileSync(path, "utf8")); } catch { return fallback; } };

// One JSON line to a Unix socket, one JSON line back. Null when nothing listens there.
function rpc(path, req, timeoutMs = 60_000) {
  return new Promise((resolve) => {
    const c = net.createConnection(path);
    let buf = "", connected = false;
    c.setTimeout(timeoutMs, () => { c.destroy(); resolve({ ok: false, error: `no answer within ${timeoutMs / 1000} s`, code: "timeout" }); });
    c.on("connect", () => { connected = true; c.write(JSON.stringify(req) + "\n"); });
    c.on("data", (d) => (buf += d));
    c.on("end", () => { try { resolve(JSON.parse(buf)); } catch { resolve({ ok: false, error: "unreadable reply", code: "failed" }); } });
    c.on("error", () => resolve(connected ? { ok: false, error: "connection lost", code: "failed" } : null));
  });
}

// ---- session --------------------------------------------------------------------------
// What every script of one holder shares: the last tree it was shown per window (for diffs).
const stateFile = join(RUN, `use-${HOLDER.replace(/[^\w.-]+/g, "_")}.json`);
const memory = readJson(stateFile, { seen: {} });
const saveMemory = () => { try { fs.mkdirSync(RUN, { recursive: true }); fs.writeFileSync(stateFile, JSON.stringify(memory)); } catch {} };

const out = [];             // what the script prints, in order
const touched = new Set();  // targets acted on since their last snapshot
const leased = new Set();
export const emit = (text) => { out.push(String(text)); process.stdout.write(String(text) + "\n"); };
// `miu-use ... | head` closes the pipe early; the script must still run to its end.
process.stdout.on("error", () => {});

async function lease(device) {
  if (!BROKER || leased.has(device)) return;
  const res = await rpc(BROKER, { op: "lease", device, holder: HOLDER });
  if (res && !res.ok) throw new UseError(res.error, res.code || "busy");
  leased.add(device);
}

// ---- selectors ------------------------------------------------------------------------
// @12 or 12 (a ref from the latest snapshot), text=Save (contains), text="Save" (exact),
// role=button[name="Save"], each optionally followed by " >> nth=N"; [x, y] is a point.
const ROLES = {
  text: ["statictext"], input: ["textfield", "textarea", "searchfield", "combobox", "securetextfield", "textbox", "searchbox"], field: ["textfield", "textarea", "searchfield", "combobox", "textbox", "searchbox"],
  link: ["link", "anchor"],
  tab: ["tab", "radiobutton"], toggle: ["checkbox", "switch", "toggle"], menu: ["menuitem", "menubutton", "popupbutton"], row: ["row", "cell"],
};

export function parseSelector(sel) {
  let s = String(sel).trim(), nth = null;
  const m = s.match(/\s*>>\s*nth=(\d+)\s*$/);
  if (m) { nth = Number(m[1]); s = s.slice(0, m.index); }
  if (/^@?\d+$/.test(s)) return { kind: "ref", ref: Number(s.replace("@", "")) };
  if (/^@?e\d+$/.test(s)) return { kind: "ref", ref: s.replace("@", "") };
  const unquote = (v) => (/^".*"$/.test(v) ? { value: v.slice(1, -1), exact: true } : { value: v, exact: false });
  if (s.startsWith("text=")) return { kind: "text", ...unquote(s.slice(5)), nth };
  const r = s.match(/^role=([\w-]+)(?:\[name=(.+)\])?$/);
  if (r) return { kind: "role", role: r[1].toLowerCase(), ...(r[2] ? unquote(r[2]) : { value: "" }), nth };
  if (s.startsWith("id=")) return { kind: "id", value: s.slice(3), nth };
  throw new UseError(`cannot read the target "${sel}". Use @12 (a ref from the snapshot), text=Save, text="Save", role=button[name="Save"], or [x, y].`, "bad_target");
}

const label = (n) => [n.title, n.desc, n.value].filter(Boolean);
const nodeLine = (n) => `@${n.id} ${n.role.toLowerCase()}${n.title ? ` "${n.title}"` : ""}${n.desc ? ` (${n.desc})` : ""}${n.value ? ` ="${n.value}"` : ""}${n.disabled ? " disabled" : ""}${n.focused ? " focused" : ""}${shown(n).length ? ` [${shown(n).join(",")}]` : ""}`;
// Web content in Safari offers ScrollToVisible on every one of its thousands of elements; listing it
// on each line adds a quarter to the printout and tells nothing apart. action() still accepts it.
const shown = (n) => (n.actions || []).filter((a) => a !== "ScrollToVisible");

export function findNodes(nodes, sel) {
  if (sel.kind === "id") throw new UseError("id= selectors exist on the phone only; on the Mac use text= or role=", "bad_target");
  const want = (sel.value || "").toLowerCase();
  const roles = sel.kind === "role" ? ROLES[sel.role] || [sel.role] : null;
  const has = (n, exact) => !want || label(n).some((t) => (exact ? t.toLowerCase() === want : t.toLowerCase().includes(want)));
  let hits = nodes.filter((n) => (!roles || roles.includes(n.role.toLowerCase())) && has(n, sel.exact));
  if (!sel.exact && want) {
    // A whole-label match beats a partial one, and something that can be pressed beats plain text.
    const whole = hits.filter((n) => has(n, true));
    if (whole.length) hits = whole;
  }
  if (sel.kind === "text" && hits.length > 1) {
    const pressable = hits.filter((n) => n.press && !n.disabled);
    if (pressable.length) hits = pressable;
  }
  return hits;
}

// ---- the Mac --------------------------------------------------------------------------
async function desk(req, timeoutMs) {
  const res = await rpc(DESK_SOCK, req, timeoutMs);
  if (res === null) throw new UseError(`Miu Desk is not running on this Mac (nothing listens at ${DESK_SOCK}). Install it with desk/install.sh; see \`miu-use status\`.`, "not_connected");
  if (!res.ok) throw new UseError(res.error, res.code || "failed");
  return res;
}

const config = () => readJson(join(HOME, "config.json"), {})?.desk || {};

class App {
  constructor(info, win) {
    this.kind = "mac";
    this.name = info.name;
    this.bundle = info.bundle;
    this.windowId = win.id;
    this.nodes = null;
    this.background = config().input === "background";
  }
  get seenKey() { return `mac:${this.windowId}`; }
  toString() { return `mac app ${this.name} (window ${this.windowId})`; }

  // A window can close under you (a dialog you answered, a panel that opened a document).
  // Then the app's front window takes its place, and the caller is told.
  async #rebind() {
    const info = await desk({ cmd: "open", app: this.bundle || this.name, launch: false });
    if (info.windows.some((w) => w.id === this.windowId)) return;
    if (!info.windows.length) throw new UseError(`${this.name} has no window on screen any more. Open one (app.menu("File > New")) or bind another app.`, "no_window");
    const was = this.windowId;
    this.windowId = info.windows[0].id;
    this.nodes = null;
    emit(`(window ${was} has closed; now on window ${this.windowId} "${info.windows[0].title}" of ${this.name})`);
  }

  async #state(extra = {}) {
    await this.#rebind();
    const res = await desk({ cmd: "state", window: this.windowId, text: true, nodes: true, ...extra });
    if (res.treeError) throw new UseError(res.treeError, "no_tree");
    this.nodes = res.nodes || [];
    this.title = res.title;
    this.frame = `${res.frameW}×${res.frameH}`;
    return res;
  }

  /** The window as text: one line per element, each with an @ref. A diff when you have seen it before. */
  async snapshot({ full = false, shot = false, quiet = false, settle = true } = {}) {
    const res = await this.#state({ settle, ...(shot ? { shot: shotPath("mac") } : {}) });
    touched.delete(this);
    const lines = Object.fromEntries(this.nodes.map((n) => [n.id, " ".repeat(Math.min(n.depth, 12)) + nodeLine(n)]));
    const before = memory.seen[this.seenKey];
    memory.seen[this.seenKey] = lines;
    saveMemory();
    const head = `mac · ${this.name} · window ${this.windowId}${this.title ? ` "${this.title}"` : ""} · ${this.frame}`;
    let body;
    const all = () => this.nodes.map((n) => lines[n.id]).join("\n") || "(this window exposes no elements; go by screenshot() and [x, y])";
    if (full || !before) body = all();
    else {
      const added = this.nodes.filter((n) => !(n.id in before)).map((n) => `+ ${lines[n.id].trim()}`);
      const changed = this.nodes.filter((n) => n.id in before && before[n.id].trim() !== lines[n.id].trim()).map((n) => `~ ${lines[n.id].trim()}`);
      const removed = Object.keys(before).filter((id) => !(id in lines)).map((id) => `- ${before[id].trim()}`);
      const n = added.length + changed.length + removed.length;
      if (!n) body = "(no change since your last snapshot)";
      else if (n > Math.max(12, this.nodes.length * 0.4)) body = all();
      else body = `${n} change${n > 1 ? "s" : ""} since your last snapshot (+ new, ~ changed, - gone; snapshot({ full: true }) for everything):\n${[...added, ...changed, ...removed].join("\n")}`;
    }
    const text = `${head}\n${body}${res.shot ? `\nscreenshot: ${res.shot}` : ""}`;
    if (!quiet) emit(text);
    return text;
  }

  /** A picture of the window, saved to a file. Its pixels are the [x, y] that click and drag take. */
  async screenshot() {
    const res = await desk({ cmd: "state", window: this.windowId, text: false, shot: shotPath("mac") });
    if (res.shotError) throw new UseError(res.shotError, "no_screenshot");
    emit(`screenshot: ${res.shot}  (${res.frameW}×${res.frameH}; click([x, y]) takes its pixels)`);
    return res.shot;
  }

  async #node(target) {
    const sel = parseSelector(target);
    if (!this.nodes) await this.#state();
    if (sel.kind === "ref") {
      const n = this.nodes.find((x) => x.id === sel.ref);
      if (!n) throw new UseError(`@${sel.ref} is not in the latest snapshot of this window (it may have gone). Take a snapshot and pick again.`, "not_found");
      return n;
    }
    let hits = findNodes(this.nodes, sel);
    if (!hits.length) { await this.#state(); hits = findNodes(this.nodes, sel); }
    if (!hits.length) throw new UseError(`nothing in ${this.name} matches ${target}. Take a snapshot to see what is there; if the window shows it but the list does not, use screenshot() and [x, y].`, "not_found");
    if (sel.nth !== null && sel.nth !== undefined) {
      if (!hits[sel.nth]) throw new UseError(`${target}: there are only ${hits.length} matches`, "not_found");
      return hits[sel.nth];
    }
    if (hits.length > 1) throw new UseError(`${target} matches ${hits.length} elements; use one of these refs, or add " >> nth=N":\n${hits.slice(0, 8).map(nodeLine).join("\n")}`, "ambiguous");
    return hits[0];
  }

  async #act(verb, what, req) {
    await lease("screen");
    await this.#rebind();
    const res = await desk({ ...req, window: this.windowId, ...(this.background ? { background: true } : {}) });
    touched.add(this);
    const receipt = `> ${verb} ${what}${res.how ? ` — ${res.how}` : ""}`;
    emit(receipt);
    return receipt;
  }

  /** Click an element or a point. { right: true } for the context menu, { count: 2 } for a double click. */
  async click(target, { right = false, count = 1 } = {}) {
    const extra = { ...(right ? { button: "right" } : {}), ...(count > 1 ? { count } : {}) };
    if (Array.isArray(target)) return this.#act("click", `[${target.join(", ")}]`, { cmd: "click", x: target[0], y: target[1], ...extra });
    const n = await this.#node(target);
    return this.#act(right ? "right-click" : count > 1 ? "double-click" : "click", nodeLine(n), { cmd: "click", index: n.id, ...extra });
  }

  /** Type at the keyboard focus, or { into: target } to focus that element first. */
  async type(text, { into } = {}) {
    const n = into !== undefined ? await this.#node(into) : null;
    return this.#act("type", `${JSON.stringify(text)}${n ? ` into ${nodeLine(n)}` : ""}`, { cmd: "type", text: String(text), ...(n ? { index: n.id } : {}) });
  }

  /** Replace the whole value of an editable element without touching the keyboard. */
  async setValue(target, value) {
    const n = await this.#node(target);
    return this.#act("set", `${nodeLine(n)} to ${JSON.stringify(value)}`, { cmd: "set", index: n.id, value: String(value) });
  }

  /** A key or shortcut: "return", "escape", "cmd+s", "cmd+shift+g", "down". */
  async key(combo, { count = 1 } = {}) {
    return this.#act("key", combo + (count > 1 ? ` ×${count}` : ""), { cmd: "key", combo, ...(count > 1 ? { count } : {}) });
  }

  /** scroll("down") shows what is further down. { at: target or [x, y], amount: lines }. */
  async scroll(direction = "down", { at, amount = 10 } = {}) {
    const d = { down: [0, amount], up: [0, -amount], right: [amount, 0], left: [-amount, 0] }[direction];
    if (!d) throw new UseError('scroll takes "down", "up", "left" or "right"', "bad_request");
    const where = Array.isArray(at) ? { x: at[0], y: at[1] } : at !== undefined ? { index: (await this.#node(at)).id } : {};
    return this.#act("scroll", direction, { cmd: "scroll", dx: d[0], dy: d[1], ...where });
  }

  async drag(from, to) {
    return this.#act("drag", `[${from.join(", ")}] to [${to.join(", ")}]`, { cmd: "drag", x: from[0], y: from[1], x2: to[0], y2: to[1] });
  }

  /** menu("File > Export…") presses a menu-bar item; menu() or menu("File") lists what is there. */
  async menu(path = "") {
    const steps = String(path).split(">").map((s) => s.trim()).filter(Boolean);
    const list = async (p) => { const res = await desk({ cmd: "menu", app: this.bundle || this.name, path: p, list: true }); emit(res.text || "(empty)"); return res.text || ""; };
    if (!steps.length) return list([]);
    await lease("screen");
    const res = await desk({ cmd: "menu", app: this.bundle || this.name, path: steps });
    if (res.text !== undefined) { emit(res.text); return res.text; }
    touched.add(this);
    const receipt = `> menu ${steps.join(" > ")} — ${res.how || "pressed"}`;
    emit(receipt);
    return receipt;
  }

  /** A secondary action an element lists in brackets after its line, e.g. action("@12", "ShowMenu"). */
  async action(target, name) {
    const n = await this.#node(target);
    return this.#act("action", `${name} on ${nodeLine(n)}`, { cmd: "action", index: n.id, name });
  }

  /** The lines of the elements that match, without acting. */
  async find(target) {
    await this.#state();
    const sel = parseSelector(target);
    const hits = sel.kind === "ref" ? this.nodes.filter((n) => n.id === sel.ref) : findNodes(this.nodes, sel);
    return hits.map(nodeLine);
  }

  /** Wait until something matches (or, with { gone: true }, until nothing does). */
  async wait(target, { gone = false, timeout = 8000 } = {}) {
    const until = Date.now() + timeout;
    for (;;) {
      const there = (await this.find(target)).length > 0;
      if (there !== gone) return true;
      if (Date.now() > until) throw new UseError(`waited ${timeout} ms and ${target} ${gone ? "is still there" : "did not appear"}. Take a snapshot to see what the window shows instead.`, "wait_timeout");
      await sleep(350);
    }
  }

  /** The app's other windows (dialogs, a second document). use.app(name, { window }) binds one. */
  async windows() {
    const info = await desk({ cmd: "open", app: this.bundle || this.name, launch: false });
    return info.windows;
  }

  /** Put the window in front of the owner for a step only they can do (a password, a payment). */
  async handOff(reason = "") {
    await desk({ cmd: "activate", window: this.windowId });
    emit(`handed off: ${this.name} is in front on the Mac's screen${reason ? ` (${reason})` : ""}.\n${HANDOFF}`);
  }
  async takeBack() { return this.snapshot({ full: true }); }
}

const HANDOFF = process.env.MIU_TASK
  ? "Now call request_human, say exactly what the owner has to do, and wait for the answer. Do not act on this target until then; afterwards call takeBack()."
  : "Tell the owner exactly what to do and wait until they say it is done. Do not act on this target until then; afterwards call takeBack().";

let shotN = 0;
function shotPath(kind, ext = "jpg") {
  fs.mkdirSync(OUT, { recursive: true });
  return join(OUT, `${kind}-${new Date().toTimeString().slice(0, 8).replace(/:/g, "")}-${++shotN}.${ext}`);
}

// ---- the phone ------------------------------------------------------------------------
let sdkPhone;
async function phoneCall(tool, args = {}) {
  if (BROKER) {
    const res = await rpc(BROKER, { op: "phone", holder: HOLDER, tool, args }, 240_000);
    if (res === null) throw new UseError("the broker that holds the phone connection is not answering, so the phone cannot be used right now. Stop here and report this; do not reach the phone any other way.", "not_connected");
    if (!res.ok) throw new UseError(res.error, res.code || "failed");
    return { data: res.data, images: (res.images || []).map((b) => Buffer.from(b, "base64")) };
  }
  const sdk = await import("../vendor/miu-bridge.mjs");
  try {
    sdkPhone ??= new sdk.Phone({ e2e: process.env.MIU_BRIDGE_E2E !== "0" });
    return await sdkPhone.call(tool, args);
  } catch (e) {
    if (e instanceof sdk.PhoneError) throw new UseError(e.code === "failed" && /MIU_BRIDGE_URL/.test(e.message) ? 'no phone is connected: in the Miu Bridge app tap "连接一个 agent", then set MIU_BRIDGE_URL and MIU_BRIDGE_TOKEN.' : e.message, e.code);
    throw e;
  }
}

class Phone {
  constructor() { this.kind = "phone"; this.name = "phone"; }
  toString() { return "the phone"; }

  // Every phone tool answers with the screen after it. Refs are shown as @e5, like the Mac's @12.
  #show(data, images, { quiet = false, shot = false } = {}) {
    touched.delete(this);
    const lines = [];
    if (data.done) lines.push(`done: ${typeof data.done === "string" ? data.done : JSON.stringify(data.done)}`);
    if (data.warning) lines.push(`WARNING: ${data.warning}`);
    if (data.notice) lines.push(`notice: ${data.notice}`);
    if (data.loading) lines.push("still loading: wait(target) for what you expect");
    const tree = String(data.snapshot ?? "").replace(/\[(e\d+)\]/g, "@$1");
    lines.push(tree ? `phone · ${tree}` : "phone · (this app exposes no elements; go by screenshot() and [x, y])");
    if (images?.length && (shot || !tree)) {
      const path = shotPath("phone");
      fs.writeFileSync(path, images[0]);
      lines.push(`screenshot: ${path}  (${data.image_width}×${data.image_height}; for [x, y] multiply its pixels by ${data.scale ?? 1})`);
    }
    const text = lines.join("\n");
    if (!quiet) emit(text);
    return text;
  }

  async #act(verb, what, tool, args) {
    await lease("phone");
    const { data, images } = await phoneCall(tool, args);
    emit(`> ${verb} ${what}`);
    this.#show(data, images);
    return data;
  }

  #target(target) {
    if (Array.isArray(target)) return { x: target[0], y: target[1] };
    const s = String(target).trim();
    return { ref: /^@e\d+/.test(s) ? s.slice(1) : s };
  }

  async snapshot({ shot = false, quiet = false } = {}) {
    const { data, images } = await phoneCall("phone_snapshot", { screenshot: shot });
    return this.#show(data, images, { quiet, shot });
  }
  async screenshot() {
    const { data, images } = await phoneCall("phone_screenshot");
    if (!images.length) throw new UseError("the phone returned no image", "no_screenshot");
    const path = shotPath("phone");
    fs.writeFileSync(path, images[0]);
    emit(`screenshot: ${path}  (${data.image_width}×${data.image_height}; for [x, y] multiply its pixels by ${data.scale ?? 1})`);
    return path;
  }
  async launch(pkg) { return this.#act("launch", pkg, "phone_launch", { package: pkg }); }
  async open(url) { return this.#act("open", url, "phone_open_url", { url }); }
  async click(target, { long = false } = {}) { return this.#act(long ? "long-press" : "click", Array.isArray(target) ? `[${target.join(", ")}]` : target, long ? "phone_long_press" : "phone_tap", this.#target(target)); }
  async type(text, { into } = {}) { return this.#act("type", JSON.stringify(text), "phone_type", { text: String(text), ...(into !== undefined ? { ref: this.#target(into).ref } : {}) }); }
  /** "back", "enter" or "home". */
  async key(key) { return this.#act("key", key, "phone_key", { key: { return: "enter", escape: "back", esc: "back" }[key] || key }); }
  /** scroll("down") shows what is further down (the finger moves up). */
  async scroll(direction = "down") {
    const swipe = { down: "up", up: "down", left: "right", right: "left" }[direction];
    if (!swipe) throw new UseError('scroll takes "down", "up", "left" or "right"', "bad_request");
    return this.#act("scroll", direction, "phone_swipe", { direction: swipe });
  }
  async drag(from, to, { ms } = {}) { return this.#act("drag", `[${from.join(", ")}] to [${to.join(", ")}]`, "phone_swipe", { x1: from[0], y1: from[1], x2: to[0], y2: to[1], ...(ms ? { duration_ms: ms } : {}) }); }
  async wait(target, { gone = false, timeout = 5000 } = {}) { return this.#act("wait", target, "phone_wait", { target: this.#target(target).ref, state: gone ? "gone" : "visible", timeout_ms: timeout }); }
  async find(target) {
    const { data } = await phoneCall("phone_snapshot", {});
    const sel = parseSelector(target);
    const lines = String(data.snapshot ?? "").split("\n").slice(1).map((l) => l.replace(/\[(e\d+)\]/g, "@$1").trim());
    if (sel.kind === "ref") return lines.filter((l) => l.startsWith(`@${sel.ref} `));
    const want = (sel.value || "").toLowerCase();
    return lines.filter((l) => (sel.kind !== "role" || l.split(" ")[1] === sel.role) && (sel.kind === "id" ? l.includes(`#${sel.value}`) : l.toLowerCase().includes(want)));
  }
  /** Give the app in front to the owner on the phone's own screen (a login, a payment, a verification). */
  async handOff(reason = "") {
    await lease("phone");
    await phoneCall("phone_handoff");
    emit(`handed off: the app is on the owner's phone screen${reason ? ` (${reason})` : ""}.\n${HANDOFF}`);
  }
  async takeBack() { return this.#act("take back", "the app", "phone_takeback", {}); }
  /** Several steps in one request, run on the phone itself (JavaScript; see notes()). */
  async script(code) { await lease("phone"); const { data } = await phoneCall("phone_script", { code }); emit(data.output ?? ""); return data.output ?? ""; }
  /** What agents have learned about apps on this phone. */
  async notes(name) {
    const { data } = name ? await phoneCall("phone_skill_read", { name }) : await phoneCall("phone_skills");
    const text = name ? data.skill ?? "" : (data.skills ?? []).map((n) => (typeof n === "string" ? n : `${n.name}  ${n.description || ""}`)).join("\n") || "(no notes yet)";
    emit(text);
    return text;
  }
}

// ---- browser tabs ---------------------------------------------------------------------
// The backend is ego lite, a Chromium that keeps an agent's tabs in a "task space" of their
// own beside the owner's. It is driven through its command: `ego-browser nodejs` runs a
// script inside the browser. Each call here is one such run (about 0.1 s of overhead).
// One holder has one task space; ego keeps tasks apart, so no lease is taken.
const MARK = "\u0001miu-use\u0001";

function ego(body, args = {}, timeoutMs = 120_000) {
  // ego runs the text as a classic script unless that is a syntax error, and in a classic script
  // `await (…)` is a call to a function named await. `await 0;` makes it a module from line one.
  const script = `await 0;
const A = ${JSON.stringify(args)};
let R;
try { R = { value: (await (async () => { ${body} })()) ?? null }; }
catch (e) { R = { error: String(e?.message || e), code: e?.code || e?.name || "failed" }; }
console.log(${JSON.stringify(MARK)} + JSON.stringify(R));`;
  return new Promise((resolve, reject) => {
    const child = spawn(EGO, ["nodejs"], { stdio: ["pipe", "pipe", "pipe"] });
    let text = "";
    const timer = setTimeout(() => { child.kill(); reject(new UseError(`the browser did not answer within ${timeoutMs / 1000} s`, "timeout")); }, timeoutMs);
    child.stdout.on("data", (d) => (text += d));
    child.stderr.on("data", (d) => (text += d));
    child.on("error", (e) => { clearTimeout(timer); reject(new UseError(e.code === "ENOENT" ? `browser tabs need ego lite, and its command (${EGO}) was not found. Install ego lite, or set MIU_USE_EGO to the command's path.` : `could not start ${EGO}: ${e.message}`, "not_connected")); });
    child.on("close", () => {
      clearTimeout(timer);
      const lines = text.split("\n");
      const at = lines.findIndex((l) => l.startsWith(MARK));
      for (const l of lines) if (l.startsWith("[ego-browser:notice]")) emit(l);
      if (/Control of this task space is with the user/.test(text)) return reject(new UseError(WITH_OWNER, "handed_off"));
      if (at < 0) return reject(new UseError(`the browser gave no result: ${text.trim().slice(-600) || "(no output)"}`, "failed"));
      let res;
      try { res = JSON.parse(lines[at].slice(MARK.length)); } catch { return reject(new UseError("the browser's reply could not be read", "failed")); }
      if (res.error !== undefined) return reject(new UseError(res.error.replace(/^page\.\w+ failed: /, ""), res.code));
      resolve(res.value);
    });
    child.stdin.end(script);
  });
}

// One line of ego's snapshot, `    anchor "Home" [ref=33, url=https://…]`, as this file's
// `    @33 anchor "Home" (https://…)`. Only elements that can be acted on carry a ref.
function tabLine(raw) {
  const m = raw.match(/^(\s*)([\w-]+)((?: "(?:[^"\\]|\\.)*")?)(?: \[(.*)\])?$/);
  if (!m) return { text: raw };
  const [, indent, role, name, attrs = ""] = m;
  const ref = attrs.match(/(?:^|, )ref=(\d+)/)?.[1];
  const url = attrs.match(/(?:^|, )url=(.*)$/)?.[1];
  const rest = attrs.replace(/(?:^|, )url=.*$/, "").replace(/(?:^|, )ref=\d+/, "").replace(/^, /, "");
  return {
    ref: ref ? Number(ref) : undefined, role, name: name ? name.slice(2, -1) : "",
    text: `${indent}${ref ? `@${ref} ` : ""}${role}${name}${url ? ` (${url})` : ""}${rest ? ` [${rest}]` : ""}`,
  };
}

const KEYS = { cmd: "Meta", command: "Meta", meta: "Meta", ctrl: "Control", control: "Control", alt: "Alt", option: "Alt", opt: "Alt", shift: "Shift", return: "Enter", enter: "Enter", esc: "Escape", escape: "Escape", delete: "Backspace", backspace: "Backspace", up: "ArrowUp", down: "ArrowDown", left: "ArrowLeft", right: "ArrowRight", space: "Space", tab: "Tab", pageup: "PageUp", pagedown: "PageDown", home: "Home", end: "End" };
const PAGE = `const task = await taskSpace(A.space); const page = task.page(A.label);
const seen = (r) => ({ popups: (r?.popups || []).map((p) => p.label), dialog: r?.dialog ? (r.dialog.message ?? String(r.dialog)) : undefined });
const secret = () => page.evaluate("(() => { let e = document.activeElement; while (e?.shadowRoot?.activeElement) e = e.shadowRoot.activeElement; return !!e && e.tagName === 'INPUT' && e.type === 'password'; })()");
`;
const WITH_OWNER = "this task's browser tabs are with the owner (handed off, or taken over in the browser). takeBack() resumes them.";
const PASSWORD = "It is a password field. Passwords are the owner's to type: hand this step to the owner.";

class Tab {
  constructor(space, label) {
    this.kind = "tab";
    this.name = "tab";
    this.space = space;
    this.label = label;
    this.lines = null;
  }
  get seenKey() { return `tab:${this.space}:${this.label}`; }
  toString() { return `browser tab ${this.label}`; }

  #run(body, args = {}, timeoutMs) { return ego(PAGE + body, { space: this.space, label: this.label, ...args }, timeoutMs); }

  async #read({ page = false, shot } = {}) {
    const res = await this.#run(`const info = await page.info();
      const snap = await page.snapshot({ includeStableLocator: false, ...(A.whole ? { scope: "full_page" } : {}) });
      return { info, snap, shot: A.shot ? await page.screenshot({ path: A.shot }) : undefined };`, { whole: page, shot });
    const raw = String(res.snap).split("\n");
    if (raw[0]?.startsWith("[")) raw.shift();   // ego's own header: page label and task space
    this.lines = raw.filter((l) => l.trim()).map(tabLine);
    // An element is matched by its own name, or, when it has none, by the text inside it.
    const depth = (l) => l.text.length - l.text.trimStart().length;
    this.lines.forEach((l, i) => {
      l.label = l.name || "";
      if (l.label || l.ref === undefined) return;
      const inside = [];
      for (let j = i + 1; j < this.lines.length && depth(this.lines[j]) > depth(l); j++) if (this.lines[j].role === "text" && this.lines[j].name) inside.push(this.lines[j].name);
      l.label = inside.join(" ");
    });
    this.info = res.info;
    return res;
  }

  /** The page as text: one line per element; those that can be acted on start with an @ref. A diff when you have seen it before. { page: true } reads the whole document instead of what is in view. */
  async snapshot({ full = false, shot = false, quiet = false, page = false } = {}) {
    const res = await this.#read({ page, shot: shot ? shotPath("tab", "png") : undefined });
    touched.delete(this);
    const now = { url: this.info.url, refs: {}, plain: [] };
    for (const l of this.lines) { if (l.ref !== undefined) now.refs[l.ref] = l.text.trim(); else now.plain.push(l.text.trim()); }
    const before = memory.seen[this.seenKey];
    memory.seen[this.seenKey] = now;
    saveMemory();
    const head = `tab · ${this.label} · "${this.info.title}" · ${this.info.url} · ${this.info.w}×${this.info.h}`;
    const all = () => this.lines.map((l) => l.text).join("\n") || "(this page exposes no elements; go by screenshot() and [x, y])";
    let body;
    if (full || !before || before.url !== now.url) body = all();
    else {
      const added = [], changed = [];
      for (const [ref, text] of Object.entries(now.refs)) { if (!(ref in before.refs)) added.push(`+ ${text}`); else if (before.refs[ref] !== text) changed.push(`~ ${text}`); }
      const removed = Object.entries(before.refs).filter(([ref]) => !(ref in now.refs)).map(([, text]) => `- ${text}`);
      // Lines without a ref (plain text, containers) are compared as a bag of lines.
      const bag = (list) => { const m = new Map(); for (const t of list) m.set(t, (m.get(t) || 0) + 1); return m; };
      const was = bag(before.plain), is = bag(now.plain);
      for (const [t, n] of is) for (let i = was.get(t) || 0; i < n; i++) added.push(`+ ${t}`);
      for (const [t, n] of was) for (let i = is.get(t) || 0; i < n; i++) removed.push(`- ${t}`);
      const n = added.length + changed.length + removed.length;
      if (!n) body = "(no change since your last snapshot)";
      else if (n > Math.max(12, this.lines.length * 0.4)) body = all();
      else body = `${n} change${n > 1 ? "s" : ""} since your last snapshot (+ new, ~ changed, - gone; snapshot({ full: true }) for everything):\n${[...added, ...changed, ...removed].join("\n")}`;
    }
    const text = `${head}\n${body}${res.shot ? `\nscreenshot: ${res.shot}` : ""}`;
    if (!quiet) emit(text);
    return text;
  }

  /** A picture of what is in view, saved to a file. Its pixels are the [x, y] that click and drag take. */
  async screenshot() {
    const res = await this.#run(`return { info: await page.info(), shot: await page.screenshot({ path: A.shot }) };`, { shot: shotPath("tab", "png") });
    emit(`screenshot: ${res.shot}  (${res.info.w}×${res.info.h}; click([x, y]) takes its pixels)`);
    return res.shot;
  }

  // What the browser is given for a target: a ref, or a selector it resolves itself (text=…,
  // CSS, xpath=…). role=… is resolved here against the snapshot, so it means the same as on the Mac.
  async #sel(target) {
    const s = String(target).trim();
    if (/^@?\d+$/.test(s)) return { sel: `@${s.replace("@", "")}`, what: this.lines?.find((l) => l.ref === Number(s.replace("@", "")))?.text.trim() || `@${s.replace("@", "")}` };
    if (!s.startsWith("role=")) return { sel: s, what: s };
    const q = parseSelector(s), want = (q.value || "").toLowerCase();
    const roles = ROLES[q.role] ? [...ROLES[q.role], q.role] : [q.role];
    const match = () => this.lines.filter((l) => l.ref !== undefined && roles.includes(l.role.toLowerCase()) && (!want || (q.exact ? l.label.toLowerCase() === want : l.label.toLowerCase().includes(want))));
    if (!this.lines) await this.#read();
    let hits = match();
    if (!hits.length) { await this.#read({ page: true }); hits = match(); }
    if (!hits.length) throw new UseError(`nothing on the page matches ${target}. Take a snapshot to see what is there.`, "not_found");
    if (q.nth !== null && q.nth !== undefined) {
      if (!hits[q.nth]) throw new UseError(`${target}: there are only ${hits.length} matches`, "not_found");
      hits = [hits[q.nth]];
    }
    if (hits.length > 1) throw new UseError(`${target} matches ${hits.length} elements; use one of these refs, or add " >> nth=N":\n${hits.slice(0, 8).map((l) => l.text.trim()).join("\n")}`, "ambiguous");
    return { sel: `@${hits[0].ref}`, what: hits[0].text.trim() };
  }

  async #act(verb, what, body, args = {}, timeoutMs) {
    const res = await this.#run(body, args, timeoutMs);
    touched.add(this);
    const receipt = `> ${verb} ${what}`;
    emit(receipt);
    for (const label of res?.popups || []) emit(`  a new tab opened: ${label}  (use.tab({ page: "${label}" }))`);
    if (res?.dialog !== undefined) emit(`  the page shows a dialog: ${JSON.stringify(res.dialog)}  (tab.dialog("accept") or tab.dialog("dismiss"))`);
    return receipt;
  }

  /** Click an element or a point. { right: true } for the context menu, { count: 2 } for a double click. */
  async click(target, { right = false, count = 1 } = {}) {
    const verb = right ? "right-click" : count > 1 ? "double-click" : "click";
    if (Array.isArray(target)) return this.#act(verb, `[${target.join(", ")}]`, `return seen(await page.mouse.click(A.x, A.y, A.opts));`, { x: target[0], y: target[1], opts: { ...(right ? { button: "right" } : {}), ...(count > 1 ? { clickCount: count } : {}) } });
    const { sel, what } = await this.#sel(target);
    return this.#act(verb, what, `return seen(await page.click(A.sel, A.opts));`, { sel, opts: { ...(right ? { button: "right" } : {}), ...(count > 1 ? { clickCount: count } : {}) } });
  }

  /** Type at the keyboard focus, or { into: target } to focus that element first. */
  async type(text, { into } = {}) {
    const t = into !== undefined ? await this.#sel(into) : null;
    return this.#act("type", `${JSON.stringify(text)}${t ? ` into ${t.what}` : ""}`, `if (A.sel) await page.focus(A.sel);
      if (await secret()) throw Object.assign(new Error(A.refuse), { code: "refused" });
      await page.keyboard.type(A.text);`, { sel: t?.sel, text: String(text), refuse: PASSWORD });
  }

  /** Replace the whole value of a field. */
  async setValue(target, value) {
    const { sel, what } = await this.#sel(target);
    return this.#act("set", `${what} to ${JSON.stringify(value)}`, `await page.focus(A.sel);
      if (await secret()) throw Object.assign(new Error(A.refuse), { code: "refused" });
      await page.fill(A.sel, A.value);`, { sel, value: String(value), refuse: PASSWORD });
  }

  /** A key or shortcut: "return", "escape", "cmd+a", "down". */
  async key(combo, { count = 1 } = {}) {
    const chord = String(combo).split("+").map((k) => KEYS[k.trim().toLowerCase()] || k.trim()).join("+");
    return this.#act("key", combo + (count > 1 ? ` ×${count}` : ""), `for (let i = 0; i < A.count; i++) await page.keyboard.press(A.chord);`, { chord, count });
  }

  /** scroll("down") shows what is further down. { at: target or [x, y], amount: lines }. */
  async scroll(direction = "down", { at, amount = 10 } = {}) {
    const px = amount * 60;
    const d = { down: [0, px], up: [0, -px], right: [px, 0], left: [-px, 0] }[direction];
    if (!d) throw new UseError('scroll takes "down", "up", "left" or "right"', "bad_request");
    const where = Array.isArray(at) ? { x: at[0], y: at[1] } : at !== undefined ? { sel: (await this.#sel(at)).sel } : {};
    return this.#act("scroll", direction, `if (A.sel) await page.hover(A.sel);
      else { const i = await page.info(); await page.mouse.move(A.x ?? i.w / 2, A.y ?? i.h / 2); }
      await page.mouse.wheel(A.dx, A.dy);`, { ...where, dx: d[0], dy: d[1] });
  }

  /** From one point to another, or from one element onto another. */
  async drag(from, to) {
    if (Array.isArray(from) && Array.isArray(to)) return this.#act("drag", `[${from.join(", ")}] to [${to.join(", ")}]`, `await page.mouse.move(A.a[0], A.a[1]); await page.mouse.down(); await page.mouse.move(A.b[0], A.b[1]); await page.mouse.up();`, { a: from, b: to });
    const a = await this.#sel(from), b = await this.#sel(to);
    return this.#act("drag", `${a.what} onto ${b.what}`, `await page.dragAndDrop(A.a, A.b);`, { a: a.sel, b: b.sel });
  }

  /** The snapshot lines that match, without acting (the whole document is searched). */
  async find(target) {
    await this.#read({ page: true });
    const s = String(target).trim();
    if (/^@?\d+$/.test(s)) return this.lines.filter((l) => l.ref === Number(s.replace("@", ""))).map((l) => l.text.trim());
    const q = parseSelector(s), want = (q.value || "").toLowerCase();
    const roles = q.kind === "role" ? (ROLES[q.role] ? [...ROLES[q.role], q.role] : [q.role]) : null;
    return this.lines.filter((l) => l.role && (!roles || roles.includes(l.role.toLowerCase())) && (!want || (q.exact ? l.label.toLowerCase() === want : l.label.toLowerCase().includes(want)))).map((l) => l.text.trim());
  }

  /** Wait until the target is visible (or, with { gone: true }, until it is not). */
  async wait(target, { gone = false, timeout = 8000 } = {}) {
    const { sel } = await this.#sel(target).catch((e) => { if (gone && e.code === "not_found") return { sel: null }; throw e; });
    if (sel === null) return true;
    try { await this.#run(`await page.waitForSelector(A.sel, { state: A.state, timeout: A.timeout });`, { sel, state: gone ? "hidden" : "visible", timeout }, timeout + 30_000); }
    catch (e) { if (/timed out/.test(e.message)) throw new UseError(`waited ${timeout} ms and ${target} ${gone ? "is still there" : "did not appear"}.`, "wait_timeout"); throw e; }
    return true;
  }

  /** Give the task's tabs to the owner in the browser (a login, a verification, a payment). */
  async handOff(reason = "") {
    await this.#run(`await task.handOff();`);
    touched.delete(this);
    emit(`handed off: the browser tab is the owner's now${reason ? ` (${reason})` : ""}.\n${HANDOFF}`);
  }
  async takeBack() {
    const label = await ego(`const task = await takeOverTaskSpace(A.space);
      const pages = await task.pages();
      if (pages.some((p) => p.label === A.label)) return A.label;
      const user = task.userPage();
      return (user?.label ? user : await task.adopt(user ?? (await task.tabs())[0].page)).label;`, { space: this.space, label: this.label });
    this.label = label;
    memory.tab = { ...memory.tab, label };
    return this.snapshot({ full: true });
  }

  // ---- what only a browser has ----
  /** Load a URL in this tab. */
  async goto(url) { return this.#act("goto", url, `await page.goto(A.url);`, { url: String(url) }); }
  async back() { return this.#act("back", "", `await page.evaluate("history.back()"); await page.waitForLoadState().catch(() => {});`); }
  async reload() { return this.#act("reload", "", `await page.reload();`); }
  /** Run JavaScript in the page and get its JSON-serializable result: tab.eval("document.title"). */
  async eval(code) {
    const value = await this.#run(`return await page.evaluate(A.code);`, { code: String(code) });
    touched.add(this);
    emit(typeof value === "string" ? value : JSON.stringify(value, null, 2));
    return value;
  }
  /** The page's visible text. */
  async text() {
    const value = await this.#run(`return await page.evaluate("document.body ? document.body.innerText : ''");`);
    emit(value);
    return value;
  }
  /** Choose files (absolute paths) in a file input. */
  async upload(target, paths) {
    const { sel, what } = await this.#sel(target);
    return this.#act("upload", `${[paths].flat().join(", ")} to ${what}`, `await page.setInputFiles(A.sel, A.paths);`, { sel, paths: [paths].flat() });
  }
  /** Click something that starts a download and save the file; or, given a URL, fetch it with the page's cookies. { to: "/abs/dir or file" } (default: where screenshots go), { timeout: ms }. Returns the saved path. */
  async download(target, { to, timeout = 60_000 } = {}) {
    const url = typeof target === "string" && /^https?:\/\//.test(target) ? target : null;
    const t = url ? null : await this.#sel(target);
    fs.mkdirSync(OUT, { recursive: true });
    const res = await this.#run(`const fs = await import("node:fs"); const path = await import("node:path");
      const isDir = (p) => { try { return fs.statSync(p).isDirectory(); } catch { return false; } };
      const dest = (name) => (!A.to ? path.join(A.out, name) : isDir(A.to) || A.to.endsWith("/") ? path.join(A.to, name) : A.to);
      let file;
      if (A.url) {
        file = dest(decodeURIComponent(new URL(A.url).pathname.split("/").pop()) || "download");
        const r = await page.fetch(A.url, { saveAs: file, timeout: A.timeout });
        if (!r.ok) throw new Error("the server answered " + r.status + " " + (r.statusText || ""));
      } else {
        const wait = page.waitForEvent("download", { timeout: A.timeout });
        wait.catch(() => {});
        await page.click(A.sel);
        let d;
        try { d = await wait; } catch { throw Object.assign(new Error("the click was made and nothing was downloaded within " + A.timeout + " ms"), { code: "no_download" }); }
        file = dest(d.suggestedFilename() || "download");
        await d.saveAs(file);
      }
      return { file, bytes: fs.statSync(file).size };`, { sel: t?.sel, url, to, out: OUT, timeout }, timeout + 30_000);
    touched.add(this);
    emit(`> download ${url || t.what} — saved ${res.file} (${res.bytes} bytes)`);
    return res.file;
  }
  /** Answer a JavaScript dialog the page is showing: dialog("accept", "text for a prompt") or dialog("dismiss"). */
  async dialog(answer = "accept", text) {
    if (answer !== "accept" && answer !== "dismiss") throw new UseError('dialog takes "accept" or "dismiss"', "bad_request");
    return this.#act("dialog", answer, `if (A.accept) await page.acceptDialog(A.text); else await page.dismissDialog();`, { accept: answer === "accept", text });
  }
  /** Every tab of this task, as [{ label, title, url, active }]. Tabs without a label are the owner's. */
  async tabs() {
    const list = await this.#run(`return (await task.tabs()).map((t) => ({ label: t.label, title: t.title, url: t.url, active: t.active, openedBy: t.openedBy }));`);
    emit(list.map((t) => `${t.label || "(owner's)"}${t.active ? "*" : ""}  "${t.title}"  ${t.url}`).join("\n"));
    return list;
  }
  /** Close this tab. */
  async close() {
    await this.#run(`await page.close();`);
    touched.delete(this);
    delete memory.seen[this.seenKey];
    saveMemory();
    emit(`> close ${this.label}`);
  }
}

// The holder's task space: the one remembered, else one of that name, else a new one.
async function tabSpace({ page, fresh = false } = {}) {
  const res = await ego(`const spaces = await listTaskSpaces();
    let e = A.id != null ? spaces.find((s) => s.id === A.id) : undefined;
    e ??= spaces.find((s) => s.name === A.name && s.createdBy === "agent");
    if (e?.ownership === "agentDelegatedToUser") return { space: e.id, label: A.page ?? A.last ?? "p1", withOwner: true };
    const task = !e ? await taskSpace(A.name) : e.ownership === "user" ? await claimTaskSpace(e.id) : await taskSpace(e.id);
    let pages = await task.pages();
    let p;
    if (A.fresh) p = await task.newPage();
    else if (A.page) { p = pages.find((x) => x.label === A.page); if (!p) throw Object.assign(new Error("this task has no tab " + A.page + ". It has: " + (pages.map((x) => x.label).join(", ") || "none")), { code: "not_found" }); }
    else p = pages.find((x) => x.label === A.last) ?? pages[0] ?? await task.adopt((await task.tabs())[0].page);
    return { space: task.spaceId, label: p.label };`, { id: memory.tab?.space ?? null, name: `miu-use ${HOLDER}`, last: memory.tab?.label, page, fresh });
  memory.tab = { space: res.space, label: res.label };
  saveMemory();
  const tab = new Tab(res.space, res.label);
  tab.withOwner = res.withOwner === true;
  return tab;
}

// ---- what a script sees ---------------------------------------------------------------
export const use = {
  /** A Mac app by name, bundle id or path: started if needed, then bound to one of its windows. Prints the window. */
  async app(name, { window, launch = true } = {}) {
    const info = await desk({ cmd: "open", app: name, launch, background: config().input === "background" }, 30_000);
    if (!info.windows.length) throw new UseError(`${info.name} is running but shows no window, and opening it again did not bring one up. It may be a menu-bar app, or its window may be on another desktop. \`use.apps()\` lists what is on screen.`, "no_window");
    const win = window === undefined ? info.windows[0]
      : info.windows.find((w) => w.id === window || (typeof window === "string" && w.title.toLowerCase().includes(window.toLowerCase())));
    if (!win) throw new UseError(`${info.name} has no window matching ${JSON.stringify(window)}. It has: ${info.windows.map((w) => `${w.id} "${w.title}"`).join(", ")}`, "not_found");
    const app = new App(info, win);
    await app.snapshot();
    if (info.windows.length > 1) emit(`other windows of ${info.name}: ${info.windows.filter((w) => w.id !== win.id).map((w) => `${w.id} "${w.title}"`).join(", ")}  (use.app(name, { window: id }))`);
    return app;
  },
  /** The owner's Android phone. With a package name, that app is brought up first. Prints the screen. */
  async phone(pkg) {
    const phone = new Phone();
    if (pkg) await phone.launch(pkg);
    else await phone.snapshot();
    return phone;
  },
  /** A browser tab of this task. With a URL it is loaded there; without, the task's current tab is bound as it is. { new: true } opens another tab, { page: "p2" } binds that one. Prints the page. */
  async tab(url, opts = {}) {
    if (url && typeof url === "object") { opts = url; url = undefined; }
    const tab = await tabSpace({ page: opts.page, fresh: opts.new === true });
    if (tab.withOwner) { emit(`tab · ${tab.label} · ${WITH_OWNER}`); return tab; }
    if (url) await tab.goto(url);
    await tab.snapshot();
    return tab;
  },
  /** Running Mac apps and their windows. */
  async apps() { const res = await desk({ cmd: "apps" }); emit(res.text); return res.text; },
  /** Launchable apps on the phone and their package names. */
  async phoneApps(query) {
    const { data } = await phoneCall("phone_apps", { query });
    const text = (data.apps ?? []).map((a) => `${a.package}  ${a.label}${a.blocked ? "  (blocked by the owner)" : ""}`).join("\n");
    emit(text);
    return text;
  },
  /** Which devices are reachable. */
  async status() {
    const lines = [];
    const d = await rpc(DESK_SOCK, { cmd: "status" });
    lines.push(d?.ok ? `mac    Miu Desk running · display ${d.display} · accessibility ${d.accessibility ? "granted" : "NOT granted"} · screen recording ${d.screenRecording ? "granted" : "NOT granted"}` : `mac    Miu Desk is not running (${DESK_SOCK})`);
    try { const { data } = await phoneCall("phone_status"); lines.push(`phone  ${JSON.stringify(data)}`); } catch (e) { lines.push(`phone  ${e.message}`); }
    try { const n = await ego(`return (await listTaskSpaces()).length;`, {}, 15_000); lines.push(`tabs   ego lite answering · ${n} task space${n === 1 ? "" : "s"}`); } catch (e) { lines.push(`tabs   ${e.message}`); }
    emit(lines.join("\n"));
    return lines.join("\n");
  },
  /** Let other tasks use the devices and forget what this one has seen. Call it when the task is done. */
  async finish() {
    if (BROKER) for (const device of ["screen", "phone"]) await rpc(BROKER, { op: "release", device, holder: HOLDER });
    // The task's browser tabs are closed; tabs the owner opened among them are left alone.
    if (memory.tab) await ego(`const task = await taskSpace(A.space); await task.finish({ keep: [] });`, { space: memory.tab.space }).catch(() => {});
    leased.clear();
    touched.clear();
    try { fs.rmSync(stateFile, { force: true }); } catch {}
    emit("finished: devices released");
  },
  sleep,
  help() { emit(fs.readFileSync(new URL("./skill.md", import.meta.url), "utf8")); },
};

// Runs one script. Whatever it acted on and did not look at afterwards is shown at the end,
// so the caller always leaves with the state its actions produced.
export async function runScript(code, { timeoutMs = 120_000 } = {}) {
  const AsyncFunction = (async () => {}).constructor;
  const log = (...a) => emit(a.map((v) => (typeof v === "string" ? v : JSON.stringify(v, null, 2))).join(" "));
  let failed = false, timer;
  try {
    await Promise.race([
      new AsyncFunction("use", "console", code)(use, { log, error: log, warn: log, info: log }),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new UseError(`the script ran longer than ${timeoutMs / 1000} s and was stopped; split it into shorter scripts`, "timeout")), timeoutMs); }),
    ]);
  } catch (e) {
    failed = true;
    emit(`error: ${e instanceof UseError ? e.message : e?.stack || e}`);
  }
  clearTimeout(timer);
  for (const target of [...touched]) {
    try { await target.snapshot(); } catch (e) { emit(`(could not read ${target} after the last action: ${e.message})`); }
  }
  return failed ? 1 : 0;
}
