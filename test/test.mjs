// Tests of the script layer against a pretend Mac helper and a pretend broker: no real app is
// touched and no grant is needed. The Swift helper itself is only exercised on a real Mac.
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { chord, rpc } from "../src/base.mjs";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..");
const HOME = mkdtempSync(join(tmpdir(), "miu-desk-test-"));
fs.mkdirSync(join(HOME, "run"), { recursive: true });
const BROKER = join(HOME, "run", "broker.sock");
const env = { ...process.env, MIU_DESK_HOME: HOME, MIU_DESK_BROKER: BROKER, MIU_DESK_HOLDER: "t-test" };

let passed = 0, failed = 0;
const ok = (name, cond, extra = "") => { (cond ? passed++ : failed++); console.log(`${cond ? "ok  " : "FAIL"} ${name}${cond ? "" : `\n     ${extra}`}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

const serve = (path, answer) => new Promise((resolve) => {
  const server = net.createServer((conn) => {
    let buf = "";
    conn.on("data", async (d) => {
      buf += d;
      if (!buf.includes("\n")) return;
      const line = buf;
      buf = "";
      try {
        const res = await answer(JSON.parse(line));
        conn.end(JSON.stringify(res) + "\n");
      } catch (err) {
        conn.end(JSON.stringify({ ok: false, error: err?.message || String(err) }) + "\n");
      }
    });
  });
  server.listen(path, () => resolve(server));
});

const servers = [];
const browsers = new Set();
let relay = null;

try {
  // ---- a pretend Mac: one Notes window --------------------------------------------------
  const mac = {
    requests: [],
    notes: 0,
    title: "",
    blank: false,
    windows: [{ id: 7, title: "Notes", w: 800, h: 600 }],
    closeAfterSnapshot: false,
    clickGate: null,
  };
  const nodes = () => [
    { id: 1, depth: 0, role: "Window", title: "Notes" },
    { id: 2, depth: 1, role: "Button", title: "New Note", press: true, x: 100, y: 40, w: 80, h: 20 },
    { id: 3, depth: 1, role: "TextField", desc: "Title", ...(mac.title ? { value: mac.title } : {}) },
    { id: 4, depth: 1, role: "Button", title: "Delete", press: true },
    { id: 5, depth: 1, role: "Button", title: "Delete", press: true },
    { id: 6, depth: 1, role: "SecureTextField", desc: "Password" },
    ...Array.from({ length: 30 }, (_, i) => ({ id: 100 + i, depth: 2, role: "StaticText", value: `line ${i}` })),
    ...Array.from({ length: mac.notes }, (_, i) => ({ id: 200 + i, depth: 2, role: "StaticText", value: `Untitled ${i + 1}` })),
  ];
  const hasWindow = (id) => id === 0 || mac.windows.some((w) => w.id === id);
  const desk = await serve(join(HOME, "run", "desk.sock"), async (req) => {
    mac.requests.push(req);
    if (req.cmd === "status") return { ok: true, pid: 1, display: "1920×1080 points", accessibility: true, screenRecording: true };
    if (req.cmd === "open") return /missing/i.test(req.app) ? { ok: false, error: `${req.app} is not running` }
      : /terminal/i.test(req.app) && !req.owner ? { ok: false, code: "off_limits", error: "Terminal is off limits: the owner has not opened it to agents" }
      : { ok: true, name: "Notes", bundle: "com.apple.Notes", pid: 9, launched: false, windows: mac.windows };
    if (req.window !== undefined && !hasWindow(req.window)) {
      return { ok: false, code: "no_window", error: `no window ${req.window} on screen now; run \`apps\` for the current list` };
    }
    if (req.cmd === "state" && req.shot) fs.writeFileSync(req.shot, "jpeg-bytes");
    if (req.cmd === "state") {
      if (req.window === 0) return { ok: true, window: 0, app: "screen", title: "whole display", frameW: 1600, frameH: 900, tree: "", nodes: [], ...(req.shot ? { shot: req.shot } : {}) };
      const win = mac.windows.find((w) => w.id === req.window) || mac.windows[0];
      const out = { ok: true, window: win.id, app: "Notes", title: win.title, frameW: 800, frameH: 600, tree: "", nodes: mac.blank ? [] : nodes(), ...(req.shot ? { shot: req.shot } : {}) };
      if (mac.closeAfterSnapshot) {
        mac.closeAfterSnapshot = false;
        mac.windows = [{ id: 8, title: "Other", w: 800, h: 600 }];
      }
      return out;
    }
    if (req.cmd === "click") {
      if (req.owner && mac.clickGate) await mac.clickGate;
      if (req.index === 2) mac.notes++;
      return { ok: true, how: req.index !== undefined ? "accessibility press" : "pointer click, window brought to the front" };
    }
    if (req.cmd === "type") {
      if (req.index === 6 && !req.allowPassword) return { ok: false, code: "password", error: "It is a password field. Passwords require explicit owner authorization: hand this step to the owner (handOff()), or pass allowPassword: true when the owner explicitly provided the credential and asked you to enter it." };
      mac.title += req.text;
      return { ok: true, how: "key events, window brought to the front" };
    }
    if (req.cmd === "key") {
      return { ok: true, how: "key event" };
    }
    if (req.cmd === "set") { mac.title = req.value; return { ok: true, how: "accessibility value" }; }
    return { ok: true };
  });
  servers.push(desk);

  // ---- a pretend broker -----------------------------------------------------------------
  const broker = { leases: [], released: [], busy: false };
  const brokerServer = await serve(BROKER, (req) => {
    if (req.op === "lease") { if (broker.busy) return { ok: false, code: "busy", error: "the screen is being used by task t1 (book a table). Wait a minute and try again." }; broker.leases.push(req.device); return { ok: true }; }
    if (req.op === "release") { broker.released.push(req.device); return { ok: true }; }
    return { ok: false, error: "unknown op" };
  });
  servers.push(brokerServer);

  // Asynchronous on purpose: the pretend servers live in this process and must keep answering.
  const cli = (args, input = "", extra = {}) => new Promise((resolve) => {
    const child = spawn(process.execPath, [join(REPO, "src", "cli.mjs"), ...args], { env: { ...env, ...extra } });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (out += d));
    child.on("close", (code) => resolve({ out, code }));
    child.stdin.end(input);
  });
  const script = (code) => cli(["nodejs"], code);

  // ---- unit regressions for base.mjs (UTF-8 rpc & chord) --------------------------------
  {
    const utf8Sock = join(HOME, "run", "utf8.sock");
    const payload = Buffer.from(JSON.stringify({ ok: true, text: "你好世界🚀中文测试" }) + "\n", "utf8");
    const utf8Server = await new Promise((resolve) => {
      const s = net.createServer((conn) => {
        conn.once("data", () => {
          // Split 2 bytes at a time so multi-byte UTF-8 sequences (3-byte CJK & 4-byte emoji) cross chunk boundaries.
          let off = 0;
          const sendNext = () => {
            if (off >= payload.length) return conn.end();
            conn.write(payload.subarray(off, off + 2));
            off += 2;
            setImmediate(sendNext);
          };
          sendNext();
        });
      });
      s.listen(utf8Sock, () => resolve(s));
    });
    servers.push(utf8Server);
    const res = await rpc(utf8Sock, { cmd: "ping" });
    ok("rpc decodes multi-byte UTF-8 split across socket chunks without corruption", res?.ok === true && res.text === "你好世界🚀中文测试", JSON.stringify(res));
    ok('chord preserves "+" in standalone "+" and "Meta++" / "Meta+Shift++"', chord("+") === "+" && chord("Meta++") === "cmd++" && chord("Meta+Shift++") === "cmd+shift++", `${chord("+")} | ${chord("Meta++")} | ${chord("Meta+Shift++")}`);
  }

  // ---- scripts ---------------------------------------------------------------------------
  let r = await script(`const win = await app("Notes")`);
  ok("nothing is printed that the script does not print", r.code === 0 && r.out.trim() === "", r.out);

  r = await script(`const win = await app("Notes")\nconsole.log(await win.snapshot())`);
  ok("a snapshot is the window as text, with refs", r.code === 0 && r.out.includes("Notes · window 7") && r.out.includes("800×600") && r.out.includes('@2 button "New Note"') && r.out.includes("@3 textfield (Title)"), r.out);

  r = await script(`const win = await app("Notes")\nconsole.log(await win.click('text=New Note'))\nconsole.log(await win.snapshot({ changes: true }))`);
  ok("an action returns a receipt saying how it was done", r.out.includes('"action": "click"') && r.out.includes('@2 button \\"New Note\\"') && r.out.includes("accessibility press"), r.out);
  ok("snapshot({ changes: true }) gives only what differs from the one before", r.code === 0 && /\[1 change since the snapshot before[^\n]*\n\+ @200 statictext ="Untitled 1"/.test(r.out) && !r.out.includes("line 3"), r.out);
  ok("acting takes the screen's lease from the broker", broker.leases.includes("screen"));

  r = await script(`const win = await app("Notes")\nawait win.click('text=Delete')`);
  ok("an ambiguous selector is refused with a code and the candidates", r.code === 1 && r.out.includes("DESK_AMBIGUOUS") && r.out.includes("matches 2 elements") && r.out.includes("@4 button") && r.out.includes("@5 button") && !mac.requests.some((q) => q.cmd === "click" && (q.index === 4 || q.index === 5)), r.out);

  r = await script(`const win = await app("Notes")\nawait win.click('role=button[name="Delete"] >> nth=1')\nawait win.click("loc=role:button[name='New Note']")\nawait win.fill('role=input[name="Title"]', "买牛奶")\nconsole.log(await win.snapshot({ changes: true }))`);
  ok("role selectors in both spellings, nth and fill reach the helper", r.code === 0 && mac.requests.some((q) => q.cmd === "click" && q.index === 5) && mac.requests.filter((q) => q.cmd === "click" && q.index === 2).length === 2 && mac.requests.some((q) => q.cmd === "set" && q.index === 3 && q.value === "买牛奶"), r.out);
  ok("a changed value shows as ~", r.out.includes('~ @3 textfield (Title) ="买牛奶"'), r.out);

  // Regression: #act() throws DESK_WINDOW_CLOSED instead of silently rebinding and clicking a different window.
  mac.requests.length = 0;
  mac.closeAfterSnapshot = true;
  r = await script(`const win = await app("Notes")\nawait win.snapshot()\nawait win.click("@2")`);
  ok("acting after the bound window closes throws DESK_WINDOW_CLOSED and never clicks the replacement window", r.code === 1 && r.out.includes("DESK_WINDOW_CLOSED") && !mac.requests.some((q) => q.cmd === "click" && q.window === 8), `${r.out} | ${JSON.stringify(mac.requests)}`);
  mac.windows = [{ id: 7, title: "Notes", w: 800, h: 600 }];

  r = await script(`const win = await app("Notes")
await win.mouse.click(10, 20, { button: "right" })
await win.mouse.move(30, 40); await win.mouse.down(); await win.mouse.move(60, 70); await win.mouse.up()
await win.mouse.wheel(0, 240)
await win.hover("@2")
await win.keyboard.type("abc")
await win.keyboard.press("Meta+Shift+S")
await win.keyboard.press("Enter")
await win.keyboard.press("cmd+delete")
await win.dragAndDrop("@2", [300, 300])`);
  const q = (f) => mac.requests.some(f);
  ok("the pointer works without the element list: click, press-move-release, wheel in pixels, hover", r.code === 0 && q((x) => x.cmd === "click" && x.x === 10 && x.y === 20 && x.button === "right") && q((x) => x.cmd === "mouse" && x.phase === "down" && x.x === 30 && x.y === 40) && q((x) => x.cmd === "mouse" && x.phase === "up" && x.x === 60 && x.y === 70) && q((x) => x.cmd === "scroll" && x.dy === 240 && x.pixels === true && x.x === 60) && q((x) => x.cmd === "mouse" && x.phase === "move" && x.x === 140 && x.y === 50), r.out);
  ok("keys are taken in a browser's spelling and in the Mac's", q((x) => x.cmd === "key" && x.combo === "cmd+shift+s") && q((x) => x.cmd === "key" && x.combo === "return") && q((x) => x.cmd === "key" && x.combo === "cmd+delete") && q((x) => x.cmd === "type" && x.text === "abc" && x.index === undefined), JSON.stringify(mac.requests.filter((x) => x.cmd === "key")));
  ok("dragAndDrop goes from an element's centre to a point", q((x) => x.cmd === "drag" && x.x === 140 && x.y === 50 && x.x2 === 300 && x.y2 === 300));

  mac.blank = true;
  r = await script(`const win = await app("Notes")\nconsole.log(await win.snapshot())\nconsole.log(await win.screenshot({ path: "${join(HOME, "pic.jpg")}" }))`);
  const blankShot = r.out.match(/\[screenshot:\s*([^\s)]+)/)?.[1];
  ok("a window without elements says so and comes with a picture", r.code === 0 && r.out.includes("exposes no elements") && !!blankShot && fs.existsSync(blankShot) && r.out.includes("800×600"), r.out);
  ok("screenshot saves where asked and returns the path", r.out.includes(join(HOME, "pic.jpg")) && fs.existsSync(join(HOME, "pic.jpg")), r.out);
  mac.blank = false;

  r = await script(`const win = await app("Notes")\nawait win.type("@6", "hunter2")\nconsole.log("not reached")`);
  ok("typing into a password field is refused with DESK_PASSWORD_FIELD and stops the script", r.code === 1 && r.out.includes("DESK_PASSWORD_FIELD") && r.out.includes("password field") && !r.out.includes("not reached"), r.out);

  mac.requests.length = 0;
  r = await script(`const win = await app("Notes")
console.log(await win.type("@6", "hunter2-secret", { allowPassword: true }))
console.log(await win.keyboard.type("kbd-secret", { allowPassword: true }))
console.log(await win.keyboard.press("s", { allowPassword: true }))`);
  ok("allowPassword: true forwards opt-in to helper and redacts type/keyboard.type/keyboard.press receipts to ***",
    r.code === 0 &&
    !r.out.includes("hunter2-secret") && !r.out.includes("kbd-secret") && !r.out.includes('"target": "s"') &&
    r.out.includes("***") &&
    mac.requests.some((x) => x.cmd === "type" && x.index === 6 && x.text === "hunter2-secret" && x.allowPassword === true) &&
    mac.requests.some((x) => x.cmd === "type" && x.index === undefined && x.text === "kbd-secret" && x.allowPassword === true) &&
    mac.requests.some((x) => x.cmd === "key" && x.combo === "s" && x.allowPassword === true),
    `${r.out} | ${JSON.stringify(mac.requests)}`);

  r = await script(`await app("Terminal")`);
  ok("a closed app is refused with DESK_OFF_LIMITS", r.code === 1 && r.out.includes("DESK_OFF_LIMITS") && r.out.includes("off limits"), r.out);

  mac.requests.length = 0;
  r = await script(`console.log(JSON.stringify(await handOff("Terminal", "run the sudo command")))`);
  ok("a closed app can still be handed to the owner, and only as the owner's", r.code === 0 && r.out.includes('"handedOff"') && mac.requests.filter((x) => x.cmd === "open" || x.cmd === "activate").length === 2 && mac.requests.filter((x) => x.cmd === "open" || x.cmd === "activate").every((x) => x.owner === true) && !mac.requests.some((x) => x.cmd === "state"), r.out + JSON.stringify(mac.requests));
  r = await script(`await handOff("Terminal", "x")\nawait app("Terminal")`);
  ok("handing it off does not open it to the script", r.code === 1 && r.out.includes("off limits"), r.out);

  r = await script(`const win = await app("Notes")\nawait win.waitForSelector('text=Nowhere', { timeout: 60 })`);
  ok("waitForSelector reports what did not appear", r.code === 1 && r.out.includes("DESK_WAIT_TIMEOUT") && r.out.includes("did not appear"), r.out);

  broker.busy = true;
  const made = mac.notes;
  r = await script(`const win = await app("Notes")\nawait win.click("@2")`);
  ok("a busy screen is reported in the broker's words and nothing is clicked", r.code === 1 && r.out.includes("DESK_BUSY") && r.out.includes("being used by task t1") && mac.notes === made, r.out);
  broker.busy = false;

  r = await script(`help("win.click")\nconst fsp = await import("node:fs/promises")\nconsole.log(typeof fsp.readFile)`);
  ok("help prints an entry, and the script is ordinary Node", r.code === 0 && r.out.includes("win.click") && r.out.includes("clickCount") && r.out.includes("function"), r.out);

  r = await cli(["nodejs", "-e", `console.log((await status()).slice(0, 16))`]);
  ok("a script can be given with -e", r.code === 0 && r.out.includes("Miu Desk running"), r.out);

  // CLI flag validation & timeout exit regressions
  r = await cli(["nodejs", "--timeout", "abc", "-e", "console.log(1)"]);
  ok("cli rejects non-numeric --timeout explicitly instead of silent fallback", r.code === 2 && r.out.includes("--timeout"), r.out);
  r = await cli(["nodejs", "--timeout"]);
  ok("cli rejects missing --timeout value explicitly", r.code === 2 && r.out.includes("--timeout"), r.out);
  r = await cli(["nodejs", join(HOME, "does-not-exist.mjs")]);
  ok("cli reports missing script file cleanly without a stack trace", r.code === 1 && r.out.includes("ENOENT") && !r.out.includes("at readFileSync"), r.out);
  mac.requests.length = 0;
  r = await cli(["nodejs", "--timeout", "0.08"], `const win = await app("Notes"); for (;;) { await sleep(25); await win.mouse.click(1, 1); }`);
  const clicksAtExit = mac.requests.filter((x) => x.cmd === "click").length;
  await sleep(80);
  const clicksAfterExit = mac.requests.filter((x) => x.cmd === "click").length;
  ok("timed-out script exits immediately so background loops stop clicking", r.code === 1 && r.out.includes("DESK_SCRIPT_TIMEOUT") && clicksAfterExit === clicksAtExit, `${r.out} | ${clicksAtExit} -> ${clicksAfterExit}`);

  r = await script(`console.log(await finish())`);
  const afterFinish = await script(`const win = await app("Notes")\nconsole.log(await win.snapshot({ changes: true }))`);
  ok("finish releases the screen and forgets the snapshots", r.code === 0 && broker.released.includes("screen") && afterFinish.code === 0 && afterFinish.out.includes('@2 button "New Note"') && !afterFinish.out.includes("change since the snapshot before"), r.out + " | " + afterFinish.out);

  // ---- a hand-off link ------------------------------------------------------------------
  // The real relay (bound to PORT=0), pretend owner's browsers (this process), the pretend Mac helper.
  {
    relay = spawn(process.execPath, [join(REPO, "relay", "handoff-relay.mjs")], { env: { ...process.env, PORT: "0" }, stdio: ["ignore", "pipe", "pipe"] });
    const port = await new Promise((resolve, reject) => {
      let out = "";
      const timer = setTimeout(() => reject(new Error(`relay did not print bound port: ${out}`)), 5000);
      relay.stdout.on("data", (d) => {
        out += d;
        const m = out.match(/hand-off relay on http:\/\/[^:]+:(\d+)/);
        if (m) { clearTimeout(timer); resolve(Number(m[1])); }
      });
      relay.stderr.on("data", (d) => (out += d));
      relay.once("exit", (code) => { clearTimeout(timer); reject(new Error(`relay exited early (${code}): ${out}`)); });
    });
    const wait = async (cond, ms = 6000) => {
      const until = Date.now() + ms;
      while (!(await cond())) {
        if (Date.now() >= until) return false;
        await sleep(10);
      }
      return true;
    };

    // Relay hardening regressions: malformed URL, CSP Host injection, and upgrade coalesced `head`.
    {
      const rawReq = (data) => new Promise((resolve) => {
        const s = net.connect(port, "127.0.0.1");
        let resp = Buffer.alloc(0);
        s.on("connect", () => s.write(data));
        s.on("data", (d) => { resp = Buffer.concat([resp, d]); });
        s.on("close", () => resolve(resp));
        s.on("error", () => resolve(resp));
        setTimeout(() => { try { s.destroy(); } catch {} }, 1500).unref();
      });
      const badHttp = (await rawReq("GET http://[::1 HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n")).toString();
      const badUp = (await rawReq("GET http://[::1 HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n")).toString();
      const stillUp = await fetch(`http://127.0.0.1:${port}/`).then((res) => res.status === 404, () => false);
      ok("relay rejects malformed HTTP/upgrade URLs without crashing", badHttp.startsWith("HTTP/1.1 400") && (badUp === "" || badUp.startsWith("HTTP/1.1 400")) && stillUp, `${badHttp} | ${badUp} | ${stillUp}`);

      const cspResp = (await rawReq("GET /h/12345678901234567890 HTTP/1.1\r\nHost: evil.test; script-src *\r\nConnection: close\r\n\r\n")).toString();
      ok("relay sanitizes Host header in CSP to prevent header injection", cspResp.includes("200 OK") && !cspResp.includes("evil.test") && cspResp.includes("connect-src 'self' ws: wss:"), cspResp.slice(0, 400));

      // Send Upgrade + first masked WebSocket frame in a single TCP write (exercises `upgrade` 3rd arg `head`).
      const headId = "headtest0123456789012345";
      const payload = Buffer.from(JSON.stringify({ hostKey: "hostkey-01234567890123456789" }));
      const mask = Buffer.from([1, 2, 3, 4]);
      const masked = Buffer.from(payload);
      for (let i = 0; i < masked.length; i++) masked[i] ^= mask[i & 3];
      const frame = Buffer.concat([Buffer.from([0x81, 0x80 | payload.length]), mask, masked]);
      const reqHead = Buffer.from(
        `GET /h/${headId}/host HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n`,
      );
      const headReply = await new Promise((resolve) => {
        const s = net.connect(port, "127.0.0.1");
        let resp = Buffer.alloc(0);
        const timer = setTimeout(() => { s.destroy(); resolve(resp); }, 1500);
        s.on("connect", () => s.write(Buffer.concat([reqHead, frame])));
        s.on("data", (d) => {
          resp = Buffer.concat([resp, d]);
          if (resp.includes(Buffer.from('{"guests":[]}'))) { clearTimeout(timer); s.destroy(); resolve(resp); }
        });
        s.on("error", () => { clearTimeout(timer); resolve(resp); });
      });
      ok("relay processes first WebSocket frame coalesced in upgrade head", headReply.includes(Buffer.from("101 Switching Protocols")) && headReply.includes(Buffer.from('{"guests":[]}')), headReply.toString("utf8"));
    }

    const told = join(HOME, "events");
    const relayEnv = { MIU_DESK_RELAY: `http://127.0.0.1:${port}`, MIU_DESK_RELAY_LINK: "https://relay.test", MIU_DESK_HANDOFF_EVENT: `printf '%s %s %s\\n' "$MIU_DESK_HOLDER" "$MIU_DESK_EVENT" "$MIU_DESK_TEXT" >> "${told}"`, MIU_DESK_BYE_MS: "150", MIU_DESK_GONE_MS: "1500" };
    r = await cli(["handoff", "Notes", "sign", "in"], "", relayEnv);
    const link = r.out.match(/https:\/\/relay\.test\/h\/([\w-]+)#k=([\w-]+)/);
    ok("with a relay configured, a hand-off returns a link for the owner", r.code === 0 && !!link && r.out.includes('"again": false') && mac.requests.some((x) => x.cmd === "activate" && x.window === 7), r.out);
    const [, id, k] = link || [];
    const key = Buffer.from(k || "", "base64url");
    const seal = (secret, obj) => { const iv = crypto.randomBytes(12), c = crypto.createCipheriv("aes-256-gcm", secret, iv); return Buffer.concat([iv, c.update(JSON.stringify(obj)), c.final(), c.getAuthTag()]); };

    // A browser: tries until the host has opened the session, keeps the first picture, status, pongs, and raw frames.
    const browserAt = (sid, secret) => {
      let stopped = false, retry = null;
      const b = {
        head: null,
        status: null,
        raw: [],
        pongs: [],
        closed: null,
        ws: null,
        send: (obj) => b.ws.send(seal(secret, obj)),
        close: () => { stopped = true; clearTimeout(retry); try { b.ws?.close(); } catch {} },
      };
      const open = () => {
        if (stopped) return;
        b.ws = new WebSocket(`ws://127.0.0.1:${port}/h/${sid}/guest`);
        b.ws.binaryType = "arraybuffer";
        b.ws.onerror = () => {};
        b.ws.onclose = (e) => {
          if (!stopped && e.code === 4404) { retry = setTimeout(open, 15); }
          else b.closed = e.code;
        };
        b.ws.onmessage = (m) => {
          const raw = Buffer.from(m.data);
          b.raw.push(raw);
          const d = crypto.createDecipheriv("aes-256-gcm", secret, raw.subarray(0, 12));
          d.setAuthTag(raw.subarray(raw.length - 16));
          const plain = Buffer.concat([d.update(raw.subarray(12, raw.length - 16)), d.final()]);
          const headLen = plain.readUInt32BE(0);
          const head = JSON.parse(plain.subarray(4, 4 + headLen).toString());
          if (head.status) b.status = head.status;
          if (head.pong !== undefined) b.pongs.push(head.pong);
          if (head.n && !b.head) b.head = { ...head, picture: plain.subarray(4 + headLen).toString() };
        };
      };
      open();
      browsers.add(b);
      return b;
    };
    let pingSeq = 1;
    const sync = async (b) => {
      const n = pingSeq++;
      b.send({ t: "ping", n });
      return wait(() => b.pongs.includes(n), 3000);
    };

    // Before any browser opens the link, the agent must NOT be deadlocked with DESK_OWNER_BUSY.
    r = await script(`const win = await app("Notes")\nawait win.click("@2")`);
    ok("before any browser opens the hand-off link, agent actions are not blocked by DESK_OWNER_BUSY", r.code === 0, r.out);

    const browser = browserAt(id, key);
    await wait(() => browser.head);
    ok("the owner's browser gets the window's picture, and the relay only ever holds it sealed", browser.head?.app === "Notes" && browser.head?.w === 800 && browser.head?.picture === "jpeg-bytes" && !browser.raw.some((x) => x.includes("jpeg-bytes") || x.includes("Notes")), JSON.stringify(browser.head));
    const events = () => { try { return fs.readFileSync(told, "utf8"); } catch { return ""; } };
    ok("opening the link is told to the task", await wait(() => events().includes("t-test opened")), events());
    const second = browserAt(id, key);
    ok("a second browser (another device) sees it too, and the task is told", await wait(() => second.head) && second.head?.picture === "jpeg-bytes" && await wait(() => events().includes("viewers")), events());
    const before = Date.now();
    for (const e of [{ t: "click", x: 40, y: 50 }, { t: "type", text: "s3cret" }]) second.send(e);
    await wait(() => mac.requests.some((q) => q.cmd === "type" && q.owner === true), 2000);
    ok("the owner's click and typing reach the window as the owner's, promptly", mac.requests.some((q) => q.cmd === "click" && q.x === 40 && q.y === 50 && q.owner === true && q.window === 7) && mac.requests.some((q) => q.cmd === "type" && q.text === "s3cret" && q.owner === true) && Date.now() - before < 1500, `${Date.now() - before}ms`);
    ok("operating is told to the task, and nothing typed is in what the task is told", await wait(() => events().includes("operating")) && !events().includes("s3cret"), events());

    // Continuous control toggle: owner holds control -> agent blocked; hand back to agent -> agent works & page stays open; take over again -> agent blocked again.
    r = await script(`const win = await app("Notes")\nawait win.click("@2")`);
    ok("while the owner holds control, agent actions are refused with DESK_OWNER_BUSY", r.code === 1 && r.out.includes("DESK_OWNER_BUSY"), r.out);
    r = await script(`const win = await app("Notes")\nconsole.log(await win.snapshot())`);
    ok("reading the screen still works while the owner holds control", r.code === 0 && r.out.includes("Notes · window 7"), r.out);

    // Regression: switching control back to agent clears queued owner inputs so they never fire after handback.
    mac.requests.length = 0;
    let releaseClick;
    mac.clickGate = new Promise((res) => { releaseClick = res; });
    browser.send({ t: "click", x: 11, y: 11 });
    browser.send({ t: "click", x: 22, y: 22 });
    browser.send({ t: "click", x: 33, y: 33 });
    await wait(() => mac.requests.some((x) => x.cmd === "click" && x.x === 11 && x.owner === true), 2000);
    browser.send({ t: "control", who: "agent" });
    await wait(() => browser.status?.control === "agent" && second.status?.control === "agent");
    releaseClick();
    mac.clickGate = null;
    await sync(browser);
    ok("returning control to the agent clears queued remote inputs", !mac.requests.some((x) => x.cmd === "click" && (x.x === 22 || x.x === 33)), JSON.stringify(mac.requests));

    ok("handing control back to the agent emits return, syncs both browsers to agent, and keeps the link open", await wait(() => events().includes("t-test return")) && browser.status?.control === "agent" && second.status?.control === "agent" && browser.closed === null && second.closed === null, `${events()} | ${JSON.stringify(browser.status)}`);
    mac.requests.length = 0;
    second.send({ t: "click", x: 10, y: 10 });
    await sync(second);
    ok("remote clicks from a browser are ignored while the agent holds control", !mac.requests.some((q) => q.cmd === "click" && q.owner === true), JSON.stringify(mac.requests));
    r = await script(`const win = await app("Notes")\nawait win.click("@2")`);
    ok("once control is returned to the agent, agent actions work again", r.code === 0, r.out);
    second.send({ t: "control", who: "owner" });
    ok("taking control back emits takeover and syncs both browsers to owner", await wait(() => events().includes("t-test takeover") && browser.status?.control === "owner" && second.status?.control === "owner") && events().includes("DESK_OWNER_BUSY"), `${events()} | ${JSON.stringify(second.status)}`);
    r = await script(`const win = await app("Notes")\nawait win.click("@2")`);
    ok("taking control back blocks agent actions again", r.code === 1 && r.out.includes("DESK_OWNER_BUSY"), r.out);

    // Hand back again, then re-hand-off from the agent side: control flips back to owner via SIGUSR1 without closing the page.
    browser.send({ t: "control", who: "agent" });
    await wait(() => browser.status?.control === "agent");
    r = await cli(["handoff", "Notes", "again"], "", relayEnv);
    ok("handing off the same window again gives the same link and returns control to the owner", r.code === 0 && r.out.includes(`/h/${id}#k=${k}`) && r.out.includes('"again": true') && await wait(() => browser.status?.control === "owner"), `${r.out} | ${JSON.stringify(browser.status)}`);
    r = await cli(["nodejs"], `const win = await app("Notes")\nconsole.log(await win.takeBack())`, relayEnv);
    ok("takeBack says the owner operated it and leaves no hand-off files behind", r.code === 0 && r.out.includes('"ownerOperated": true') && !fs.readdirSync(join(HOME, "run")).some((f) => f.startsWith("handoff-")), r.out + fs.readdirSync(join(HOME, "run")).join());
    ok("taking it back closes every open page", await wait(() => browser.closed === 4410 && second.closed === 4410), `${browser.closed} ${second.closed}`);

    // Regression: stream port change must NOT reuse the stale link.
    {
      const r1 = await cli(["handoff", "--stream", "127.0.0.1:27183", "Phone", "first"], "", relayEnv);
      const l1 = r1.out.match(/https:\/\/relay\.test\/h\/([\w-]+)#k=([\w-]+)/);
      const r2 = await cli(["handoff", "--stream", "127.0.0.1:27183", "Phone", "same"], "", relayEnv);
      const r3 = await cli(["handoff", "--stream", "127.0.0.1:27184", "Phone", "other", "port"], "", relayEnv);
      const l3 = r3.out.match(/https:\/\/relay\.test\/h\/([\w-]+)#k=([\w-]+)/);
      ok("stream handoff reuses same host:port but starts a new link when port changes", r1.code === 0 && !!l1 && r2.out.includes('"again": true') && r2.out.includes(`/h/${l1[1]}`) && r3.code === 0 && !!l3 && r3.out.includes('"again": false') && l3[1] !== l1[1], `${r1.out} | ${r2.out} | ${r3.out}`);
      await cli(["takeback"], "", relayEnv);
    }

    // Distinguish explicit page close (bye -> quick closed) vs unannounced disconnect (backgrounded mobile -> long grace),
    // no spurious closed when already returned, and SIGUSR1 clearing a pending closedTimer.
    {
      const ev2 = join(HOME, "events2");
      const env2 = { ...relayEnv, MIU_DESK_HANDOFF_EVENT: `printf '%s\\n' "$MIU_DESK_EVENT" >> "${ev2}"`, MIU_DESK_BYE_MS: "60", MIU_DESK_GONE_MS: "350" };
      const evText = () => { try { return fs.readFileSync(ev2, "utf8"); } catch { return ""; } };
      r = await cli(["handoff", "--screen", "close", "test"], "", env2);
      const [, id2, k2] = r.out.match(/https:\/\/relay\.test\/h\/([\w-]+)#k=([\w-]+)/) || [];
      const key2 = Buffer.from(k2 || "", "base64url");
      // 1. Unannounced disconnect (e.g. switching to Authenticator) does NOT fire closed at BYE_MS.
      let g = browserAt(id2, key2);
      await wait(() => g.status && evText().includes("opened"));
      const disconnectedAt = Date.now();
      g.close();
      await sleep(140);
      ok("unannounced disconnect (backgrounding for 2FA) does not fire closed right away", !evText().includes("closed"), evText());
      // 2. Regression (BC-225): SIGUSR1 re-handoff while closedTimer is pending (0 guests) clears the
      // stale timer without firing closed, releases control to agent (no deadlock if owner never opens),
      // and re-arms grantOnJoin so reconnecting grants owner control immediately.
      await cli(["handoff", "--screen", "re-handoff", "cancels", "timer"], "", env2);
      const waitPastGone = 460 - (Date.now() - disconnectedAt);
      if (waitPastGone > 0) await sleep(waitPastGone);
      const notDeadlocked = await script(`const win = await app("Notes")\nawait win.click("@2")`);
      ok("SIGUSR1 re-handoff with 0 guests clears pending closedTimer without deadlocking agent", !evText().includes("closed") && notDeadlocked.code === 0, `${evText()} | ${notDeadlocked.out}`);
      // 3. Reconnect -> grantOnJoin grants owner immediately; explicitly send bye and close -> fires closed quickly!
      g = browserAt(id2, key2);
      await wait(() => g.status?.control === "owner");
      const ownedAgain = await script(`const win = await app("Notes")\nawait win.click("@2")`);
      ok("reconnecting after SIGUSR1 immediately grants owner control again", ownedAgain.code === 1 && ownedAgain.out.includes("DESK_OWNER_BUSY") && ownedAgain.out.includes("takeback"), ownedAgain.out);
      g.send({ t: "bye" });
      await sync(g);
      g.close();
      ok("explicit pagehide (bye) fires closed promptly as fallback", await wait(() => evText().includes("closed"), 1500), evText());
      // 4. Re-hand-off, click return, then close with bye -> must NOT emit another closed.
      await cli(["handoff", "--screen", "close", "test", "2"], "", env2);
      const beforeClosed = evText().split("closed").length - 1;
      g = browserAt(id2, key2);
      await wait(() => g.status?.control === "owner");
      g.send({ t: "control", who: "agent" });
      await wait(() => evText().includes("return") && g.status?.control === "agent");
      g.send({ t: "bye" });
      await sync(g);
      g.close();
      await sleep(140);
      ok("closing the page after already handing control back does not emit a spurious closed", (evText().split("closed").length - 1) === beforeClosed && !evText().includes("idle"), evText());
      await cli(["takeback"], "", env2);
    }

    // Regression (BC-225): half-open/silent mobile socket (never closes TCP, stops sending 2s pings)
    // is evicted after MIU_DESK_GUEST_STALE_MS and returns control to agent after GONE_MS.
    {
      const ev4 = join(HOME, "events4");
      const env4 = { ...relayEnv, MIU_DESK_HANDOFF_EVENT: `printf '%s\\n' "$MIU_DESK_EVENT" >> "${ev4}"`, MIU_DESK_GUEST_STALE_MS: "150", MIU_DESK_GONE_MS: "100" };
      const evText4 = () => { try { return fs.readFileSync(ev4, "utf8"); } catch { return ""; } };
      r = await cli(["handoff", "--screen", "stale", "test"], "", env4);
      const [, id4, k4] = r.out.match(/https:\/\/relay\.test\/h\/([\w-]+)#k=([\w-]+)/) || [];
      const g4 = browserAt(id4, Buffer.from(k4 || "", "base64url"));
      await wait(() => g4.status?.control === "owner");
      // Keep the WebSocket open without sending any keepalive pings: host must drop it as silent and release control.
      ok("silent half-open guest is evicted and returns control to agent", await wait(() => evText4().includes("closed"), 2500), evText4());
      const unblocked = await script(`const win = await app("Notes")\nawait win.click("@2")`);
      ok("agent actions succeed after silent half-open guest is evicted", unblocked.code === 0, unblocked.out);
      g4.close();
      await cli(["takeback"], "", env4);
    }

    // Post-operation idle auto-return (2 min in prod; 120 ms here): never fires before operating, fires after operating + inactivity, flips control to agent and keeps the page open.
    {
      const ev3 = join(HOME, "events3");
      const env3 = { ...relayEnv, MIU_DESK_HANDOFF_EVENT: `printf '%s\\n' "$MIU_DESK_EVENT" >> "${ev3}"`, MIU_DESK_IDLE_MS: "120" };
      const evText3 = () => { try { return fs.readFileSync(ev3, "utf8"); } catch { return ""; } };
      r = await cli(["handoff", "--screen", "idle", "test"], "", env3);
      const [, id3, k3] = r.out.match(/https:\/\/relay\.test\/h\/([\w-]+)#k=([\w-]+)/) || [];
      const b3 = browserAt(id3, Buffer.from(k3 || "", "base64url"));
      await wait(() => b3.status);
      await sleep(180);
      ok("waiting without operating never triggers idle auto-return", !evText3().includes("idle") && b3.status?.control === "owner", `${evText3()} | ${JSON.stringify(b3.status)}`);
      b3.send({ t: "click", x: 20, y: 20 });
      ok("operating then staying idle automatically returns control to the agent and keeps the page open", await wait(() => evText3().includes("idle") && b3.status?.control === "agent", 2000) && b3.closed === null, `${evText3()} | ${JSON.stringify(b3.status)}`);
      b3.close();
      await cli(["takeback"], "", env3);
    }

    // Whole-screen hand-off: brings a named app (or the last window) to the front when open, still succeeds when not.
    mac.requests.length = 0;
    r = await cli(["handoff", "--screen", "--front", "Notes", "whole", "mac"], "", relayEnv);
    const sLink = r.out.match(/https:\/\/relay\.test\/h\/([\w-]+)#k=([\w-]+)/);
    ok("handoff --screen --front activates that app and hands off the whole display", r.code === 0 && !!sLink && r.out.includes("with Notes in front") && mac.requests.some((x) => x.cmd === "activate" && x.window === 7 && x.owner === true), r.out);
    const [, sid, sk] = sLink || [];
    const sBrowser = browserAt(sid, Buffer.from(sk || "", "base64url"));
    await wait(() => sBrowser.head);
    ok("whole-screen hand-off sends the display (window 0) with empty title and the front app name", sBrowser.head?.w === 1600 && sBrowser.head?.h === 900 && sBrowser.head?.title === "" && sBrowser.head?.app === "Notes" && mac.requests.some((x) => x.cmd === "state" && x.window === 0 && x.owner === true), JSON.stringify(sBrowser.head));
    sBrowser.close();
    mac.requests.length = 0;
    r = await cli(["handoff", "--screen", "--front", "Missing", "still", "works"], "", relayEnv);
    ok("handoff --screen --front still returns the same whole-screen link if the app is not open, and reports frontError", r.code === 0 && r.out.includes('"again": true') && r.out.includes('"frontError": "Missing is not running"') && !mac.requests.some((x) => x.cmd === "activate"), r.out);
    await cli(["takeback"], "", relayEnv);
    await script(`await finish()`);
    r = await cli(["handoff", "--screen", "--front-last", "no", "last"], "", relayEnv);
    ok("handoff --screen --front-last reports frontError when no previous window is recorded", r.code === 0 && r.out.includes('"frontError": "no previous window recorded for this holder"'), r.out);
    await cli(["takeback"], "", relayEnv);
    mac.requests.length = 0;
    await script(`await app("Notes")`);
    r = await cli(["handoff", "--screen", "--front-last", "last", "app"], "", relayEnv);
    ok("handoff --screen --front-last activates the last window and hands off the whole display", r.code === 0 && r.out.includes("with Notes in front") && mac.requests.some((x) => x.cmd === "activate" && x.window === 7 && x.owner === true), r.out);
    await cli(["takeback"], "", relayEnv);
  }

  const skill = (await cli(["skill"])).out;
  ok("skill prints the guide", skill.includes("# miu-desk") && skill.includes("win.mouse"));
} finally {
  for (const b of browsers) { try { b.close(); } catch {} }
  // Stop any lingering handoff host processes recorded in temp HOME.
  try {
    const runDir = join(HOME, "run");
    for (const f of fs.readdirSync(runDir)) {
      if (!f.startsWith("handoff-") || !f.endsWith(".json")) continue;
      try {
        const s = JSON.parse(fs.readFileSync(join(runDir, f), "utf8"));
        if (s?.pid && alive(s.pid)) {
          try { process.kill(s.pid, "SIGTERM"); } catch {}
          for (let i = 0; i < 75 && alive(s.pid); i++) await sleep(10);
          if (alive(s.pid)) try { process.kill(s.pid, "SIGKILL"); } catch {}
        }
      } catch {}
    }
  } catch {}
  if (relay && relay.exitCode === null) {
    try { relay.kill("SIGTERM"); } catch {}
    for (let i = 0; i < 75 && relay.exitCode === null; i++) await sleep(10);
    if (relay.exitCode === null) try { relay.kill("SIGKILL"); } catch {}
  }
  for (const s of servers) { try { s.close(); } catch {} }
  try { fs.rmSync(HOME, { recursive: true, force: true }); } catch {}
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
