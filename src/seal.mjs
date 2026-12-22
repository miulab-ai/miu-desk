// End-to-end AES-256-GCM ("e1.") envelope shared by Miu Desk's remote client and desktop agent.
// Wire-compatible in spirit with Miu Bridge: the relay sees only opaque ciphertext and never holds
// the token or key. Each reply is bound to its request's nonce via GCM AAD so a relay cannot swap
// or replay replies across requests.
import crypto from "node:crypto";
import zlib from "node:zlib";

const PREFIX = "e1.";
const PURPOSE = "miu-desk e2e v1";
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const COMPRESS_MIN = 1024;
const MAX_DECOMPRESSED = 8 << 20; // 8 MiB ceiling against zip bombs
const DEFAULT_SKEW_MS = 5 * 60_000;

/** Derives a 32-byte AES-256 key from a shared deskToken via HMAC-SHA256. */
export function deriveKey(token) {
  const s = String(token ?? "");
  if (!s) throw new Error("MIU_DESK_TOKEN is empty");
  return crypto.createHmac("sha256", s).update(PURPOSE).digest();
}

const toB64 = (buf) => Buffer.from(buf).toString("base64url");
const fromB64 = (str) => Buffer.from(str, "base64url");

function packJson(obj) {
  const raw = Buffer.from(JSON.stringify(obj), "utf8");
  if (raw.length < COMPRESS_MIN) return Buffer.concat([Buffer.from([0]), raw]);
  return Buffer.concat([Buffer.from([1]), zlib.deflateRawSync(raw, { level: 1 })]);
}

function unpackJson(packed) {
  if (!packed.length) throw Object.assign(new Error("empty payload"), { code: "bad_request" });
  const flag = packed[0];
  const body = packed.subarray(1);
  let jsonBuf;
  if (flag === 0) {
    jsonBuf = body;
  } else if (flag === 1) {
    try {
      jsonBuf = zlib.inflateRawSync(body, { maxOutputLength: MAX_DECOMPRESSED });
    } catch (err) {
      throw Object.assign(new Error(`failed to decompress payload: ${err?.message || err}`), { code: "bad_request" });
    }
  } else {
    throw Object.assign(new Error(`unknown compression flag ${flag}`), { code: "bad_request" });
  }
  try {
    return JSON.parse(jsonBuf.toString("utf8"));
  } catch (err) {
    throw Object.assign(new Error(`malformed JSON payload: ${err?.message || err}`), { code: "bad_request" });
  }
}

/** Seals a client request with a fresh 12-byte nonce and millisecond timestamp. Returns { wire, nonce }. */
export function sealRequest(key, obj, now = Date.now()) {
  const packed = packJson(obj);
  const plain = Buffer.allocUnsafe(8 + packed.length);
  plain.writeBigUInt64BE(BigInt(now), 0);
  packed.copy(plain, 8);
  const nonce = crypto.randomBytes(NONCE_BYTES);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, nonce);
  const enc = Buffer.concat([cipher.update(plain), cipher.final()]);
  const tag = cipher.getAuthTag();
  return { wire: PREFIX + toB64(Buffer.concat([nonce, enc, tag])), nonce };
}

/**
 * Opens a sealed request on the desktop agent. Enforces timestamp skew and optional replay guard
 * (`seenNonces`: Map<hexNonce, timestampMs>). Throws an Error with `.code` on auth/replay failure.
 */
export function openRequest(key, wire, { maxSkewMs = DEFAULT_SKEW_MS, now = Date.now(), seenNonces } = {}) {
  if (typeof wire !== "string" || !wire.startsWith(PREFIX)) {
    throw Object.assign(new Error("expected e1. encrypted payload"), { code: "bad_request" });
  }
  const buf = fromB64(wire.slice(PREFIX.length));
  if (buf.length < NONCE_BYTES + TAG_BYTES + 9) {
    throw Object.assign(new Error("truncated encrypted payload"), { code: "unauthorized" });
  }
  const nonce = buf.subarray(0, NONCE_BYTES);
  const tag = buf.subarray(buf.length - TAG_BYTES);
  const enc = buf.subarray(NONCE_BYTES, buf.length - TAG_BYTES);
  let plain;
  try {
    const decipher = crypto.createDecipheriv("aes-256-gcm", key, nonce);
    decipher.setAuthTag(tag);
    plain = Buffer.concat([decipher.update(enc), decipher.final()]);
  } catch {
    throw Object.assign(new Error("request could not be decrypted (wrong MIU_DESK_TOKEN or tampered payload)"), { code: "unauthorized" });
  }
  if (plain.length < 9) throw Object.assign(new Error("malformed decrypted payload"), { code: "bad_request" });
  const ts = Number(plain.readBigUInt64BE(0));
  if (!Number.isFinite(ts) || Math.abs(now - ts) > maxSkewMs) {
    throw Object.assign(new Error("request timestamp outside allowed clock skew"), { code: "unauthorized" });
  }
  if (seenNonces) {
    const hex = nonce.toString("hex");
    if (seenNonces.has(hex)) {
      throw Object.assign(new Error("replayed request nonce"), { code: "unauthorized" });
    }
    seenNonces.set(hex, now);
    if (seenNonces.size > 4096) {
      const cutoff = now - maxSkewMs * 2;
      for (const [k, at] of seenNonces) {
        if (at < cutoff || seenNonces.size > 4096) seenNonces.delete(k);
        else break;
      }
    }
  }
  const payload = unpackJson(plain.subarray(8));
  return { payload, nonce };
}

/** Seals a desktop reply bound to `reqNonce` via GCM AAD. */
export function sealReply(key, obj, reqNonce) {
  const plain = packJson(obj);
  const nonce = crypto.randomBytes(NONCE_BYTES);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, nonce);
  cipher.setAAD(reqNonce);
  const enc = Buffer.concat([cipher.update(plain), cipher.final()]);
  const tag = cipher.getAuthTag();
  return PREFIX + toB64(Buffer.concat([nonce, enc, tag]));
}

/** Opens a sealed reply and verifies it was bound to `reqNonce`. */
export function openReply(key, wire, reqNonce) {
  if (typeof wire !== "string" || !wire.startsWith(PREFIX)) {
    throw Object.assign(new Error("unencrypted or malformed reply from remote computer"), { code: "unreachable" });
  }
  const buf = fromB64(wire.slice(PREFIX.length));
  if (buf.length < NONCE_BYTES + TAG_BYTES + 1) {
    throw Object.assign(new Error("truncated encrypted reply"), { code: "unreachable" });
  }
  const nonce = buf.subarray(0, NONCE_BYTES);
  const tag = buf.subarray(buf.length - TAG_BYTES);
  const enc = buf.subarray(NONCE_BYTES, buf.length - TAG_BYTES);
  let plain;
  try {
    const decipher = crypto.createDecipheriv("aes-256-gcm", key, nonce);
    decipher.setAAD(reqNonce);
    decipher.setAuthTag(tag);
    plain = Buffer.concat([decipher.update(enc), decipher.final()]);
  } catch {
    throw Object.assign(new Error("the answer could not be decrypted: it was not sealed by this computer for this request"), { code: "unreachable" });
  }
  return unpackJson(plain);
}
