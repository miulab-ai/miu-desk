// What the script layer and the hand-off host both need: where things live, and how to ask
// the Miu Desk helper for something.
import fs from "node:fs";
import net from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";

export const HOME = process.env.MIU_DESK_HOME || join(homedir(), ".miu-desk");
// The command as the agent types it: a harness that wraps this one (`miu desk`) says so here, and
// the guide, the usage and the messages then name that.
export const NAME = process.env.MIU_DESK_NAME || "miu-desk";
export const named = (text) => NAME === "miu-desk" ? text : String(text).replace(/\bmiu-desk (?=[a-z<-])/g, `${NAME} `);
export const RUN = join(HOME, "run");
export const DESK_SOCK = process.env.MIU_DESK_SOCK || join(RUN, "desk.sock");
export const HOLDER = process.env.MIU_DESK_HOLDER || process.env.MIU_TASK || "manual";
export const OUT = process.env.MIU_DESK_OUT || join(RUN, "shots");

export const readJson = (path, fallback) => { try { return JSON.parse(fs.readFileSync(path, "utf8")); } catch { return fallback; } };

// One JSON line to a Unix socket, one JSON line back. Null when nothing listens there.
export function rpc(path, req, timeoutMs = 60_000) {
  return new Promise((resolve) => {
    const c = net.createConnection(path);
    const chunks = [];
    let connected = false;
    c.setTimeout(timeoutMs, () => { c.destroy(); resolve({ ok: false, error: `no answer within ${timeoutMs / 1000} s`, code: "timeout" }); });
    c.on("connect", () => { connected = true; c.write(JSON.stringify(req) + "\n"); });
    c.on("data", (d) => chunks.push(Buffer.isBuffer(d) ? d : Buffer.from(d)));
    c.on("end", () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString("utf8"))); } catch { resolve({ ok: false, error: "unreadable reply", code: "failed" }); } });
    c.on("error", () => resolve(connected ? { ok: false, error: "connection lost", code: "failed" } : null));
  });
}

// Key names as a script may write them, in a browser's spelling ("Meta+S", "Enter", "ArrowDown")
// or the Mac's ("cmd+s", "return", "down"), as the helper takes them.
const KEYS = { meta: "cmd", command: "cmd", controlormeta: "cmd", control: "ctrl", option: "alt", opt: "alt", enter: "return", esc: "escape", backspace: "delete", delete: "forwarddelete", arrowup: "up", arrowdown: "down", arrowleft: "left", arrowright: "right", " ": "space" };
export const chord = (combo) => {
  const raw = String(combo);
  if (raw === " ") return "space";
  const s = raw.trim();
  if (!s) return "";
  let parts;
  if (s === "+") parts = ["+"];
  else if (s.endsWith("+")) {
    const head = s.slice(0, -1).trimEnd();
    if (head.endsWith("+")) parts = [...head.slice(0, -1).split("+").map((k) => k.trim()).filter(Boolean), "+"];
    else parts = head.split("+").map((k) => k.trim()).filter(Boolean);
  } else {
    parts = s.split("+").map((k) => k.trim()).filter(Boolean);
  }
  const mac = parts.every((k) => k === k.toLowerCase());   // "cmd+delete" is the Mac's own spelling: delete is backspace there
  return parts.map((k) => { const l = k.toLowerCase(); return mac && l === "delete" ? "delete" : KEYS[l] || l; }).join("+");
};
