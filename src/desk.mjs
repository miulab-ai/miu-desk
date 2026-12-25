// Miu Desk for agents: scripts that operate the apps of this Mac.
//
//   miu-desk nodejs <<'EOF'
//   const win = await app("Notes");
//   await win.click('role=button[name="New Note"]');
//   await win.keyboard.type("hello");
//   console.log(await win.snapshot());
//   EOF
//
// The shape follows a browser automation script on purpose (a window is operated like a page:
// snapshot, click, fill, press, waitForSelector, mouse, keyboard), so what an agent knows from
// there carries over. Nothing is printed unless the script prints it.
//
// Underneath is the Miu Desk helper (desk/MiuDesk.swift), reached over a Unix socket: it reads
// windows through the accessibility interface, posts input, and takes pictures.
//
// A broker is optional. When MIU_DESK_BROKER names a Unix socket (the miu daemon's), the
// screen is leased through it so only one task acts on it at a time.
import fs from "node:fs";
import { join, resolve } from "node:path";

import { HOME, RUN, DESK_SOCK, HOLDER, OUT, NAME, chord, readJson, rpc } from "./base.mjs";
import { ownerHasControl, startHandoff, stopHandoff } from "./handoff.mjs";
import { isRemote, remoteRpc } from "./remote.mjs";
export { HOME };
const BROKER = process.env.MIU_DESK_BROKER || "";

/** What went wrong, in words that say what to do next; `code` is stable for branching. */
export class DeskError extends Error {
  constructor(message, code = "DESK_FAILED") { super(message); this.name = "DeskError"; this.code = code; }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// What every script of one holder shares: the last tree it was shown per window (for { changes: true }).
const MAX_SEEN = 20;
const stateFile = join(RUN, `desk-${HOLDER.replace(/[^\w.-]+/g, "_")}.json`);
const rawMemory = readJson(stateFile, null);
const memory = rawMemory && typeof rawMemory === "object"
  ? { ...rawMemory, seen: rawMemory.seen && typeof rawMemory.seen === "object" ? rawMemory.seen : {} }
  : { seen: {} };
const saveMemory = () => {
  try {
    const keys = Object.keys(memory.seen);
    if (keys.length > MAX_SEEN) {
      for (const k of keys.slice(0, keys.length - MAX_SEEN)) delete memory.seen[k];
    }
    fs.mkdirSync(RUN, { recursive: true });
    const tmp = `${stateFile}.tmp.${process.pid}.${Date.now()}`;
    fs.writeFileSync(tmp, JSON.stringify(memory), { mode: 0o600 });
    fs.renameSync(tmp, stateFile);
  } catch {}
};

// The window this holder last bound: what `miu-desk handoff` with no app gives the owner.
const remember = (w) => { if (memory.last?.window === w.windowId) return; memory.last = { app: w.app, bundle: w.bundle, window: w.windowId }; saveMemory(); };

export const emit = (text) => { process.stdout.write(String(text) + "\n"); };
// `miu-desk ... | head` closes the pipe early; the script must still run to its end.
process.stdout.on("error", () => {});

let leased = false;
async function lease() {
  if (!BROKER || leased) return;
  const res = await rpc(BROKER, { op: "lease", device: "screen", holder: HOLDER });
  if (res && !res.ok) throw new DeskError(res.error, "DESK_BUSY");
  leased = true;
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
  if (/^(@|ref=)?\d+$/.test(s)) return { kind: "ref", ref: Number(s.replace(/^(@|ref=)/, "")) };
  if (s.startsWith("loc=role:")) s = "role=" + s.slice(9).replace(/\[name\*?=/, "[name=").replace(/'([^']*)'\]$/, '"$1"]');
  const unquote = (v) => (/^".*"$/.test(v) ? { value: v.slice(1, -1), exact: true } : { value: v, exact: false });
  if (s.startsWith("text=")) return { kind: "text", ...unquote(s.slice(5)), nth };
  const r = s.match(/^role=([\w-]+)(?:\[name=(.+)\])?$/);
  if (r) return { kind: "role", role: r[1].toLowerCase(), ...(r[2] ? unquote(r[2]) : { value: "" }), nth };
  throw new DeskError(`cannot read the selector "${sel}". Use @12 (a ref from the snapshot), text=Save, text="Save" (exact), role=button[name="Save"], optionally followed by " >> nth=N". For a point use win.mouse.click(x, y).`, "DESK_BAD_SELECTOR");
}

const label = (n) => [n.title, n.desc, n.value].filter(Boolean);
const nodeLine = (n) => `@${n.id} ${n.role.toLowerCase()}${n.title ? ` "${n.title}"` : ""}${n.desc ? ` (${n.desc})` : ""}${n.value ? ` ="${n.value}"` : ""}${n.disabled ? " disabled" : ""}${n.focused ? " focused" : ""}${shown(n).length ? ` [${shown(n).join(",")}]` : ""}`;
// Web content in Safari offers ScrollToVisible on every one of its thousands of elements; listing it
// on each line adds a quarter to the printout and tells nothing apart. action() still accepts it.
const shown = (n) => (n.actions || []).filter((a) => a !== "ScrollToVisible");

export function findNodes(nodes, sel) {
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

// ---- the helper -----------------------------------------------------------------------
const CODES = {
  not_found: "DESK_NOT_FOUND",
  no_window: "DESK_NO_WINDOW",
  timeout: "DESK_TIMEOUT",
  refused: "DESK_REFUSED",
  off_limits: "DESK_OFF_LIMITS",
  password: "DESK_PASSWORD_FIELD",
  offline: "DESK_OFFLINE",
  unauthorized: "DESK_UNAUTHORIZED",
  unreachable: "DESK_UNREACHABLE",
  busy: "DESK_BUSY",
  owner_busy: "DESK_OWNER_BUSY",
  not_running: "DESK_NOT_RUNNING",
  bad_request: "DESK_BAD_REQUEST",
};
async function desk(req, timeoutMs) {
  const res = isRemote() ? await remoteRpc(req, timeoutMs) : await rpc(DESK_SOCK, req, timeoutMs);
  if (res === null) throw new DeskError(`Miu Desk is not running on this Mac (nothing listens at ${DESK_SOCK}). Install it with desk/install.sh; \`${NAME} status\` says more.`, "DESK_NOT_RUNNING");
  if (!res.ok) throw new DeskError(res.error, CODES[res.code] || "DESK_FAILED");
  return res;
}

const config = () => readJson(join(HOME, "config.json"), {})?.desk || {};

let shotN = 0;
function fileStamp() {
  const d = new Date();
  const ms = String(d.getMilliseconds()).padStart(3, "0");
  return `${d.toISOString().slice(0, 19).replace(/[-:]/g, "").replace("T", "-")}-${ms}-${process.pid}`;
}
function shotPath() {
  fs.mkdirSync(OUT, { recursive: true });
  return join(OUT, `window-${fileStamp()}-${++shotN}.jpg`);
}

const point = (v) => Array.isArray(v) ? { x: v[0], y: v[1] } : v && typeof v === "object" && "x" in v ? { x: v.x, y: v.y } : null;

/** One window of an app. Operated like a page of a browser. */
class Window {
  #nodes = null;
  #at = null;            // where the pointer was last put, in the window's points
  #background = config().input === "background";
  constructor(info, win) {
    this.app = info.name;
    this.bundle = info.bundle;
    this.windowId = win.id;
    remember(this);
    const self = this;
    // The pointer, for what the element list does not show: x and y are pixels of screenshot().
    this.mouse = {
      async click(x, y, { button = "left", clickCount = 1 } = {}) { self.#at = { x, y }; return self.#act("mouse.click", `(${x}, ${y})`, { cmd: "click", x, y, ...(button === "right" ? { button } : {}), ...(clickCount > 1 ? { count: clickCount } : {}) }); },
      async dblclick(x, y) { return this.click(x, y, { clickCount: 2 }); },
      async move(x, y) { self.#at = { x, y }; return self.#act("mouse.move", `(${x}, ${y})`, { cmd: "mouse", phase: "move", x, y }); },
      async down({ button = "left" } = {}) { const p = self.#where(); return self.#act("mouse.down", `(${p.x}, ${p.y})`, { cmd: "mouse", phase: "down", ...p, ...(button === "right" ? { button } : {}) }); },
      async up({ button = "left" } = {}) { const p = self.#where(); return self.#act("mouse.up", `(${p.x}, ${p.y})`, { cmd: "mouse", phase: "up", ...p, ...(button === "right" ? { button } : {}) }); },
      /** Pixels: positive deltaY shows what is further down. At the pointer, or the middle of the window. */
      async wheel(deltaX, deltaY) { const p = self.#at; return self.#act("mouse.wheel", `(${deltaX}, ${deltaY})`, { cmd: "scroll", dx: Math.round(deltaX), dy: Math.round(deltaY), pixels: true, ...(p || {}) }); },
    };
    // The keyboard, at whatever has the focus in this window.
    this.keyboard = {
      async type(text, { allowPassword = false } = {}) {
        return self.#act("keyboard.type", allowPassword ? "***" : JSON.stringify(String(text)), { cmd: "type", text: String(text), ...(allowPassword ? { allowPassword: true } : {}) });
      },
      async insertText(text, opts) { return this.type(text, opts); },
      /** "Enter", "Escape", "ArrowDown", "Meta+S", "Meta+Shift+G"; the Mac's own names ("cmd+s", "return") work too. */
      async press(key, { count = 1, allowPassword = false } = {}) {
        return self.#act("keyboard.press", allowPassword ? "***" : key + (count > 1 ? ` ×${count}` : ""), { cmd: "key", combo: chord(key), ...(count > 1 ? { count } : {}), ...(allowPassword ? { allowPassword: true } : {}) });
      },
    };
  }
  get seenKey() { return `mac:${this.windowId}`; }
  toString() { return `window ${this.windowId} of ${this.app}`; }
  #where() { if (!this.#at) throw new DeskError("the pointer has not been placed in this script: call win.mouse.move(x, y) first", "DESK_BAD_REQUEST"); return this.#at; }

  // A window can close under you (a dialog you answered, a panel that opened a document).
  // Then the app's front window takes its place, and the receipt says so.
  async #rebind() {
    const info = await desk({ cmd: "open", app: this.bundle || this.app, launch: false });
    if (info.windows.some((w) => w.id === this.windowId)) return null;
    if (!info.windows.length) throw new DeskError(`${this.app} has no window on screen any more. Open one (win.menu("File > New")) or call app() again.`, "DESK_NO_WINDOW");
    const was = this.windowId;
    this.windowId = info.windows[0].id;
    remember(this);
    this.#nodes = null;
    return `window ${was} has closed; this is now window ${this.windowId} "${info.windows[0].title}" of ${this.app}`;
  }

  async #state(extra = {}) {
    const moved = await this.#rebind();
    const res = await desk({ cmd: "state", window: this.windowId, text: true, nodes: true, ...extra });
    if (res.treeError) throw new DeskError(res.treeError, "DESK_NO_TREE");
    this.#nodes = res.nodes || [];
    this.#title = res.title;
    this.#size = { width: res.frameW, height: res.frameH };
    return { ...res, moved };
  }
  #title = ""; #size = { width: 0, height: 0 };

  /** { app, bundle, windowId, title, width, height, elements }: width and height are also the size of screenshot(). */
  async info() { await this.#state({ settle: false }); return { app: this.app, bundle: this.bundle, windowId: this.windowId, title: this.#title, ...this.#size, elements: this.#nodes.length }; }
  async title() { return (await this.info()).title; }

  /**
   * The window as text: a head line, then one line per element, each led by its @ref.
   * { changes: true } gives only what differs from the snapshot before it (of this window, by this task).
   * { screenshot: true } also saves a picture and names its file in the last line. A window that
   * exposes no elements gets that picture without being asked.
   */
  async snapshot({ changes = false, screenshot = false, settle = true } = {}) {
    let res = await this.#state({ settle, ...(screenshot ? { shot: shotPath() } : {}) });
    if (!this.#nodes.length && !res.shot) res = { ...res, ...(await desk({ cmd: "state", window: this.windowId, text: false, shot: shotPath() })) };
    const lines = Object.fromEntries(this.#nodes.map((n) => [n.id, " ".repeat(Math.min(n.depth, 12)) + nodeLine(n)]));
    const before = memory.seen[this.seenKey];
    delete memory.seen[this.seenKey];
    memory.seen[this.seenKey] = lines;
    saveMemory();
    const head = `${this.app} · window ${this.windowId}${this.#title ? ` "${this.#title}"` : ""} · ${this.#size.width}×${this.#size.height}`;
    const all = () => this.#nodes.map((n) => lines[n.id]).join("\n") || "[this window exposes no elements: go by the screenshot below, win.mouse and win.keyboard]";
    let body;
    if (!changes || !before) body = all();
    else {
      const added = this.#nodes.filter((n) => !(n.id in before)).map((n) => `+ ${lines[n.id].trim()}`);
      const changed = this.#nodes.filter((n) => n.id in before && before[n.id].trim() !== lines[n.id].trim()).map((n) => `~ ${lines[n.id].trim()}`);
      const removed = Object.keys(before).filter((id) => !(id in lines)).map((id) => `- ${before[id].trim()}`);
      const n = added.length + changed.length + removed.length;
      body = n ? `[${n} change${n > 1 ? "s" : ""} since the snapshot before: + new, ~ changed, - gone]\n${[...added, ...changed, ...removed].join("\n")}` : "[no change since the snapshot before]";
    }
    return `${res.moved ? `[${res.moved}]\n` : ""}${head}\n${body}${res.shot ? `\n[screenshot: ${res.shot} (${this.#size.width}×${this.#size.height}; win.mouse takes its pixels)]` : ""}`;
  }

  /** A picture of the window, saved as a JPEG; returns the file's path. Its pixels are what win.mouse takes. { path } must be absolute. */
  async screenshot({ path } = {}) {
    if (path !== undefined && !String(path).startsWith("/")) throw new DeskError("screenshot({ path }) takes an absolute path", "DESK_BAD_REQUEST");
    await this.#rebind();
    const res = await desk({ cmd: "state", window: this.windowId, text: false, shot: path || shotPath() });
    if (res.shotError) throw new DeskError(res.shotError, "DESK_NO_SCREENSHOT");
    this.#size = { width: res.frameW, height: res.frameH };
    return res.shot;
  }

  async #node(target) {
    const sel = parseSelector(target);
    if (!this.#nodes) await this.#state();
    if (sel.kind === "ref") {
      const n = this.#nodes.find((x) => x.id === sel.ref);
      if (!n) throw new DeskError(`@${sel.ref} is not in the latest snapshot of this window (the element may have gone). Take a snapshot and pick again.`, "DESK_NOT_FOUND");
      return n;
    }
    let hits = findNodes(this.#nodes, sel);
    if (!hits.length) { await this.#state(); hits = findNodes(this.#nodes, sel); }
    if (!hits.length) throw new DeskError(`nothing in ${this.app} matches ${target}. A snapshot shows what is there; when the window shows it but the list does not, use screenshot() and win.mouse.`, "DESK_NOT_FOUND");
    if (sel.nth !== null && sel.nth !== undefined) {
      if (!hits[sel.nth]) throw new DeskError(`${target}: there are only ${hits.length} matches`, "DESK_NOT_FOUND");
      return hits[sel.nth];
    }
    if (hits.length > 1) throw new DeskError(`${target} matches ${hits.length} elements; use one of these refs, or add " >> nth=N":\n${hits.slice(0, 8).map(nodeLine).join("\n")}`, "DESK_AMBIGUOUS");
    return hits[0];
  }
  #centre(n) {
    if (n.w === undefined) throw new DeskError(`${nodeLine(n)} has no place on screen (it may be scrolled out of view)`, "DESK_NOT_ACTIONABLE");
    return { x: Math.round(n.x + n.w / 2), y: Math.round(n.y + n.h / 2) };
  }

  // Every action returns a receipt: what was dispatched and how. It does not say what the app did with it.
  // Actions never silently rebind to another window: stale refs/coordinates must not be sent to a different window.
  async #act(action, target, req) {
    if (!isRemote() && ownerHasControl()) throw new DeskError(`the owner has control on the hand-off page; wait until they hand control back, or call takeBack() / \`${NAME} takeback\` if they already left or asked you to end the link (reading the screen still works).`, "DESK_OWNER_BUSY");
    await lease();
    try {
      const res = await desk({ ...req, window: this.windowId, ...(this.#background ? { background: true } : {}) });
      return { action, target, ...(res.how ? { how: res.how } : {}) };
    } catch (e) {
      if (e instanceof DeskError && (e.code === "DESK_NO_WINDOW" || /\bno window \d+ on screen\b|the window is closed/i.test(e.message))) {
        this.#nodes = null;
        throw new DeskError(`window ${this.windowId} of ${this.app} has closed; call app(${JSON.stringify(this.app)}) or win.snapshot() before acting on another window.`, "DESK_WINDOW_CLOSED");
      }
      throw e;
    }
  }

  /** Click an element. { button: "right" } for the context menu, { clickCount: 2 } for a double click. */
  async click(target, { button = "left", clickCount = 1 } = {}) {
    const p = point(target);
    if (p) return this.mouse.click(p.x, p.y, { button, clickCount });
    const n = await this.#node(target);
    return this.#act("click", nodeLine(n), { cmd: "click", index: n.id, ...(button === "right" ? { button } : {}), ...(clickCount > 1 ? { count: clickCount } : {}) });
  }
  async dblclick(target) { return this.click(target, { clickCount: 2 }); }
  /** Put the pointer over an element. */
  async hover(target) { const n = await this.#node(target); const c = this.#centre(n); this.#at = c; return this.#act("hover", nodeLine(n), { cmd: "mouse", phase: "move", ...c }); }
  /** Give an element the keyboard focus (by clicking it). */
  async focus(target) { const n = await this.#node(target); const r = await this.#act("focus", nodeLine(n), { cmd: "click", index: n.id }); return r; }
  /** Replace the whole value of an editable element, without the keyboard. Pass { allowPassword: true } only when owner explicitly authorized entering a password. */
  async fill(target, value, { allowPassword = false } = {}) {
    const n = await this.#node(target);
    return this.#act("fill", `${nodeLine(n)} with ${allowPassword ? "***" : JSON.stringify(String(value))}`, { cmd: "set", index: n.id, value: String(value), ...(allowPassword ? { allowPassword: true } : {}) });
  }
  /** Type into an element as at the keyboard: it is focused first, and what it holds stays. Pass { allowPassword: true } only when owner explicitly authorized entering a password. */
  async type(target, text, { allowPassword = false } = {}) {
    const n = await this.#node(target);
    return this.#act("type", `${allowPassword ? "***" : JSON.stringify(String(text))} into ${nodeLine(n)}`, { cmd: "type", text: String(text), index: n.id, ...(allowPassword ? { allowPassword: true } : {}) });
  }
  /** Focus an element, then press a key: press("@12", "Enter"). */
  async press(target, key, opts) { await this.focus(target); return this.keyboard.press(key, opts); }
  /** Press the mouse on one element or point, move to another, release. */
  async dragAndDrop(from, to) {
    const a = point(from) || this.#centre(await this.#node(from)), b = point(to) || this.#centre(await this.#node(to));
    return this.#act("dragAndDrop", `(${a.x}, ${a.y}) to (${b.x}, ${b.y})`, { cmd: "drag", x: a.x, y: a.y, x2: b.x, y2: b.y });
  }
  /** Scroll an element into view where the app offers that. */
  async scrollIntoView(target) { const n = await this.#node(target); return this.#act("scrollIntoView", nodeLine(n), { cmd: "action", index: n.id, name: "ScrollToVisible" }); }

  /** The lines of the elements that match, without acting. */
  async find(target) {
    await this.#state();
    const sel = parseSelector(target);
    return (sel.kind === "ref" ? this.#nodes.filter((n) => n.id === sel.ref) : findNodes(this.#nodes, sel)).map(nodeLine);
  }
  /** Wait until an element is there ({ state: "visible" }, the default) or gone ({ state: "hidden" }). */
  async waitForSelector(target, { state = "visible", timeout = 8000 } = {}) {
    const until = Date.now() + timeout;
    for (;;) {
      const there = (await this.find(target)).length > 0;
      if (there === (state !== "hidden")) return true;
      const left = until - Date.now();
      if (left <= 0) throw new DeskError(`waited ${timeout} ms and ${target} ${state === "hidden" ? "is still there" : "did not appear"}. A snapshot shows what the window holds instead.`, "DESK_WAIT_TIMEOUT");
      await sleep(Math.min(300, left));
    }
  }
  async waitForTimeout(ms) { await sleep(ms); }

  /** menu("File > Export…") presses a menu-bar item and returns a receipt; menu() and menu("File") return what is listed there. */
  async menu(path = "") {
    const steps = String(path).split(">").map((s) => s.trim()).filter(Boolean);
    if (!steps.length) return (await desk({ cmd: "menu", app: this.bundle || this.app, path: [], list: true })).text || "";
    if (steps.length >= 2 && !isRemote() && ownerHasControl()) throw new DeskError(`the owner has control on the hand-off page; wait until they hand control back, or call takeBack() / \`${NAME} takeback\` if they already left or asked you to end the link (reading the screen still works).`, "DESK_OWNER_BUSY");
    await lease();
    const res = await desk({ cmd: "menu", app: this.bundle || this.app, path: steps });
    if (res.text !== undefined) return res.text;
    return { action: "menu", target: steps.join(" > "), how: res.how || "pressed" };
  }
  /** An action an element lists in [brackets] in the snapshot: action("@12", "ShowMenu"). */
  async action(target, name) { const n = await this.#node(target); return this.#act("action", `${name} on ${nodeLine(n)}`, { cmd: "action", index: n.id, name }); }
  /** The app's windows on screen: [{ id, title, … }]. app(name, { window }) takes one. */
  async windows() { return (await desk({ cmd: "open", app: this.bundle || this.app, launch: false })).windows; }

  /**
   * Give this window to the owner for a step only they can do (a login, a code, a payment). It is
   * brought to the front of the Mac's screen. Returns { url, again }: a link that shows the
   * window in the owner's browser, wherever they are, and passes their input to it; url is null
   * when no relay is configured.
   */
  async handOff(reason = "") {
    await this.#rebind();
    if (isRemote()) {
      const r = await desk({ cmd: "handoff_start", mode: "window", windowId: this.windowId, app: this.app, reason }, 30_000);
      memory.remoteHandedOff = true; saveMemory();
      return { handedOff: r.handedOff, url: r.url ?? null, again: r.again === true };
    }
    await desk({ cmd: "activate", window: this.windowId });
    const link = await startHandoff({ window: this.windowId, app: this.app, reason });
    return { handedOff: `${this.app}, window ${this.windowId}`, url: link?.url ?? null, again: link?.again === true };
  }
  /** End the hand-off. Returns { ownerOperated }: whether the owner touched or typed on the link at all. */
  async takeBack(message) {
    this.#nodes = null;
    if (isRemote()) {
      const r = await desk({ cmd: "handoff_stop", ...(message ? { message } : {}) }, 15_000);
      delete memory.remoteHandedOff; saveMemory();
      return { ownerOperated: r.ownerOperated === true, hadLink: r.hadLink === true };
    }
    const h = await stopHandoff(message);
    return { ownerOperated: h?.operated === true, hadLink: !!h };
  }
}

// ---- what a script sees ---------------------------------------------------------------
/** A Mac app by name, bundle id or path: started if needed. Returns one of its windows: the front one, or { window: id or "part of a title" }. */
export async function app(name, { window, launch = true } = {}) {
  const info = await desk({ cmd: "open", app: name, launch, background: config().input === "background" }, 30_000);
  if (!info.windows.length) throw new DeskError(`${info.name} is running but shows no window, and opening it again did not bring one up. It may be a menu-bar app, or its window may be on another desktop. apps() lists what is on screen.`, "DESK_NO_WINDOW");
  const win = window === undefined ? info.windows[0]
    : info.windows.find((w) => w.id === window || (typeof window === "string" && w.title.toLowerCase().includes(window.toLowerCase())));
  if (!win) throw new DeskError(`${info.name} has no window matching ${JSON.stringify(window)}. It has: ${info.windows.map((w) => `${w.id} "${w.title}"`).join(", ")}`, "DESK_NOT_FOUND");
  return new Window(info, win);
}
/**
 * Give a window of any app to the owner, the apps closed to agents included (a terminal for a
 * command only they should run, System Settings for a grant): the agent does not get to see or
 * operate it, the owner does. Returns { handedOff, url, again } like win.handOff().
 */
export async function handOff(name, reason = "", { window, launch = true } = {}) {
  await lease();
  if (isRemote()) {
    const r = await desk({ cmd: "handoff_start", mode: "window", app: name, window, launch, reason }, 30_000);
    memory.remoteHandedOff = true; saveMemory();
    return { handedOff: r.handedOff, url: r.url ?? null, again: r.again === true };
  }
  const info = await desk({ cmd: "open", app: name, launch, owner: true }, 30_000);
  if (!info.windows.length) throw new DeskError(`${info.name} is running but shows no window to hand off.`, "DESK_NO_WINDOW");
  const win = window === undefined ? info.windows[0]
    : info.windows.find((w) => w.id === window || (typeof window === "string" && w.title.toLowerCase().includes(window.toLowerCase())));
  if (!win) throw new DeskError(`${info.name} has no window matching ${JSON.stringify(window)}. It has: ${info.windows.map((w) => `${w.id} "${w.title}"`).join(", ")}`, "DESK_NOT_FOUND");
  await desk({ cmd: "activate", window: win.id, owner: true });
  const link = await startHandoff({ window: win.id, app: info.name, reason });
  return { handedOff: `${info.name}, window ${win.id}`, url: link?.url ?? null, again: link?.again === true };
}
/** handOff() for the window this holder last worked in (the front window of that app, if that one is gone). */
export async function handOffLast(reason = "") {
  const last = memory.last;
  if (!last) throw new DeskError(`this holder has not used a window of this Mac yet, so there is none to hand off; name the app: ${NAME} handoff <app>`, "DESK_NOT_FOUND");
  try { return await handOff(last.bundle || last.app, reason, { window: last.window, launch: false }); }
  catch (e) { if (e.code !== "DESK_NOT_FOUND") throw e; return handOff(last.bundle || last.app, reason, { launch: false }); }
}
/** Give the whole main display to the owner: every app on it, the apps closed to agents included. With `front` (an app name/bundle id, or `true` for the window this holder last worked in), brings that window to the front first when it is open; if bringing it to the front fails, the whole-screen hand-off still proceeds and `frontError` explains why. Returns { handedOff, url, again, frontError? }. */
export async function handOffScreen(reason = "", { front } = {}) {
  await lease();
  if (isRemote()) {
    const frontTarget = front === true ? (memory.last || { missing: true }) : front;
    const r = await desk({ cmd: "handoff_start", mode: "screen", ...(frontTarget ? { front: frontTarget } : {}), reason }, 30_000);
    memory.remoteHandedOff = true; saveMemory();
    return { handedOff: r.handedOff, url: r.url ?? null, again: r.again === true, ...(r.frontError ? { frontError: r.frontError } : {}) };
  }
  let frontApp = "", frontError = "";
  if (front) {
    try {
      const want = front === true ? memory.last : { app: front };
      if (!want?.bundle && !want?.app) {
        frontError = "no previous window recorded for this holder";
      } else {
        const info = await desk({ cmd: "open", app: want.bundle || want.app, launch: false, owner: true }, 30_000);
        const fullWin = info.windows.find((w) => (w.w == null || w.w >= 400) && (w.h == null || w.h >= 300)) || info.windows[0];
        const win = want.window ? info.windows.find((w) => w.id === want.window) || fullWin : fullWin;
        if (win) {
          await desk({ cmd: "activate", window: win.id, owner: true });
          frontApp = info.name;
        } else {
          frontError = `${info.name || want.app || want.bundle} has no open window to bring to the front`;
        }
      }
    } catch (err) {
      frontError = err?.message || String(err);
    }
  }
  const link = await startHandoff({ window: 0, app: frontApp, reason });
  return {
    handedOff: frontApp ? `the whole screen of this Mac (with ${frontApp} in front)` : "the whole screen of this Mac (main display, every app on it)",
    url: link?.url ?? null,
    again: link?.again === true,
    ...(frontError ? { frontError } : {}),
  };
}
/** End the hand-off in progress. Returns { ownerOperated }: whether the owner touched or typed on the link at all. */
export async function takeBack(message) {
  if (isRemote()) {
    const r = await desk({ cmd: "handoff_stop", ...(message ? { message } : {}) }, 15_000);
    delete memory.remoteHandedOff; saveMemory();
    return { ownerOperated: r.ownerOperated === true, hadLink: r.hadLink === true };
  }
  const h = await stopHandoff(message);
  return { ownerOperated: h?.operated === true, hadLink: !!h };
}
const REMOTE_RECORD_ERR = "recording to a local .mp4 is not supported in remote mode (the video stays on the remote computer and cannot be transferred over the control relay).";
/**
 * Record a window, or the whole main display ("screen"), to an .mp4 until stopRecording(). `target`: an app name
 * or bundle id (its front window), a Window from app(), or "screen". Does not need the screen lease: it only watches.
 * Returns { id, path, app, width, height }. Local only (throws DESK_REFUSED in remote mode).
 */
export async function record(target = "screen", { path, fps = 30, minutes = 30, window, audio = true } = {}) {
  if (isRemote()) throw new DeskError(REMOTE_RECORD_ERR, "DESK_REFUSED");
  let id = 0, label = "screen";
  if (target && typeof target === "object" && "windowId" in target) { id = target.windowId; label = target.app; }
  else if (target !== "screen" && target !== "--screen") {
    const info = await desk({ cmd: "open", app: target, launch: false }, 30_000);
    const w = window === undefined ? info.windows[0] : info.windows.find((x) => x.id === window || (typeof window === "string" && x.title.toLowerCase().includes(window.toLowerCase())));
    if (!w) throw new DeskError(`${info.name} shows no window${window === undefined ? "" : ` matching ${JSON.stringify(window)}`} to record.`, "DESK_NO_WINDOW");
    id = w.id; label = info.name;
  }
  if (!path) { fs.mkdirSync(OUT, { recursive: true }); path = join(OUT, `recording-${label.replace(/[^\p{L}\p{N}.-]+/gu, "_")}-${fileStamp()}-${++shotN}.mp4`); }
  const r = await desk({ cmd: "record", action: "start", window: id, path: resolve(path), fps, minutes, audio }, 60_000);
  return { id: r.id, path: r.path, app: r.app, title: r.title, width: r.width, height: r.height, audio: r.audio, stopsAfterMinutes: minutes };
}
/** Stop one recording (its id) or all; waits until each file is closed. Returns [{ id, path, seconds, bytes, … }]. */
export async function stopRecording(id) {
  if (isRemote()) throw new DeskError(REMOTE_RECORD_ERR, "DESK_REFUSED");
  return (await desk({ cmd: "record", action: "stop", ...(id ? { id } : {}) }, 60_000)).stopped;
}
/** The recordings running now. */
export async function recordings() {
  if (isRemote()) throw new DeskError(REMOTE_RECORD_ERR, "DESK_REFUSED");
  return (await desk({ cmd: "record", action: "list" })).recordings;
}
/** Running apps and their windows, as text. */
export async function apps() { return (await desk({ cmd: "apps" })).text; }
/** Whether the helper runs and has its grants. */
export async function status() {
  if (isRemote()) {
    const d = await remoteRpc({ cmd: "status" }, 15_000);
    return d?.ok
      ? `Miu Desk running (remote) · display ${d.display} · accessibility ${d.accessibility ? "granted" : "NOT granted"} · screen recording ${d.screenRecording ? "granted" : "NOT granted"}`
      : `Miu Desk remote is not ready (${d?.error || "offline"})`;
  }
  const d = await rpc(DESK_SOCK, { cmd: "status" });
  return d?.ok ? `Miu Desk running · display ${d.display} · accessibility ${d.accessibility ? "granted" : "NOT granted"} · screen recording ${d.screenRecording ? "granted" : "NOT granted"}` : `Miu Desk is not running (${DESK_SOCK})`;
}
/** Let other tasks use the screen, end a hand-off in progress, forget what this task has seen. */
export async function finish() {
  if (BROKER) await rpc(BROKER, { op: "release", device: "screen", holder: HOLDER });
  if (isRemote()) {
    if (memory.remoteHandedOff) {
      try { await takeBack(); } catch (e) { process.stderr.write(`[miu-desk] remote takeBack during finish failed: ${e?.message || e}\n`); }
    }
  } else {
    await stopHandoff();
  }
  leased = false;
  try { fs.rmSync(stateFile, { force: true }); } catch {}
  return "finished: the screen is released";
}

// help() prints by itself. help("win.click") prints one entry.
const HELP = {
  "app": 'await app(name, { window?, launch? }) -> Window. name: "Notes", a bundle id or a path. window: an id from windows(), or part of a title. launch: false does not start an app that is not running.',
  "apps": "await apps() -> text: running apps and their windows.",
  "status": "await status() -> text: whether the helper runs and has its grants.",
  "finish": "await finish(): release the screen for other tasks and end a hand-off.",
  "win.info": "await win.info() -> { app, bundle, windowId, title, width, height, elements }",
  "win.snapshot": 'await win.snapshot({ changes?, screenshot? }) -> text. One line per element: `@12 button "Save" [ShowMenu]`: ref, role, "title", (description), ="value", disabled, focused, [actions]. changes: true gives only + new, ~ changed, - gone since the snapshot before. screenshot: true also saves a picture.',
  "win.screenshot": "await win.screenshot({ path? }) -> the JPEG's path. One image pixel is one unit of win.mouse and of width and height in info(). In remote mode (MIU_DESK_URL + MIU_DESK_TOKEN), screenshots over 1.5 MB fail with DESK_NO_SCREENSHOT.",
  "win.click": 'await win.click(selector, { button?: "left" | "right", clickCount?: 1 | 2 | 3 }) -> receipt. An element that can be pressed through accessibility is pressed without the pointer; otherwise the pointer clicks its centre.',
  "win.dblclick": "await win.dblclick(selector)",
  "win.hover": "await win.hover(selector): the pointer is put over the element.",
  "win.focus": "await win.focus(selector): the element is clicked so that it has the keyboard focus.",
  "win.fill": "await win.fill(selector, value): the element's whole value is replaced through accessibility, without key presses. An element that cannot be set says so; then click it and use win.keyboard.",
  "win.type": "await win.type(selector, text): the element is focused and the text typed at the keyboard; what it held stays.",
  "win.press": 'await win.press(selector, key): focus, then the key. Keys as in win.keyboard.press.',
  "win.dragAndDrop": "await win.dragAndDrop(from, to): each a selector or a point [x, y].",
  "win.scrollIntoView": "await win.scrollIntoView(selector): where the app offers it.",
  "win.find": "await win.find(selector) -> the matching snapshot lines, without acting.",
  "win.waitForSelector": 'await win.waitForSelector(selector, { state?: "visible" | "hidden", timeout?: 8000 })',
  "win.waitForTimeout": "await win.waitForTimeout(ms)",
  "win.mouse": 'win.mouse.click(x, y, { button?, clickCount? }), dblclick(x, y), move(x, y), down({ button? }), up({ button? }), wheel(deltaX, deltaY). x and y are pixels of win.screenshot(). down and up act where move last put the pointer. wheel is in pixels: positive deltaY shows what is further down.',
  "win.keyboard": 'win.keyboard.type(text), press(key, { count? }). Keys: "Enter", "Escape", "Tab", "Backspace", "Delete", "ArrowDown", "PageDown", "Home", "F5", a character, and chords "Meta+S", "Meta+Shift+G", "Control+A", "Alt+ArrowLeft". The Mac\'s own names work too: "cmd+s", "return". Keys go to whatever has the focus in the window.',
  "win.menu": 'await win.menu("File > Export…") presses a menu-bar item. await win.menu() and win.menu("File") return what is listed there.',
  "win.action": 'await win.action(selector, "ShowMenu"): an action the element lists in [brackets] in the snapshot.',
  "win.windows": "await win.windows() -> the app's windows on screen: [{ id, title, … }].",
  "win.handOff": "await win.handOff(reason) -> { handedOff, url, again }. The window comes to the front of the Mac's screen; url is a link that shows it in the owner's browser and passes their input to it (any number of opens, on any device, until takeBack() or the task ends; again: true when this window was already handed off and the same link comes back), or null when no relay is configured. Any window of this Mac can be handed off, a browser's included.",
  "win.takeBack": "await win.takeBack(message?) -> { ownerOperated, hadLink }: ends the link (optional message shown on open pages).",
  "handOff": 'await handOff(name, reason, { window? }) -> { handedOff, url, again }. Gives a window of any app to the owner, the apps app() refuses included ("Terminal", "System Settings"): they see and operate it through the link, the script does not. await takeBack(message?) ends it.',
  "handOffScreen": 'await handOffScreen(reason, { front? }) -> { handedOff, url, again, frontError? }. Gives the whole main display to the owner: every app on it, pop-ups, and system dialogs. `front` (an app name/bundle id, or `true` for the last window) brings that window to the front first if open; if that fails, `frontError` says why. await takeBack(message?) ends it.',
  "record": 'await record(target, { path?, fps?: 30, minutes?: 30, window?, audio?: true }) -> { id, path, … }. Records to an .mp4 until stopRecording(); target is an app name, a Window from app(), or "screen" (the whole main display). Sound is what the Mac plays (for a window: that app\'s sound); audio: false leaves it out. Local only (throws DESK_REFUSED in remote mode).',
  "stopRecording": "await stopRecording(id?) -> [{ id, path, seconds, bytes }]: stops that recording, or all, and waits until the file is closed. await recordings() lists the running ones.",
  "selectors": 'A ref from the latest snapshot: "@12" or "ref=12". text=Save (contains, any case), text="Save" (exact). role=button[name="Save"] (also written loc=role:button[name=\'Save\']); roles are those in the snapshot, plus input, field, link, tab, toggle, menu, row for their kinds. Any of them may end in " >> nth=N". A selector must match one element; when it matches several the error lists them.',
};
export function help(topic) {
  if (topic && HELP[topic]) return emit(`${topic}\n  ${HELP[topic]}`);
  const hits = topic ? Object.keys(HELP).filter((k) => k.includes(String(topic))) : Object.keys(HELP);
  emit((hits.length ? hits : Object.keys(HELP)).map((k) => `${k}\n  ${HELP[k]}`).join("\n"));
}

/** Runs one script. It sees app, apps, status, finish, handOff, handOffScreen, takeBack, record, stopRecording, recordings, help, sleep and console; it runs in Node, so `await import("node:fs")` and the like work. */
export async function runScript(code, { timeoutMs = 120_000, onTimeout } = {}) {
  const AsyncFunction = (async () => {}).constructor;
  const show = (v) => (typeof v === "string" ? v : JSON.stringify(v, null, 2));
  const log = (...a) => emit(a.map(show).join(" "));
  let timer, timedOut = false;
  try {
    await Promise.race([
      new AsyncFunction("app", "apps", "status", "finish", "handOff", "handOffScreen", "takeBack", "record", "stopRecording", "recordings", "help", "sleep", "console", code)(app, apps, status, finish, handOff, handOffScreen, takeBack, record, stopRecording, recordings, help, sleep, { log, error: log, warn: log, info: log }),
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          timedOut = true;
          reject(new DeskError(`the script ran longer than ${timeoutMs / 1000} s and was stopped; what it had done stays done. Split it into shorter scripts, or pass --timeout.`, "DESK_SCRIPT_TIMEOUT"));
        }, timeoutMs);
      }),
    ]);
    return 0;
  } catch (e) {
    emit(e instanceof DeskError ? `${e.code}: ${e.message}` : `error: ${e?.stack || e}`);
    if (timedOut) onTimeout?.();
    return 1;
  } finally { clearTimeout(timer); }
}
