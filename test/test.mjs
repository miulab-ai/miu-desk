// Tests of the script layer against a pretend Mac helper and a pretend broker: no real app is
// touched and no grant is needed. The Swift helper itself is only exercised on a real Mac.
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..");
const HOME = mkdtempSync(join(tmpdir(), "miu-desk-test-"));
fs.mkdirSync(join(HOME, "run"), { recursive: true });
const BROKER = join(HOME, "run", "broker.sock");
const env = { ...process.env, MIU_DESK_HOME: HOME, MIU_DESK_BROKER: BROKER, MIU_DESK_HOLDER: "t-test" };

let passed = 0, failed = 0;
const ok = (name, cond, extra = "") => { (cond ? passed++ : failed++); console.log(`${cond ? "ok  " : "FAIL"} ${name}${cond ? "" : `\n     ${extra}`}`); };

const serve = (path, answer) => new Promise((resolve) => {
  const server = net.createServer((conn) => {
    let buf = "";
    conn.on("data", (d) => {
      buf += d;
      if (!buf.includes("\n")) return;
      conn.end(JSON.stringify(answer(JSON.parse(buf))) + "\n");
    });
  });
  server.listen(path, () => resolve(server));
});

// ---- a pretend Mac: one Notes window --------------------------------------------------
const mac = { requests: [], notes: 0, title: "" };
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
const desk = await serve(join(HOME, "run", "desk.sock"), (req) => {
  mac.requests.push(req);
  if (req.cmd === "status") return { ok: true, pid: 1, display: "1920×1080 points", accessibility: true, screenRecording: true };
  if (req.cmd === "open") return /missing/i.test(req.app) ? { ok: false, error: `${req.app} is not running` }
    : /terminal/i.test(req.app) && !req.owner ? { ok: false, code: "off_limits", error: "Terminal is off limits: the owner has not opened it to agents" }
    : { ok: true, name: "Notes", bundle: "com.apple.Notes", pid: 9, launched: false, windows: [{ id: 7, title: "Notes", w: 800, h: 600 }] };
  if (req.cmd === "state" && req.shot) fs.writeFileSync(req.shot, "jpeg-bytes");
  if (req.cmd === "state") return req.window === 0
    ? { ok: true, window: 0, app: "screen", title: "whole display", frameW: 1600, frameH: 900, tree: "", nodes: [], ...(req.shot ? { shot: req.shot } : {}) }
    : { ok: true, window: 7, app: "Notes", title: "Notes", frameW: 800, frameH: 600, tree: "", nodes: mac.blank ? [] : nodes(), ...(req.shot ? { shot: req.shot } : {}) };
  if (req.cmd === "click") {
    if (req.index === 2) mac.notes++;
    return { ok: true, how: req.index !== undefined ? "accessibility press" : "pointer click, window brought to the front" };
  }
  if (req.cmd === "type") {
    if (req.index === 6) return { ok: false, code: "password", error: "It is a password field. Passwords are the owner's to type: hand this step to the owner." };
    mac.title += req.text;
    return { ok: true, how: "key events, window brought to the front" };
  }
  if (req.cmd === "set") { mac.title = req.value; return { ok: true, how: "accessibility value" }; }
  return { ok: true };
});

// ---- a pretend broker -----------------------------------------------------------------
const broker = { leases: [], released: [], busy: false };
const brokerServer = await serve(BROKER, (req) => {
  if (req.op === "lease") { if (broker.busy) return { ok: false, code: "busy", error: "the screen is being used by task t1 (book a table). Wait a minute and try again." }; broker.leases.push(req.device); return { ok: true }; }
  if (req.op === "release") { broker.released.push(req.device); return { ok: true }; }
  return { ok: false, error: "unknown op" };
});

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

r = await script(`await app("Terminal")`);
ok("a closed app is refused with DESK_OFF_LIMITS", r.code === 1 && r.out.includes("DESK_OFF_LIMITS") && r.out.includes("off limits"), r.out);

mac.requests.length = 0;
r = await script(`console.log(JSON.stringify(await handOff("Terminal", "run the sudo command")))`);
ok("a closed app can still be handed to the owner, and only as the owner's", r.code === 0 && r.out.includes('"handedOff"') && mac.requests.filter((x) => x.cmd === "open" || x.cmd === "activate").length === 2 && mac.requests.filter((x) => x.cmd === "open" || x.cmd === "activate").every((x) => x.owner === true) && !mac.requests.some((x) => x.cmd === "state"), r.out + JSON.stringify(mac.requests));
r = await script(`await handOff("Terminal", "x")\nawait app("Terminal")`);
ok("handing it off does not open it to the script", r.code === 1 && r.out.includes("off limits"), r.out);

r = await script(`const win = await app("Notes")\nawait win.waitForSelector('text=Nowhere', { timeout: 400 })`);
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

r = await script(`console.log(await finish())`);
const afterFinish = await script(`const win = await app("Notes")\nconsole.log(await win.snapshot({ changes: true }))`);
ok("finish releases the screen and forgets the snapshots", r.code === 0 && broker.released.includes("screen") && afterFinish.code === 0 && afterFinish.out.includes('@2 button "New Note"') && !afterFinish.out.includes("change since the snapshot before"), r.out + " | " + afterFinish.out);

// ---- a hand-off link ------------------------------------------------------------------
// The real relay, pretend owner's browsers (this process), the pretend Mac helper.
{
  const crypto = await import("node:crypto");
  const port = 20000 + Math.floor(Math.random() * 20000);
  const relay = spawn(process.execPath, [join(REPO, "relay", "handoff-relay.mjs")], { env: { ...process.env, PORT: String(port) }, stdio: "ignore" });
  const wait = async (cond, ms = 6000) => { for (let i = 0; i < ms / 50 && !(await cond()); i++) await new Promise((f) => setTimeout(f, 50)); return Boolean(await cond()); };
  await wait(() => fetch(`http://127.0.0.1:${port}/`).then(() => true, () => false), 5000);
  const told = join(HOME, "events");
  const relayEnv = { MIU_DESK_RELAY: `http://127.0.0.1:${port}`, MIU_DESK_RELAY_LINK: "https://relay.test", MIU_DESK_HANDOFF_EVENT: `printf '%s %s %s\\n' "$MIU_DESK_HOLDER" "$MIU_DESK_EVENT" "$MIU_DESK_TEXT" >> "${told}"`, MIU_DESK_BYE_MS: "150", MIU_DESK_GONE_MS: "1500" };
  r = await cli(["handoff", "Notes", "sign", "in"], "", relayEnv);
  const link = r.out.match(/https:\/\/relay\.test\/h\/([\w-]+)#k=([\w-]+)/);
  ok("with a relay configured, a hand-off returns a link for the owner", r.code === 0 && !!link && r.out.includes('"again": false') && mac.requests.some((x) => x.cmd === "activate" && x.window === 7), r.out);
  const [, id, k] = link || [];
  const key = Buffer.from(k || "", "base64url");
  const seal = (secret, obj) => { const iv = crypto.randomBytes(12), c = crypto.createCipheriv("aes-256-gcm", secret, iv); return Buffer.concat([iv, c.update(JSON.stringify(obj)), c.final(), c.getAuthTag()]); };
  // A browser: tries until the host has opened the session, keeps the first picture it gets and every raw message.
  const browserAt = (sid, secret) => {
    const b = { head: null, status: null, raw: [], closed: null, send: (obj) => b.ws.send(seal(secret, obj)) };
    const open = () => {
      b.ws = new WebSocket(`ws://127.0.0.1:${port}/h/${sid}/guest`);
      b.ws.binaryType = "arraybuffer";
      b.ws.onerror = () => {};
      b.ws.onclose = (e) => { if (e.code === 4404) setTimeout(open, 150); else b.closed = e.code; };
      b.ws.onmessage = (m) => {
        const raw = Buffer.from(m.data);
        b.raw.push(raw);
        const d = crypto.createDecipheriv("aes-256-gcm", secret, raw.subarray(0, 12));
        d.setAuthTag(raw.subarray(raw.length - 16));
        const plain = Buffer.concat([d.update(raw.subarray(12, raw.length - 16)), d.final()]);
        const head = JSON.parse(plain.subarray(4, 4 + plain.readUInt32BE(0)).toString());
        if (head.status) b.status = head.status;
        if (head.n && !b.head) b.head = { ...head, picture: plain.subarray(4 + plain.readUInt32BE(0)).toString() };
      };
    };
    open();
    return b;
  };
  const browser = browserAt(id, key);
  await wait(() => browser.head);
  ok("the owner's browser gets the window's picture, and the relay only ever holds it sealed", browser.head?.app === "Notes" && browser.head?.w === 800 && browser.head?.picture === "jpeg-bytes" && !browser.raw.some((x) => x.includes("jpeg-bytes") || x.includes("Notes")), JSON.stringify(browser.head));
  const events = () => { try { return fs.readFileSync(told, "utf8"); } catch { return ""; } };
  ok("opening the link is told to the task", await wait(() => events().includes("t-test opened")), events());
  const second = browserAt(id, key);
  ok("a second browser (another device) sees it too, and the task is told", await wait(() => second.head) && second.head.picture === "jpeg-bytes" && await wait(() => events().includes("viewers")), events());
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
  browser.send({ t: "control", who: "agent" });
  ok("handing control back to the agent emits return, syncs both browsers to agent, and keeps the link open", await wait(() => events().includes("t-test return") && browser.status?.control === "agent" && second.status?.control === "agent") && browser.closed === null && second.closed === null && !events().includes("看一下屏幕") && !events().includes("继续处理"), `${events()} | ${JSON.stringify(browser.status)}`);
  mac.requests.length = 0;
  second.send({ t: "click", x: 10, y: 10 });
  await new Promise((f) => setTimeout(f, 150));
  ok("remote clicks from a browser are ignored while the agent holds control", !mac.requests.some((q) => q.cmd === "click" && q.owner === true), JSON.stringify(mac.requests));
  r = await script(`const win = await app("Notes")\nawait win.click("@2")`);
  ok("once control is returned to the agent, agent actions work again", r.code === 0, r.out);
  second.send({ t: "control", who: "owner" });
  ok("taking control back emits takeover and syncs both browsers to owner", await wait(() => events().includes("t-test takeover") && browser.status?.control === "owner" && second.status?.control === "owner") && events().includes("DESK_OWNER_BUSY") && !events().includes("先停手"), `${events()} | ${JSON.stringify(second.status)}`);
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

  // Distinguish explicit page close (bye -> quick closed) vs unannounced disconnect (backgrounded mobile -> long grace), and no spurious closed when already returned.
  {
    const ev2 = join(HOME, "events2");
    const env2 = { ...relayEnv, MIU_DESK_HANDOFF_EVENT: `printf '%s\\n' "$MIU_DESK_EVENT" >> "${ev2}"`, MIU_DESK_BYE_MS: "120", MIU_DESK_GONE_MS: "1200" };
    const evText = () => { try { return fs.readFileSync(ev2, "utf8"); } catch { return ""; } };
    r = await cli(["handoff", "--screen", "close", "test"], "", env2);
    const [, id2, k2] = r.out.match(/https:\/\/relay\.test\/h\/([\w-]+)#k=([\w-]+)/) || [];
    const key2 = Buffer.from(k2 || "", "base64url");
    // 1. Unannounced disconnect (e.g. switching to Authenticator) does NOT fire closed at BYE_MS.
    let g = browserAt(id2, key2);
    await wait(() => g.status && evText().includes("opened"));
    g.ws.close();
    await new Promise((f) => setTimeout(f, 350));
    ok("unannounced disconnect (backgrounding for 2FA) does not fire closed right away", !evText().includes("closed"), evText());
    // Reconnect before GONE_MS cancels the timer, then explicitly send bye and close -> fires closed quickly!
    g = browserAt(id2, key2);
    await wait(() => g.status);
    g.send({ t: "bye" });
    await wait(() => g.ws.bufferedAmount === 0, 1000);
    g.ws.close();
    ok("explicit pagehide (bye) fires closed promptly as fallback", await wait(() => evText().includes("closed"), 1500), evText());
    // Re-hand-off, click return, then close with bye -> must NOT emit another closed.
    await cli(["handoff", "--screen", "close", "test", "2"], "", env2);
    const beforeClosed = evText().split("closed").length - 1;
    g = browserAt(id2, key2);
    await wait(() => g.status);
    g.send({ t: "control", who: "agent" });
    await wait(() => evText().includes("return") && g.status?.control === "agent");
    g.send({ t: "bye" });
    await wait(() => g.ws.bufferedAmount === 0, 1000);
    g.ws.close();
    await new Promise((f) => setTimeout(f, 300));
    ok("closing the page after already handing control back does not emit a spurious closed", (evText().split("closed").length - 1) === beforeClosed && !evText().includes("idle"), evText());
    await cli(["takeback"], "", env2);
  }

  // Post-operation idle auto-return (2 min in prod; 350 ms here): never fires before operating, fires after operating + inactivity, flips control to agent and keeps the page open.
  {
    const ev3 = join(HOME, "events3");
    const env3 = { ...relayEnv, MIU_DESK_HANDOFF_EVENT: `printf '%s\\n' "$MIU_DESK_EVENT" >> "${ev3}"`, MIU_DESK_IDLE_MS: "350" };
    const evText3 = () => { try { return fs.readFileSync(ev3, "utf8"); } catch { return ""; } };
    r = await cli(["handoff", "--screen", "idle", "test"], "", env3);
    const [, id3, k3] = r.out.match(/https:\/\/relay\.test\/h\/([\w-]+)#k=([\w-]+)/) || [];
    const key3 = Buffer.from(k3 || "", "base64url");
    const seal3 = (obj) => { const iv = crypto.randomBytes(12), c = crypto.createCipheriv("aes-256-gcm", key3, iv); return Buffer.concat([iv, c.update(JSON.stringify(obj)), c.final(), c.getAuthTag()]); };
    const b3 = { status: null, closed: null, ws: null };
    await new Promise((res) => {
      let settled = false;
      const go = () => {
        const w = new WebSocket(`ws://127.0.0.1:${port}/h/${id3}/guest`);
        w.binaryType = "arraybuffer";
        w.onmessage = (m) => {
          const raw = Buffer.from(m.data);
          const d = crypto.createDecipheriv("aes-256-gcm", key3, raw.subarray(0, 12));
          d.setAuthTag(raw.subarray(raw.length - 16));
          const plain = Buffer.concat([d.update(raw.subarray(12, raw.length - 16)), d.final()]);
          const head = JSON.parse(plain.subarray(4, 4 + plain.readUInt32BE(0)).toString());
          if (head.status) b3.status = head.status;
          if (!settled) { settled = true; b3.ws = w; res(); }
        };
        w.onerror = () => {};
        w.onclose = (e) => { if (!settled && e.code === 4404) setTimeout(go, 150); else b3.closed = e.code; };
      };
      go();
    });
    await new Promise((f) => setTimeout(f, 500));
    ok("waiting without operating never triggers idle auto-return", !evText3().includes("idle") && b3.status?.control === "owner", `${evText3()} | ${JSON.stringify(b3.status)}`);
    b3.ws.send(seal3({ t: "click", x: 20, y: 20 }));
    ok("operating then staying idle automatically returns control to the agent and keeps the page open", await wait(() => evText3().includes("idle") && b3.status?.control === "agent", 2000) && b3.closed === null, `${evText3()} | ${JSON.stringify(b3.status)}`);
    b3.ws.close();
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
  sBrowser.ws?.close();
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
  relay.kill();
}

const skill = (await cli(["skill"])).out;
ok("skill prints the guide", skill.includes("# miu-desk") && skill.includes("win.mouse"));

desk.close(); brokerServer.close();
fs.rmSync(HOME, { recursive: true, force: true });
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
