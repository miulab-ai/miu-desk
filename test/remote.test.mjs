// End-to-end tests for Miu Desk's outbound E2EE reverse control relay, desktop agent,
// remote HTTPS transport, security guardrails, screenshot hydration, handoff bridging, and heartbeats.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

import { deriveKey, openReply, openRequest, sealReply, sealRequest } from "../src/seal.mjs";
import { createDispatcher, registerDevice, startAgent } from "../src/agent.mjs";
import { createControlRelay } from "../relay/control-relay.mjs";

const execFileAsync = promisify(execFile);
const ROOT = fileURLToPath(new URL("..", import.meta.url));
const CLI = join(ROOT, "src/cli.mjs");

const tmpRoot = fs.mkdtempSync(join(os.tmpdir(), "miu-desk-remote-test-"));
const results = [];

async function test(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
    console.log(`  ok  ${name}`);
  } catch (e) {
    results.push({ name, ok: false, err: e });
    console.error(`FAIL  ${name}\n  ${e.stack || e}`);
  }
}

// ---- 1. Crypto envelope tests (src/seal.mjs) ------------------------------------------------
await test("seal: roundtrip small & large (compressed) payloads with AAD binding", () => {
  const key = deriveKey("super-secret-desk-token-1234567890abcdef");
  const seen = new Map();

  // Small payload (uncompressed)
  const smallReq = { req: { cmd: "status" }, requestId: "r1" };
  const s1 = sealRequest(key, smallReq);
  assert.ok(s1.wire.startsWith("e1."));
  const o1 = openRequest(key, s1.wire, { seenNonces: seen });
  assert.deepEqual(o1.payload, smallReq);

  const repWire = sealReply(key, { ok: true, display: "2560x1440" }, o1.nonce);
  assert.deepEqual(openReply(key, repWire, s1.nonce), { ok: true, display: "2560x1440" });

  // Large payload (deflate-compressed)
  const bigReq = { req: { cmd: "state", pad: "x".repeat(4000) }, requestId: "r2" };
  const s2 = sealRequest(key, bigReq);
  const o2 = openRequest(key, s2.wire, { seenNonces: seen });
  assert.deepEqual(o2.payload, bigReq);

  // Reply bound to s1.nonce MUST fail when opened against s2.nonce (AAD check)
  assert.throws(() => openReply(key, repWire, s2.nonce), /could not be decrypted/);
});

await test("seal: rejects wrong token, tampered ciphertext, replay nonce, and stale timestamp", () => {
  const keyA = deriveKey("token-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
  const keyB = deriveKey("token-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb");
  const seen = new Map();

  const s = sealRequest(keyA, { req: { cmd: "apps" } });
  // Wrong key
  assert.throws(() => openRequest(keyB, s.wire), /could not be decrypted/);

  // Tampered wire
  const tampered = s.wire.slice(0, -4) + (s.wire.endsWith("AAAA") ? "BBBB" : "AAAA");
  assert.throws(() => openRequest(keyA, tampered), /could not be decrypted|truncated/);

  // First open succeeds, second open with same nonce is rejected as replay
  openRequest(keyA, s.wire, { seenNonces: seen });
  assert.throws(() => openRequest(keyA, s.wire, { seenNonces: seen }), /replayed/);

  // Stale timestamp (>5 min)
  const stale = sealRequest(keyA, { req: { cmd: "apps" } }, Date.now() - 10 * 60_000);
  assert.throws(() => openRequest(keyA, stale.wire), /clock skew/);
});

// ---- 2. Dispatcher security & idempotency tests (src/agent.mjs) -----------------------------
await test("dispatcher: strips forged owner:true, blocks unknown cmds, enforces owner_busy, deduplicates requestId", async () => {
  const seenRpcs = [];
  let ownerBusy = false;
  const fakeRpc = async (_sock, req) => {
    seenRpcs.push(req);
    if (req.cmd === "open" && req.app === "Terminal" && !req.owner) {
      return { ok: false, code: "off_limits", error: "Terminal is off limits" };
    }
    return { ok: true, how: "accessibility press", count: seenRpcs.length };
  };

  const token = "desk-token-security-test-1234567890abcdef";
  const key = deriveKey(token);
  const dispatcher = createDispatcher({
    deskToken: token,
    rpcFn: fakeRpc,
    isOwnerBusy: () => ownerBusy,
    shotsDir: join(tmpRoot, "disp-shots"),
  });

  // Forged owner: true on normal `open` MUST be stripped so Terminal remains off_limits
  const f1 = sealRequest(key, { req: { cmd: "open", app: "Terminal", owner: true }, requestId: "sec-1" });
  const r1 = await dispatcher.handleSealed(f1.wire);
  assert.equal(r1.status, 200);
  const d1 = openReply(key, r1.body, f1.nonce);
  assert.equal(d1.ok, false);
  assert.equal(d1.code, "off_limits");
  assert.equal(seenRpcs[0].owner, undefined);

  // Disallowed arbitrary cmd is refused before touching rpc
  const f2 = sealRequest(key, { req: { cmd: "shell_exec", command: "id" }, requestId: "sec-2" });
  const r2 = await dispatcher.handleSealed(f2.wire);
  const d2 = openReply(key, r2.body, f2.nonce);
  assert.equal(d2.ok, false);
  assert.equal(d2.code, "refused");
  assert.equal(seenRpcs.length, 1);

  // ownerHasControl blocks mutating click, allows status
  ownerBusy = true;
  const f3 = sealRequest(key, { req: { cmd: "click", window: 10, index: 1 }, requestId: "sec-3" });
  const d3 = openReply(key, (await dispatcher.handleSealed(f3.wire)).body, f3.nonce);
  assert.equal(d3.ok, false);
  assert.equal(d3.code, "owner_busy");
  ownerBusy = false;

  // Idempotency: retrying same requestId with a fresh nonce returns cached reply without re-executing click
  const beforeCount = seenRpcs.length;
  const f4a = sealRequest(key, { req: { cmd: "click", window: 10, index: 1 }, requestId: "idem-1" });
  const d4a = openReply(key, (await dispatcher.handleSealed(f4a.wire)).body, f4a.nonce);
  const f4b = sealRequest(key, { req: { cmd: "click", window: 10, index: 1 }, requestId: "idem-1" });
  const d4b = openReply(key, (await dispatcher.handleSealed(f4b.wire)).body, f4b.nonce);
  assert.equal(seenRpcs.length, beforeCount + 1);
  assert.deepEqual(d4a, d4b);
});

// ---- 3. Full E2E: Mock desk.sock + Control Relay + Outbound Agent + Remote CLI --------------
await test("E2E: full remote CLI flow over WSS control relay (status, apps, click, screenshot hydration, handoff, heartbeat, offline)", async () => {
  // Start mock local desk.sock helper
  const sockPath = join(tmpRoot, "mock-desk.sock");
  const fakeJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0xff, 0xd9]);
  const deskCalls = [];
  const deskServer = net.createServer((c) => {
    let buf = "";
    c.on("data", (d) => {
      buf += d.toString("utf8");
      const nl = buf.indexOf("\n");
      if (nl < 0) return;
      const req = JSON.parse(buf.slice(0, nl));
      deskCalls.push(req);
      let reply = { ok: true };
      if (req.cmd === "status") {
        reply = { ok: true, display: "1440x900", accessibility: true, screenRecording: true };
      } else if (req.cmd === "apps") {
        reply = { ok: true, text: "Notes (com.apple.Notes) · window 42 \"Shopping\"" };
      } else if (req.cmd === "open") {
        if (req.app === "Terminal" && !req.owner) {
          reply = { ok: false, code: "off_limits", error: "Terminal is off limits" };
        } else {
          reply = { ok: true, name: req.app === "Terminal" ? "Terminal" : "Notes", bundle: "com.apple.Notes", windows: [{ id: 42, title: "Shopping" }] };
        }
      } else if (req.cmd === "state") {
        if (req.shot) fs.writeFileSync(req.shot, fakeJpeg);
        reply = {
          ok: true,
          title: "Shopping",
          frameW: 800,
          frameH: 600,
          nodes: [{ id: 12, depth: 0, role: "Button", title: "Save", press: true, actions: ["Press"], x: 100, y: 100, w: 80, h: 30 }],
          ...(req.shot ? { shot: req.shot } : {}),
        };
      } else if (req.cmd === "click") {
        reply = { ok: true, how: "accessibility press" };
      } else if (req.cmd === "activate") {
        reply = { ok: true };
      }
      c.end(JSON.stringify(reply) + "\n");
    });
  });
  await new Promise((r) => deskServer.listen(sockPath, r));

  // Start standalone control relay
  const { server: relayServer } = createControlRelay();
  await new Promise((r) => relayServer.listen(0, "127.0.0.1", r));
  const relayPort = relayServer.address().port;
  const relayUrl = `http://127.0.0.1:${relayPort}`;

  // Start mock miu-auth heartbeat server
  const heartbeats = [];
  const cloudServer = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", () => {
      heartbeats.push({ path: req.url, auth: req.headers.authorization, body: JSON.parse(body || "{}") });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
  });
  await new Promise((r) => cloudServer.listen(0, "127.0.0.1", r));
  const cloudApi = `http://127.0.0.1:${cloudServer.address().port}/auth`;

  // Register device (and check idempotent re-register keeps same deviceId)
  const statePath = join(tmpRoot, "remote.json");
  const reg1 = await registerDevice({ relay: relayUrl, name: "Test Mac", statePath });
  const reg2 = await registerDevice({ relay: relayUrl, name: "Test Mac", statePath });
  assert.equal(reg1.deviceId, reg2.deviceId);
  assert.equal(reg1.deskToken, reg2.deskToken);
  assert.notEqual(reg1.deviceKey, reg2.deviceKey);

  // Plaintext POST to relay must be rejected with 400
  const plainRes = await fetch(reg2.deskUrl, { method: "POST", body: JSON.stringify({ cmd: "status" }) });
  assert.equal(plainRes.status, 400);

  // Start outbound agent
  const handoffLog = [];
  const shotsDir = join(tmpRoot, "agent-shots");
  const agent = startAgent({
    relay: relayUrl,
    deviceId: reg2.deviceId,
    deviceKey: reg2.deviceKey,
    deskToken: reg2.deskToken,
    deskSock: sockPath,
    cloudApi,
    cloudToken: "miua_test_session_token",
    shotsDir,
    handoffStart: async (opts) => { handoffLog.push(["start", opts]); return { url: "https://go.miulab.ai/h/mock#k=abc", again: false }; },
    handoffStop: async (msg) => { handoffLog.push(["stop", msg]); return { operated: true }; },
    isOwnerBusy: () => false,
    onLog: () => {},
  });
  await agent.ready;
  // Wait briefly for auth frame & initial heartbeat to settle
  await new Promise((r) => setTimeout(r, 150));

  assert.ok(heartbeats.length >= 1, "expected initial cloud heartbeat");
  assert.equal(heartbeats[0].path, "/auth/cloud/devices/heartbeat");
  assert.equal(heartbeats[0].auth, "Bearer miua_test_session_token");
  assert.equal(heartbeats[0].body.deviceId, reg2.deviceId);
  assert.equal(heartbeats[0].body.kind, "desktop");
  assert.equal(heartbeats[0].body.deskReady, true);

  // Container-side env: NO local desk.sock exists (points to nonexistent path), ONLY MIU_DESK_URL + MIU_DESK_TOKEN!
  const containerHome = join(tmpRoot, "container-home");
  const containerOut = join(tmpRoot, "container-shots");
  const containerEnv = {
    ...process.env,
    MIU_DESK_HOME: containerHome,
    MIU_DESK_SOCK: join(tmpRoot, "nonexistent.sock"),
    MIU_DESK_OUT: containerOut,
    MIU_DESK_URL: reg2.deskUrl,
    MIU_DESK_TOKEN: reg2.deskToken,
  };

  // 1) Remote `miu-desk status`
  const st = await execFileAsync(process.execPath, [CLI, "status"], { env: containerEnv });
  assert.match(st.stdout, /Miu Desk running \(remote\) · display 1440x900 · accessibility granted/);

  // 2) Remote `miu-desk nodejs` script: app + snapshot + click + screenshot hydration + handoff + takeback
  const script = `
    const win = await app("Notes");
    const snap = await win.snapshot();
    const clicked = await win.click('role=button[name="Save"]');
    const shotPath = await win.screenshot();
    const ho = await win.handOff("sign in");
    const tb = await win.takeBack();
    console.log(JSON.stringify({ snapHasSave: snap.includes("Save"), clicked, shotPath, ho, tb }));
  `;
  const run = await execFileAsync(process.execPath, [CLI, "nodejs", "-e", script], { env: containerEnv });
  const parsed = JSON.parse(run.stdout.trim());
  assert.equal(parsed.snapHasSave, true);
  assert.equal(parsed.clicked.action, "click");
  assert.ok(parsed.shotPath.startsWith(containerOut), `expected container-local shotPath, got ${parsed.shotPath}`);
  assert.deepEqual(fs.readFileSync(parsed.shotPath), fakeJpeg);
  // Verify desktop agent cleaned up its own temp screenshot file
  assert.equal(fs.readdirSync(shotsDir).length, 0, "agent temp screenshot should be cleaned up");
  assert.equal(parsed.ho.url, "https://go.miulab.ai/h/mock#k=abc");
  assert.equal(parsed.tb.ownerOperated, true);

  // 3) Remote wrong token fails cleanly with DESK_UNAUTHORIZED
  let badErr = null;
  try {
    await execFileAsync(process.execPath, [CLI, "apps"], {
      env: { ...containerEnv, MIU_DESK_TOKEN: "wrong-token-0000000000000000000000000" },
    });
  } catch (e) { badErr = e; }
  assert.ok(badErr, "expected wrong token to fail");
  assert.match(badErr.stderr, /DESK_UNAUTHORIZED/);

  // 4) Stop agent -> sends deskReady: false heartbeat, remote client gets DESK_OFFLINE
  await agent.stop();
  const lastHb = heartbeats[heartbeats.length - 1];
  assert.equal(lastHb.body.deskReady, false);

  let offErr = null;
  try {
    await execFileAsync(process.execPath, [CLI, "apps"], { env: containerEnv });
  } catch (e) { offErr = e; }
  assert.ok(offErr, "expected offline agent to fail");
  assert.match(offErr.stderr, /DESK_OFFLINE/);

  deskServer.close();
  relayServer.close();
  cloudServer.close();
});

fs.rmSync(tmpRoot, { recursive: true, force: true });
const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} remote tests passed`);
if (failed.length) process.exit(1);
