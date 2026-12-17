// Desktop-side outbound encrypted control agent (`miu-desk agent`).
// Connects outbound over WSS to a control relay (e.g. https://desk.miulab.ai), opens end-to-end
// encrypted ("e1.") RPC envelopes using the local `deskToken`, enforces command allowlists and
// local handoff/deny guardrails, forwards GUI commands to the local helper socket (`desk.sock`),
// and sends back encrypted replies (including inline JPEG bytes for remote screenshots).
//
// No inbound port is ever opened on the user's computer, and arbitrary code from the cloud is
// never executed here — only structured GUI RPCs and local hand-off lifecycle commands.
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import { dirname, join } from "node:path";
import { HOME, RUN, DESK_SOCK, readJson, rpc } from "./base.mjs";
import { ownerHasControl, startHandoff, stopHandoff } from "./handoff.mjs";
import { deriveKey, openRequest, sealReply } from "./seal.mjs";

const DEFAULT_RELAY = "https://desk.miulab.ai";
const REMOTE_FILE = () => join(HOME, "remote.json");
const REMOTE_SHOTS = () => join(RUN, "remote-shots");
const MAX_SHOT_BYTES = 1.5 * 1024 * 1024;
const REQUEST_CACHE_TTL_MS = 2 * 60_000;
const REQUEST_CACHE_MAX = 128;
const HEARTBEAT_MS = 60_000;
const PING_MS = 30_000;

const ALLOWED_CMDS = new Set([
  "status", "apps", "open", "state", "click", "set", "type", "key",
  "scroll", "drag", "mouse", "action", "menu", "activate",
  "handoff_start", "handoff_stop",
]);

const MUTATING_CMDS = new Set([
  "click", "set", "type", "key", "scroll", "drag", "mouse", "action",
]);

const randomB64 = (n) => crypto.randomBytes(n).toString("base64url");

export function loadRemoteState(path = REMOTE_FILE()) {
  return readJson(path, null);
}

export function saveRemoteState(obj, path = REMOTE_FILE()) {
  fs.mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + "\n", { mode: 0o600 });
  fs.renameSync(tmp, path);
  return obj;
}

/**
 * Registers this computer with the control relay (`POST <relay>/api/desks`), generates a local
 * high-entropy `deskToken` (never sent to the relay), and saves credentials to `remote.json` (0600).
 */
export async function registerDevice({ relay = DEFAULT_RELAY, name = os.hostname(), statePath = REMOTE_FILE(), rotateToken = false } = {}) {
  const base = String(relay || DEFAULT_RELAY).replace(/\/+$/, "");
  const prev = loadRemoteState(statePath) || {};
  const hardware = prev.hardware && /^[A-Za-z0-9_-]{32,64}$/.test(prev.hardware) ? prev.hardware : randomB64(32);
  const deskToken = (!rotateToken && prev.deskToken && !/\s/.test(prev.deskToken) && prev.deskToken.length >= 32)
    ? prev.deskToken
    : randomB64(32);

  const res = await fetch(`${base}/api/desks`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "User-Agent": "miu-desk/0.1 (node)" },
    body: JSON.stringify({ name: String(name || os.hostname()).slice(0, 60), hardware }),
    signal: AbortSignal.timeout(15_000),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`relay registration failed (HTTP ${res.status}): ${text.slice(0, 200)}`);
  const reg = JSON.parse(text);
  if (!reg?.deviceId || !reg?.deviceKey || !reg?.deskUrl) {
    throw new Error("relay registration returned incomplete credentials");
  }
  const next = {
    ...prev,
    relay: base,
    hardware,
    name: String(name || os.hostname()).slice(0, 60),
    deviceId: reg.deviceId,
    deviceKey: reg.deviceKey,
    deskUrl: reg.deskUrl,
    deskToken,
    updatedAt: new Date().toISOString(),
  };
  saveRemoteState(next, statePath);
  return next;
}

/**
 * Builds the pure RPC dispatcher used by the agent (separated from WebSocket transport for easy
 * unit/integration testing). Enforces:
 * - E2EE decryption with `deskToken` + timestamp skew + nonce replay guard
 * - Idempotency by `requestId`
 * - Command allowlist + stripping forged `owner: true` on non-handoff commands
 * - Local `ownerHasControl()` guard
 * - Safe temporary screenshot capture & inline base64 hydration (zero remote path injection)
 */
export function createDispatcher({
  deskToken,
  deskSock = DESK_SOCK,
  rpcFn = rpc,
  handoffStart = startHandoff,
  handoffStop = stopHandoff,
  isOwnerBusy = ownerHasControl,
  shotsDir = REMOTE_SHOTS(),
  maxSkewMs = 5 * 60_000,
} = {}) {
  const key = deriveKey(deskToken);
  const seenNonces = new Map();
  const completed = new Map(); // requestId -> { at, replyObj }
  const inFlight = new Map();  // requestId -> Promise<replyObj>

  function pruneCompleted(now = Date.now()) {
    const cutoff = now - REQUEST_CACHE_TTL_MS;
    for (const [id, entry] of completed) {
      if (entry.at < cutoff || completed.size > REQUEST_CACHE_MAX) completed.delete(id);
      else break;
    }
  }

  async function executeReq(req, timeoutMs) {
    if (!req || typeof req !== "object" || typeof req.cmd !== "string") {
      return { ok: false, code: "bad_request", error: "missing cmd" };
    }
    if (!ALLOWED_CMDS.has(req.cmd)) {
      return { ok: false, code: "refused", error: `unsupported remote command: ${req.cmd}` };
    }

    // Never allow a remote client to forge `owner: true` to bypass local desk.deny / password checks.
    const safe = { ...req };
    delete safe.owner;

    const isMenuPress = safe.cmd === "menu" && Array.isArray(safe.path) && safe.path.length >= 2;
    if ((MUTATING_CMDS.has(safe.cmd) || isMenuPress) && isOwnerBusy()) {
      return {
        ok: false,
        code: "owner_busy",
        error: "the owner has control on the hand-off page; wait until they hand control back, or call takeBack() (reading the screen still works).",
      };
    }

    const boundedTimeout = Math.max(2_000, Math.min(Number(timeoutMs) || 60_000, 120_000));

    if (safe.cmd === "handoff_start") {
      return handleHandoffStart(safe, boundedTimeout);
    }
    if (safe.cmd === "handoff_stop") {
      const h = await handoffStop(safe.message ? String(safe.message) : undefined);
      return { ok: true, ownerOperated: h?.operated === true, hadLink: !!h };
    }

    if (safe.cmd === "state") {
      // Never honor a remote-supplied filesystem path; allocate our own safe temp file if wantShot.
      const wantShot = Boolean(safe.wantShot || safe.shot);
      delete safe.shot;
      delete safe.wantShot;
      let tmpShot = null;
      if (wantShot) {
        fs.mkdirSync(shotsDir, { recursive: true });
        tmpShot = join(shotsDir, `shot-${crypto.randomUUID()}.jpg`);
        safe.shot = tmpShot;
      }
      try {
        const res = await rpcFn(deskSock, safe, boundedTimeout);
        if (res === null) {
          return { ok: false, code: "not_running", error: `Miu Desk helper is not running on the remote computer (${deskSock})` };
        }
        if (tmpShot && res.ok && fs.existsSync(tmpShot)) {
          const buf = fs.readFileSync(tmpShot);
          if (buf.length > MAX_SHOT_BYTES) {
            res.shotError = `screenshot (${buf.length} bytes) exceeds remote relay limit (${MAX_SHOT_BYTES} bytes)`;
          } else {
            res.shotBase64 = buf.toString("base64");
          }
          delete res.shot;
        }
        return res;
      } finally {
        if (tmpShot) { try { fs.rmSync(tmpShot, { force: true }); } catch {} }
      }
    }

    const res = await rpcFn(deskSock, safe, boundedTimeout);
    if (res === null) {
      return { ok: false, code: "not_running", error: `Miu Desk helper is not running on the remote computer (${deskSock})` };
    }
    return res;
  }

  async function handleHandoffStart(req, timeoutMs) {
    if (req.mode === "screen") {
      let frontApp = "", frontError = "";
      if (req.front) {
        try {
          const targetApp = typeof req.front === "string" ? req.front : (req.front.bundle || req.front.app || "");
          const wantWin = typeof req.front === "object" ? req.front.window : undefined;
          if (!targetApp) {
            frontError = "no previous window recorded for this holder";
          } else {
            const info = await rpcFn(deskSock, { cmd: "open", app: targetApp, launch: false, owner: true }, Math.min(timeoutMs, 30_000));
            if (!info?.ok) {
              frontError = info?.error || "failed to open target app";
            } else {
              const win = wantWin ? info.windows.find((w) => w.id === wantWin) || info.windows[0] : info.windows[0];
              if (win) {
                const act = await rpcFn(deskSock, { cmd: "activate", window: win.id, owner: true }, Math.min(timeoutMs, 15_000));
                if (act?.ok) frontApp = info.name;
                else frontError = act?.error || "failed to activate window";
              } else {
                frontError = `${info.name || targetApp} has no open window to bring to the front`;
              }
            }
          }
        } catch (err) {
          frontError = err?.message || String(err);
        }
      }
      const link = await handoffStart({ window: 0, app: frontApp, reason: String(req.reason || "") });
      return {
        ok: true,
        handedOff: frontApp ? `the whole screen of this Mac (with ${frontApp} in front)` : "the whole screen of this Mac (main display, every app on it)",
        url: link?.url ?? null,
        again: link?.again === true,
        ...(frontError ? { frontError } : {}),
      };
    }

    // Single window hand-off (by explicit windowId, or by app name).
    let winId = Number.isInteger(req.windowId) ? req.windowId : null;
    let appName = String(req.app || "");
    if (winId === null) {
      if (!appName) return { ok: false, code: "bad_request", error: "handoff_start requires app or windowId" };
      const info = await rpcFn(deskSock, { cmd: "open", app: appName, launch: req.launch !== false, owner: true }, Math.min(timeoutMs, 30_000));
      if (info === null) return { ok: false, code: "not_running", error: `Miu Desk helper is not running (${deskSock})` };
      if (!info.ok) return info;
      const win = req.window === undefined ? info.windows[0]
        : info.windows.find((w) => w.id === req.window || (typeof req.window === "string" && w.title.toLowerCase().includes(req.window.toLowerCase())));
      if (!win) return { ok: false, code: "no_window", error: `${info.name} has no matching window to hand off.` };
      winId = win.id;
      appName = info.name;
    }
    const act = await rpcFn(deskSock, { cmd: "activate", window: winId, owner: true }, Math.min(timeoutMs, 15_000));
    if (act === null) return { ok: false, code: "not_running", error: `Miu Desk helper is not running (${deskSock})` };
    if (!act.ok) return act;
    const link = await handoffStart({ window: winId, app: appName, reason: String(req.reason || "") });
    return {
      ok: true,
      handedOff: `${appName}, window ${winId}`,
      url: link?.url ?? null,
      again: link?.again === true,
    };
  }

  /** Handles one raw ciphertext body from the relay and returns `{ status, body, ms }`. */
  async function handleSealed(wireBody) {
    const started = Date.now();
    let opened;
    try {
      opened = openRequest(key, wireBody, { maxSkewMs, seenNonces });
    } catch (e) {
      const status = e.code === "bad_request" ? 400 : 401;
      return { status, body: JSON.stringify({ error: e.message, code: e.code || "unauthorized" }), ms: Date.now() - started };
    }

    const { payload, nonce } = opened;
    const reqId = typeof payload?.requestId === "string" && payload.requestId ? payload.requestId : null;
    pruneCompleted();

    let replyObj;
    if (reqId && completed.has(reqId)) {
      replyObj = completed.get(reqId).replyObj;
    } else if (reqId && inFlight.has(reqId)) {
      replyObj = await inFlight.get(reqId);
    } else {
      const work = executeReq(payload?.req, payload?.timeoutMs)
        .catch((e) => ({ ok: false, code: e?.code || "failed", error: e?.message || String(e) }));
      if (reqId) inFlight.set(reqId, work);
      try {
        replyObj = await work;
        if (reqId) completed.set(reqId, { at: Date.now(), replyObj });
      } finally {
        if (reqId) inFlight.delete(reqId);
      }
    }

    const sealed = sealReply(key, replyObj, nonce);
    return { status: 200, body: sealed, ms: Date.now() - started };
  }

  return { handleSealed, executeReq };
}

function wsUrlFor(relayBase, deviceId) {
  const u = new URL(relayBase);
  u.protocol = u.protocol === "https:" ? "wss:" : "ws:";
  u.pathname = `/d/${encodeURIComponent(deviceId)}/connect`;
  u.search = "";
  return u.toString();
}

/**
 * Starts the outbound persistent agent connection to the control relay. Reconnects with exponential
 * backoff and optionally sends `deskReady` heartbeats to `miu-auth` (`POST /cloud/devices/heartbeat`).
 */
export function startAgent({
  relay,
  deviceId,
  deviceKey,
  deskToken,
  deskSock = DESK_SOCK,
  cloudApi = process.env.MIU_CLOUD_API || "",
  cloudToken = process.env.MIU_CLOUD_TOKEN || "",
  rpcFn = rpc,
  handoffStart = startHandoff,
  handoffStop = stopHandoff,
  isOwnerBusy = ownerHasControl,
  shotsDir = REMOTE_SHOTS(),
  onLog = (msg) => process.stderr.write(`[miu-desk-agent] ${msg}\n`),
} = {}) {
  if (!relay || !deviceId || !deviceKey || !deskToken) {
    throw new Error("agent requires relay, deviceId, deviceKey and deskToken (run `miu-desk agent setup` first)");
  }
  const dispatcher = createDispatcher({ deskToken, deskSock, rpcFn, handoffStart, handoffStop, isOwnerBusy, shotsDir });
  const wsEndpoint = wsUrlFor(relay, deviceId);

  let stopped = false;
  let ws = null;
  let connected = false;
  let backoffMs = 1000;
  let reconnectTimer = null;
  let pingTimer = null;
  let heartbeatTimer = null;
  let readyResolve, readyReject;
  const readyPromise = new Promise((resolve, reject) => { readyResolve = resolve; readyReject = reject; });
  readyPromise.catch(() => {}); // avoid unhandled rejection when caller awaits `done` instead of `ready`
  let doneResolve;
  const donePromise = new Promise((resolve) => { doneResolve = resolve; });

  async function sendHeartbeat(online) {
    if (!cloudApi || !cloudToken) return;
    let deskReady = false;
    if (online) {
      try {
        const st = await rpcFn(deskSock, { cmd: "status" }, 5_000);
        deskReady = Boolean(st?.ok && st.accessibility && st.screenRecording);
      } catch { deskReady = false; }
    }
    try {
      const base = cloudApi.replace(/\/+$/, "");
      const res = await fetch(`${base}/cloud/devices/heartbeat`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${cloudToken}`,
          "User-Agent": "miu-desk/0.1 (node)",
        },
        body: JSON.stringify({ deviceId, kind: "desktop", deskReady }),
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) {
        const detail = (await res.text()).slice(0, 160);
        onLog(`heartbeat rejected (HTTP ${res.status}): ${detail}`);
      }
    } catch (e) {
      onLog(`heartbeat failed: ${e?.message || e}`);
    }
  }

  function clearTimers() {
    if (pingTimer) { clearInterval(pingTimer); pingTimer = null; }
    if (heartbeatTimer) { clearInterval(heartbeatTimer); heartbeatTimer = null; }
  }

  function scheduleReconnect() {
    if (stopped) return;
    const wait = backoffMs;
    backoffMs = Math.min(backoffMs * 2, 30_000);
    onLog(`reconnecting in ${wait} ms`);
    reconnectTimer = setTimeout(connect, wait);
    reconnectTimer.unref?.();
  }

  function onAuthenticated(sock) {
    if (stopped || ws !== sock || connected) return;
    connected = true;
    backoffMs = 1000;
    onLog(`authenticated with ${wsEndpoint}`);
    readyResolve?.();
    readyResolve = null;
    readyReject = null;
    sendHeartbeat(true);
    clearTimers();
    pingTimer = setInterval(() => {
      if (sock.readyState === WebSocket.OPEN) {
        try { sock.send("ping"); } catch {}
      }
    }, PING_MS);
    pingTimer.unref?.();
    if (cloudApi && cloudToken) {
      heartbeatTimer = setInterval(() => sendHeartbeat(true), HEARTBEAT_MS);
      heartbeatTimer.unref?.();
    }
  }

  function connect() {
    if (stopped) return;
    const sock = new WebSocket(wsEndpoint);
    ws = sock;

    sock.addEventListener("open", () => {
      if (stopped || ws !== sock) { sock.close(); return; }
      sock.send(JSON.stringify({ deviceKey }));
    });

    sock.addEventListener("message", async (ev) => {
      const raw = typeof ev.data === "string" ? ev.data : Buffer.from(ev.data).toString("utf8");
      if (raw === "k" || raw === "pong") return;
      if (raw === "ping") {
        if (sock.readyState === WebSocket.OPEN) try { sock.send("pong"); } catch {}
        return;
      }
      let msg;
      try { msg = JSON.parse(raw); } catch { return; }
      if (msg?.authed === true) {
        onAuthenticated(sock);
        return;
      }
      if (!msg?.id || typeof msg.body !== "string") return;
      if (!connected) onAuthenticated(sock);
      try {
        const answer = await dispatcher.handleSealed(msg.body);
        if (sock.readyState === WebSocket.OPEN) {
          try { sock.send(JSON.stringify({ id: msg.id, ...answer })); } catch {}
        }
      } catch (e) {
        onLog(`request handler failed: ${e?.message || e}`);
        if (sock.readyState === WebSocket.OPEN) {
          try {
            sock.send(JSON.stringify({ id: msg.id, status: 500, body: JSON.stringify({ error: "agent internal error", code: "failed" }), ms: 0 }));
          } catch {}
        }
      }
    });

    sock.addEventListener("close", (ev) => {
      if (ws === sock) ws = null;
      const wasConnected = connected;
      connected = false;
      clearTimers();
      if (wasConnected) sendHeartbeat(false);
      if (stopped) return;
      if (ev.code === 4001 || ev.code === 4003 || ev.code === 4004) {
        const msg = `relay closed permanently (${ev.code}: ${ev.reason || "rejected"}); run \`miu-desk agent setup\` again`;
        onLog(msg);
        stopped = true;
        readyReject?.(Object.assign(new Error(msg), { code: ev.code }));
        readyResolve = null;
        readyReject = null;
        doneResolve({ permanent: true, code: ev.code, reason: ev.reason || "rejected" });
        return;
      }
      onLog(`disconnected (${ev.code}${ev.reason ? `: ${ev.reason}` : ""})`);
      scheduleReconnect();
    });

    sock.addEventListener("error", () => {
      // Close event handles backoff & reconnect.
    });
  }

  connect();

  return {
    ready: readyPromise,
    done: donePromise,
    isConnected: () => connected,
    async stop() {
      stopped = true;
      if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
      clearTimers();
      if (connected) await sendHeartbeat(false);
      connected = false;
      if (ws) {
        try { ws.close(1000, "agent stopped"); } catch {}
        ws = null;
      }
      doneResolve({ permanent: false, code: 1000, reason: "agent stopped" });
    },
  };
}
