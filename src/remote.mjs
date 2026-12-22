// Remote HTTPS client transport for Miu Desk.
// When MIU_DESK_URL and MIU_DESK_TOKEN are set (e.g. inside a cloud Miu container), every RPC in
// desk.mjs is sealed end-to-end with AES-256-GCM ("e1.") and posted to the control relay, which
// forwards the ciphertext over the desktop's outbound WebSocket without ever seeing the token or
// plaintext.
import crypto from "node:crypto";
import fs from "node:fs";
import { dirname } from "node:path";
import { deriveKey, openReply, sealRequest } from "./seal.mjs";

// Only retry read-only commands on transient relay disconnects (502/503) or non-timeout transport
// errors. HTTP 504 (130 s relay timeout) and client timeouts are never silently retried, and
// mutating commands (click, type, key, drag, handoff, etc.) are never silently retried at all.
const READ_RETRY_HTTP = new Set([502, 503]);
const RETRIES = 1;

function isReadOnly(req) {
  if (!req || typeof req !== "object") return false;
  if (req.cmd === "status" || req.cmd === "apps" || req.cmd === "state") return true;
  if (req.cmd === "open" && req.launch === false) return true;
  if (req.cmd === "menu" && (req.list === true || !Array.isArray(req.path) || req.path.length < 2)) return true;
  return false;
}

export function remoteConfig() {
  const url = (process.env.MIU_DESK_URL || "").trim();
  const token = (process.env.MIU_DESK_TOKEN || "").trim();
  if (!url || !token) return null;
  return { url, token };
}

export function isRemote() {
  return remoteConfig() !== null;
}

function validateUrl(raw) {
  let parsed;
  try { parsed = new URL(raw); } catch {
    throw Object.assign(new Error(`invalid MIU_DESK_URL: ${raw}`), { code: "bad_request" });
  }
  const local = parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost" || parsed.hostname === "::1" || parsed.hostname === "[::1]";
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && local)) {
    throw Object.assign(new Error(`MIU_DESK_URL must use https:// (got ${parsed.protocol})`), { code: "bad_request" });
  }
  return parsed.toString();
}

const HTTP_CODES = {
  400: "bad_request",
  401: "unauthorized",
  403: "unauthorized",
  404: "not_found",
  413: "failed",
  429: "busy",
  502: "unreachable",
  503: "offline",
  504: "timeout",
};

const HTTP_HINTS = {
  401: "MIU_DESK_TOKEN was rejected by the remote computer",
  403: "MIU_DESK_TOKEN was rejected by the remote computer",
  404: "unknown remote desktop device",
  413: "request or screenshot was too large for the relay",
  429: "too many concurrent requests are waiting on this computer",
  502: "the remote computer disconnected mid-request",
  503: "the remote computer is offline (Miu Desk agent is not connected)",
  504: "the remote computer did not answer in time",
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let cachedToken = "";
let cachedKey = null;
function keyFor(token) {
  if (cachedKey && cachedToken === token) return cachedKey;
  cachedToken = token;
  cachedKey = deriveKey(token);
  return cachedKey;
}

/**
 * Sends one Miu Desk RPC over the E2EE control relay. Returns the same `{ ok, ... }` shape as the
 * local Unix-socket `rpc()` in base.mjs. When `req.shot` is set, the local container path is never
 * sent to the remote computer; instead `wantShot: true` is sent and the returned JPEG bytes are
 * hydrated to `req.shot` locally so `win.screenshot()` works seamlessly inside Linux containers.
 */
export async function remoteRpc(req, timeoutMs = 60_000, { retries } = {}) {
  const cfg = remoteConfig();
  if (!cfg) return null;
  let endpoint;
  try {
    endpoint = validateUrl(cfg.url);
  } catch (err) {
    return { ok: false, code: err?.code || "bad_request", error: err?.message || String(err) };
  }
  const key = keyFor(cfg.token);
  const readOnly = isReadOnly(req);
  const maxRetries = retries !== undefined ? retries : (readOnly ? RETRIES : 0);

  const localShotPath = req?.cmd === "state" && req.shot ? String(req.shot) : null;
  const wireReq = localShotPath ? { ...req, shot: undefined, wantShot: true } : { ...req };
  delete wireReq.shot;
  const requestId = crypto.randomUUID();
  const envelopePayload = { req: wireReq, timeoutMs, requestId };

  for (let attempt = 0; ; attempt++) {
    // Re-seal on every attempt with a fresh nonce (the agent deduplicates by requestId).
    const { wire, nonce } = sealRequest(key, envelopePayload);
    let response;
    try {
      response = await fetch(endpoint, {
        method: "POST",
        headers: {
          "Content-Type": "text/plain",
          Accept: "text/plain, application/json",
          "User-Agent": "miu-desk/0.1 (node)",
        },
        body: wire,
        signal: AbortSignal.timeout(Math.max(5_000, timeoutMs + 10_000)),
      });
    } catch (e) {
      const isTimeout = e?.name === "TimeoutError" || e?.name === "AbortError";
      if (!isTimeout && readOnly && attempt < maxRetries) {
        await sleep(500 + 1000 * attempt);
        continue;
      }
      return {
        ok: false,
        code: isTimeout ? "timeout" : "unreachable",
        error: isTimeout ? `remote computer did not answer within ${timeoutMs / 1000} s` : `cannot reach remote Miu Desk relay: ${e?.cause?.message || e?.message || e}`,
      };
    }

    const text = await response.text();
    if (!response.ok) {
      if (readOnly && READ_RETRY_HTTP.has(response.status) && attempt < maxRetries) {
        await sleep(500 + 1000 * attempt);
        continue;
      }
      let detail = text.slice(0, 240);
      try { const j = JSON.parse(text); if (j?.error) detail = j.error; } catch {}
      const hint = HTTP_HINTS[response.status] || `HTTP ${response.status}`;
      return {
        ok: false,
        code: HTTP_CODES[response.status] || "failed",
        error: detail && detail !== hint ? `${hint} (${detail})` : hint,
      };
    }

    let reply;
    try {
      reply = openReply(key, text.trim(), nonce);
    } catch (e) {
      return { ok: false, code: e.code || "unreachable", error: e.message };
    }

    if (localShotPath && reply && typeof reply === "object" && typeof reply.shotBase64 === "string") {
      try {
        fs.mkdirSync(dirname(localShotPath), { recursive: true });
        fs.writeFileSync(localShotPath, Buffer.from(reply.shotBase64, "base64"));
        reply.shot = localShotPath;
      } catch (e) {
        reply.shotError = `could not save remote screenshot locally: ${e.message}`;
      }
      delete reply.shotBase64;
    }
    return reply;
  }
}
