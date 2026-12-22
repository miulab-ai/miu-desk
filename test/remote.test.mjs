// End-to-end tests for Miu Desk's outbound E2EE reverse control relay, desktop agent,
// remote HTTPS transport, security guardrails, screenshot hydration, handoff bridging, and heartbeats.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { execFile } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

import { deriveKey, openReply, openRequest, sealReply, sealRequest } from "../src/seal.mjs";
import { createDispatcher, registerDevice, saveRemoteState, startAgent } from "../src/agent.mjs";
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

try {
  // ---- 1. Crypto envelope tests (src/seal.mjs) ------------------------------------------------
  await test("seal: roundtrip small & large (compressed) payloads with AAD binding", () => {
    const key = deriveKey("super-secret-desk-token-1234567890abcdef");
    const seen = new Map();

    const smallReq = { req: { cmd: "status" }, requestId: "r1" };
    const s1 = sealRequest(key, smallReq);
    assert.ok(s1.wire.startsWith("e1."));
    const o1 = openRequest(key, s1.wire, { seenNonces: seen });
    assert.deepEqual(o1.payload, smallReq);

    const repWire = sealReply(key, { ok: true, display: "2560x1440" }, o1.nonce);
    assert.deepEqual(openReply(key, repWire, s1.nonce), { ok: true, display: "2560x1440" });

    const bigReq = { req: { cmd: "state", pad: "x".repeat(4000) }, requestId: "r2" };
    const s2 = sealRequest(key, bigReq);
    const o2 = openRequest(key, s2.wire, { seenNonces: seen });
    assert.deepEqual(o2.payload, bigReq);

    assert.throws(() => openReply(key, repWire, s2.nonce), /could not be decrypted/);
  });

  await test("seal: rejects wrong token, tampered ciphertext, replay nonce, and stale timestamp", () => {
    const keyA = deriveKey("token-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
    const keyB = deriveKey("token-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb");
    const seen = new Map();

    const s = sealRequest(keyA, { req: { cmd: "apps" } });
    assert.throws(() => openRequest(keyB, s.wire), /could not be decrypted/);

    const tampered = s.wire.slice(0, -4) + (s.wire.endsWith("AAAA") ? "BBBB" : "AAAA");
    assert.throws(() => openRequest(keyA, tampered), /could not be decrypted|truncated/);

    openRequest(keyA, s.wire, { seenNonces: seen });
    assert.throws(() => openRequest(keyA, s.wire, { seenNonces: seen }), /replayed/);

    const stale = sealRequest(keyA, { req: { cmd: "apps" } }, Date.now() - 10 * 60_000);
    assert.throws(() => openRequest(keyA, stale.wire), /clock skew/);
  });

  // ---- 2. Dispatcher security & idempotency tests (src/agent.mjs) -----------------------------
  await test("dispatcher: strips forged owner:true, blocks record/unknown cmds, enforces owner_busy, deduplicates requestId", async () => {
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
    const d1 = openReply(key, (await dispatcher.handleSealed(f1.wire)).body, f1.nonce);
    assert.equal(d1.ok, false);
    assert.equal(d1.code, "off_limits");
    assert.equal(seenRpcs[0].owner, undefined);

    // Arbitrary cmd and remote `record` are refused before touching rpc
    for (const badCmd of [{ cmd: "shell_exec", command: "id" }, { cmd: "record", action: "start" }]) {
      const f = sealRequest(key, { req: badCmd, requestId: `bad-${badCmd.cmd}` });
      const d = openReply(key, (await dispatcher.handleSealed(f.wire)).body, f.nonce);
      assert.equal(d.ok, false);
      assert.equal(d.code, "refused");
    }
    assert.equal(seenRpcs.length, 1);

    // ownerHasControl blocks mutating click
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

    // saveRemoteState creates missing nested parent dir
    const nested = join(tmpRoot, "nested", "dir", "remote.json");
    saveRemoteState({ ok: true }, nested);
    assert.equal(JSON.parse(fs.readFileSync(nested, "utf8")).ok, true);
  });

  // ---- 3. Relay & Agent lifecycle edge cases (4003 permanent stop, replacement fails pending, no write retry) ----
  await test("relay + agent: permanent 4003 exits cleanly without fake heartbeat, replacement immediately fails in-flight RPC with 502, mutating RPC never retries 502", async () => {
    const { server: relayServer } = createControlRelay();
    let cloudServer, badAgent, agent1, agent2;
    try {
      await new Promise((r) => relayServer.listen(0, "127.0.0.1", r));
      const relayUrl = `http://127.0.0.1:${relayServer.address().port}`;

      const heartbeats = [];
      cloudServer = http.createServer((req, res) => {
        let body = "";
        req.on("data", (c) => { body += c; });
        req.on("end", () => {
          heartbeats.push(JSON.parse(body || "{}"));
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end('{"ok":true}');
        });
      });
      await new Promise((r) => cloudServer.listen(0, "127.0.0.1", r));
      const cloudApi = `http://127.0.0.1:${cloudServer.address().port}/auth`;

      const reg = await registerDevice({ relay: relayUrl, name: "Edge Mac", statePath: join(tmpRoot, "edge-remote.json") });

      // Wrong deviceKey -> permanent 4003 -> ready rejects, done resolves permanent:true, ZERO heartbeats sent!
      badAgent = startAgent({
        relay: relayUrl,
        deviceId: reg.deviceId,
        deviceKey: "wrong-device-key-0000000000000000000000000",
        deskToken: reg.deskToken,
        cloudApi,
        cloudToken: "miua_test",
        onLog: () => {},
      });
      const exit = await badAgent.done;
      assert.equal(exit.permanent, true);
      assert.equal(exit.code, 4003);
      assert.equal(heartbeats.length, 0, "unauthenticated agent must never send deskReady heartbeat");

      // In-flight RPC on agent1 MUST fail immediately with 502 when agent2 replaces it (no 130s hang)
      let releaseSlow;
      let slowCalls = 0;
      agent1 = startAgent({
        relay: relayUrl,
        deviceId: reg.deviceId,
        deviceKey: reg.deviceKey,
        deskToken: reg.deskToken,
        rpcFn: () => {
          slowCalls++;
          return new Promise((r) => { releaseSlow = () => r({ ok: true }); });
        },
        onLog: () => {},
      });
      await agent1.ready;

      const t0 = Date.now();
      const key = deriveKey(reg.deskToken);
      const { wire } = sealRequest(key, { req: { cmd: "click", window: 1, index: 1 }, requestId: "inflight-1" });
      const inflightFetch = fetch(reg.deskUrl, { method: "POST", body: wire });

      // Wait until agent1 actually received the click RPC
      while (slowCalls === 0) await new Promise((r) => setTimeout(r, 15));

      // Connect agent2 -> replaces agent1 -> inflightFetch must fail promptly with 502!
      agent2 = startAgent({
        relay: relayUrl,
        deviceId: reg.deviceId,
        deviceKey: reg.deviceKey,
        deskToken: reg.deskToken,
        rpcFn: async () => ({ ok: true }),
        onLog: () => {},
      });
      await agent2.ready;

      const resp = await inflightFetch;
      assert.equal(resp.status, 502);
      assert.ok(Date.now() - t0 < 3_000, "replaced connection should fail pending RPC immediately, not hang");
      releaseSlow?.();

      // Verify remoteRpc does NOT silently retry mutating click on 502 OR read-only status on 504
      let failHits = 0;
      let nextStatus = 502;
      const failServer = http.createServer((_req, res) => {
        failHits++;
        res.writeHead(nextStatus, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "transient" }));
      });
      try {
        await new Promise((r) => failServer.listen(0, "127.0.0.1", r));
        const { remoteRpc } = await import("../src/remote.mjs");
        const prevUrl = process.env.MIU_DESK_URL;
        const prevTok = process.env.MIU_DESK_TOKEN;
        process.env.MIU_DESK_URL = `http://127.0.0.1:${failServer.address().port}/d/test/rpc`;
        process.env.MIU_DESK_TOKEN = reg.deskToken;
        try {
          nextStatus = 502;
          failHits = 0;
          const r1 = await remoteRpc({ cmd: "click", window: 1, index: 1 });
          assert.equal(r1.ok, false);
          assert.equal(failHits, 1, "mutating click must NOT be retried on 502");

          nextStatus = 504;
          failHits = 0;
          const r2 = await remoteRpc({ cmd: "status" });
          assert.equal(r2.ok, false);
          assert.equal(r2.code, "timeout");
          assert.equal(failHits, 1, "read-only status must NOT be retried on 504");
        } finally {
          if (prevUrl === undefined) delete process.env.MIU_DESK_URL; else process.env.MIU_DESK_URL = prevUrl;
          if (prevTok === undefined) delete process.env.MIU_DESK_TOKEN; else process.env.MIU_DESK_TOKEN = prevTok;
        }
      } finally {
        failServer.close();
      }
    } finally {
      await badAgent?.stop();
      await agent1?.stop();
      await agent2?.stop();
      relayServer.close();
      cloudServer?.close();
    }
  });

  // ---- 4. Full E2E: Mock desk.sock + Control Relay + Outbound Agent + Remote CLI --------------
  await test("E2E: full remote CLI flow over WSS control relay (status, apps, click, screenshot hydration, handoff, record refused, heartbeat, offline)", async () => {
    const sockPath = join(tmpRoot, "mock-desk.sock");
    const fakeJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0xff, 0xd9]);
    let deskServer, relayServer, cloudServer, agent;

    try {
      deskServer = net.createServer((c) => {
        let buf = "";
        c.on("data", (d) => {
          buf += d.toString("utf8");
          const nl = buf.indexOf("\n");
          if (nl < 0) return;
          const req = JSON.parse(buf.slice(0, nl));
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

      ({ server: relayServer } = createControlRelay());
      await new Promise((r) => relayServer.listen(0, "127.0.0.1", r));
      const relayUrl = `http://127.0.0.1:${relayServer.address().port}`;

      const heartbeats = [];
      let resolveFirstHb;
      const firstHb = new Promise((r) => { resolveFirstHb = r; });
      cloudServer = http.createServer((req, res) => {
        let body = "";
        req.on("data", (c) => { body += c; });
        req.on("end", () => {
          heartbeats.push({ path: req.url, auth: req.headers.authorization, body: JSON.parse(body || "{}") });
          resolveFirstHb?.();
          resolveFirstHb = null;
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true }));
        });
      });
      await new Promise((r) => cloudServer.listen(0, "127.0.0.1", r));
      const cloudApi = `http://127.0.0.1:${cloudServer.address().port}/auth`;

      const statePath = join(tmpRoot, "remote.json");
      const reg1 = await registerDevice({ relay: relayUrl, name: "Test Mac", statePath });
      const reg2 = await registerDevice({ relay: relayUrl, name: "Test Mac", statePath });
      assert.equal(reg1.deviceId, reg2.deviceId);
      assert.equal(reg1.deskToken, reg2.deskToken);
      assert.notEqual(reg1.deviceKey, reg2.deviceKey);

      const plainRes = await fetch(reg2.deskUrl, { method: "POST", body: JSON.stringify({ cmd: "status" }) });
      assert.equal(plainRes.status, 400);

      const shotsDir = join(tmpRoot, "agent-shots");
      agent = startAgent({
        relay: relayUrl,
        deviceId: reg2.deviceId,
        deviceKey: reg2.deviceKey,
        deskToken: reg2.deskToken,
        deskSock: sockPath,
        cloudApi,
        cloudToken: "miua_test_session_token",
        shotsDir,
        handoffStart: async () => ({ url: "https://go.miulab.ai/h/mock#k=abc", again: false }),
        handoffStop: async () => ({ operated: true }),
        isOwnerBusy: () => false,
        onLog: () => {},
      });
      await agent.ready;
      await firstHb;

      assert.equal(heartbeats[0].path, "/auth/cloud/devices/heartbeat");
      assert.equal(heartbeats[0].auth, "Bearer miua_test_session_token");
      assert.equal(heartbeats[0].body.deviceId, reg2.deviceId);
      assert.equal(heartbeats[0].body.kind, "desktop");
      assert.equal(heartbeats[0].body.deskReady, true);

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

      const st = await execFileAsync(process.execPath, [CLI, "status"], { env: containerEnv });
      assert.match(st.stdout, /Miu Desk running \(remote\) · display 1440x900 · accessibility granted/);

      const script = `
        const win = await app("Notes");
        const snap = await win.snapshot();
        const clicked = await win.click('role=button[name="Save"]');
        const shotPath = await win.screenshot();
        const ho = await win.handOff("sign in");
        const tb = await win.takeBack("All set");
        let recErr = null;
        try { await record("screen"); } catch (e) { recErr = e.code; }
        console.log(JSON.stringify({ snapHasSave: snap.includes("Save"), clicked, shotPath, ho, tb, recErr }));
      `;
      const run = await execFileAsync(process.execPath, [CLI, "nodejs", "-e", script], { env: containerEnv });
      const parsed = JSON.parse(run.stdout.trim());
      assert.equal(parsed.snapHasSave, true);
      assert.equal(parsed.clicked.action, "click");
      assert.ok(parsed.shotPath.startsWith(containerOut));
      assert.deepEqual(fs.readFileSync(parsed.shotPath), fakeJpeg);
      assert.equal(fs.readdirSync(shotsDir).length, 0);
      assert.equal(parsed.ho.url, "https://go.miulab.ai/h/mock#k=abc");
      assert.equal(parsed.tb.ownerOperated, true);
      assert.equal(parsed.recErr, "DESK_REFUSED");

      let badErr = null;
      try {
        await execFileAsync(process.execPath, [CLI, "apps"], {
          env: { ...containerEnv, MIU_DESK_TOKEN: "wrong-token-0000000000000000000000000" },
        });
      } catch (e) { badErr = e; }
      assert.ok(badErr);
      assert.match(badErr.stderr, /DESK_UNAUTHORIZED/);

      await agent.stop();
      assert.equal(heartbeats[heartbeats.length - 1].body.deskReady, false);

      let offErr = null;
      try {
        await execFileAsync(process.execPath, [CLI, "apps"], { env: containerEnv });
      } catch (e) { offErr = e; }
      assert.ok(offErr);
      assert.match(offErr.stderr, /DESK_OFFLINE/);
    } finally {
      await agent?.stop();
      deskServer?.close();
      relayServer?.close();
      cloudServer?.close();
    }
  });

  await test("BC-377: remoteRpc catches invalid URLs & allows http://[::1], seal unpackJson tags bad_request", async () => {
    const { remoteRpc } = await import("../src/remote.mjs");
    const prevUrl = process.env.MIU_DESK_URL;
    const prevTok = process.env.MIU_DESK_TOKEN;
    try {
      process.env.MIU_DESK_TOKEN = "test-token-bc377";
      process.env.MIU_DESK_URL = "http://evil.example.com/rpc";
      const badRes = await remoteRpc({ cmd: "status" }, 1000);
      assert.equal(badRes.ok, false);
      assert.equal(badRes.code, "bad_request");
      assert.match(badRes.error, /https:\/\//);

      process.env.MIU_DESK_URL = "not-a-valid-url";
      const invalidRes = await remoteRpc({ cmd: "status" }, 1000);
      assert.equal(invalidRes.ok, false);
      assert.equal(invalidRes.code, "bad_request");

      // http://[::1] is treated as loopback (passes validateUrl; fails with unreachable/timeout rather than bad_request)
      process.env.MIU_DESK_URL = "http://[::1]:1/rpc";
      const ipv6Res = await remoteRpc({ cmd: "status" }, 1000, { retries: 0 });
      assert.equal(ipv6Res.ok, false);
      assert.notEqual(ipv6Res.code, "bad_request");
    } finally {
      if (prevUrl === undefined) delete process.env.MIU_DESK_URL; else process.env.MIU_DESK_URL = prevUrl;
      if (prevTok === undefined) delete process.env.MIU_DESK_TOKEN; else process.env.MIU_DESK_TOKEN = prevTok;
    }

    // seal.mjs unpackJson attaches code: "bad_request" for malformed decrypted JSON / bad compression flag
    const key = deriveKey("seal-bc377-token");
    const makeRawSealed = (payloadBytes) => {
      const plain = Buffer.allocUnsafe(8 + payloadBytes.length);
      plain.writeBigUInt64BE(BigInt(Date.now()), 0);
      payloadBytes.copy(plain, 8);
      const nonce = crypto.randomBytes(12);
      const cipher = crypto.createCipheriv("aes-256-gcm", key, nonce);
      const enc = Buffer.concat([cipher.update(plain), cipher.final()]);
      return "e1." + Buffer.concat([nonce, enc, cipher.getAuthTag()]).toString("base64url");
    };
    let badFlagErr = null;
    try { openRequest(key, makeRawSealed(Buffer.from([9, 123, 125]))); } catch (e) { badFlagErr = e; }
    assert.equal(badFlagErr?.code, "bad_request");
    let badJsonErr = null;
    try { openRequest(key, makeRawSealed(Buffer.concat([Buffer.from([0]), Buffer.from("{bad json")]))); } catch (e) { badJsonErr = e; }
    assert.equal(badJsonErr?.code, "bad_request");

    // tidy-1835 #3: CLI rejects unknown --flags instead of silently swallowing them
    for (const badArgs of [
      ["handoff", "--unknown"],
      ["handoff", "--screen", "--bogus"],
      ["handoff", "--last", "--bogus"],
      ["takeback", "--bogus"],
      ["record", "stop", "--bogus"],
      ["record", "list", "--bogus"],
      ["agent", "setup", "--bogus"],
      ["agent", "start", "--bogus"],
      ["agent", "status", "--bogus"],
      ["status", "--bogus"],
      ["apps", "--bogus"],
      ["done", "--bogus"],
    ]) {
      let cliErr = null;
      try { await execFileAsync(process.execPath, [CLI, ...badArgs]); } catch (e) { cliErr = e; }
      assert.ok(cliErr && cliErr.code === 2, `CLI must exit 2 on ${badArgs.join(" ")}`);
      assert.match(cliErr.stderr, /unknown option|unexpected argument/i);
    }
  });
} finally {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} remote tests passed`);
if (failed.length) process.exit(1);
