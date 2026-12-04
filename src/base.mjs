// What the script layer and the hand-off host both need: where things live, and how to ask
// the Miu Desk helper for something.
import fs from "node:fs";
import net from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";

export const HOME = process.env.MIU_USE_HOME || join(homedir(), ".miu-use");
export const RUN = join(HOME, "run");
export const DESK_SOCK = process.env.MIU_USE_DESK_SOCK || join(RUN, "desk.sock");
export const HOLDER = process.env.MIU_USE_HOLDER || process.env.MIU_TASK || "manual";
export const OUT = process.env.MIU_USE_OUT || join(RUN, "shots");

export const readJson = (path, fallback) => { try { return JSON.parse(fs.readFileSync(path, "utf8")); } catch { return fallback; } };

// One JSON line to a Unix socket, one JSON line back. Null when nothing listens there.
export function rpc(path, req, timeoutMs = 60_000) {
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

// Key names as scripts write them ("cmd+a", "return") -> as a browser takes them ("Meta+a", "Enter").
export const KEYS = { cmd: "Meta", command: "Meta", meta: "Meta", ctrl: "Control", control: "Control", alt: "Alt", option: "Alt", opt: "Alt", shift: "Shift", return: "Enter", enter: "Enter", esc: "Escape", escape: "Escape", delete: "Backspace", backspace: "Backspace", up: "ArrowUp", down: "ArrowDown", left: "ArrowLeft", right: "ArrowRight", space: "Space", tab: "Tab", pageup: "PageUp", pagedown: "PageDown", home: "Home", end: "End" };
export const chord = (combo) => String(combo).split("+").map((k) => KEYS[k.trim().toLowerCase()] || k.trim()).join("+");
export const EGO = process.env.MIU_USE_EGO || "ego-browser";
