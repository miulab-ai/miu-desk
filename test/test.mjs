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
  if (req.cmd === "open") return /terminal/i.test(req.app) && !req.owner ? { ok: false, error: "Terminal is off limits: the owner has not opened it to agents" }
    : { ok: true, name: "Notes", bundle: "com.apple.Notes", pid: 9, launched: false, windows: [{ id: 7, title: "Notes", w: 800, h: 600 }] };
  if (req.cmd === "state" && req.shot) fs.writeFileSync(req.shot, "jpeg-bytes");
  if (req.cmd === "state") return { ok: true, window: 7, app: "Notes", title: "Notes", frameW: 800, frameH: 600, tree: "", nodes: mac.blank ? [] : nodes(), ...(req.shot ? { shot: req.shot } : {}) };
  if (req.cmd === "click") {
    if (req.index === 2) mac.notes++;
    return { ok: true, how: req.index !== undefined ? "accessibility press" : "pointer click, window brought to the front" };
  }
  if (req.cmd === "type") {
    if (req.index === 6) return { ok: false, error: "It is a password field. Passwords are the owner's to type: hand this step to the owner." };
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
ok("a window without elements says so and comes with a picture", r.code === 0 && r.out.includes("exposes no elements") && /\[screenshot: .*window-.*\.jpg \(800×600; win\.mouse takes its pixels\)\]/.test(r.out), r.out);
ok("screenshot saves where asked and returns the path", r.out.includes(join(HOME, "pic.jpg")) && fs.existsSync(join(HOME, "pic.jpg")), r.out);
mac.blank = false;

r = await script(`const win = await app("Notes")\nawait win.type("@6", "hunter2")\nconsole.log("not reached")`);
ok("typing into a password field is refused and stops the script", r.code === 1 && r.out.includes("password field") && !r.out.includes("not reached"), r.out);

r = await script(`await app("Terminal")`);
ok("a closed app is refused", r.code === 1 && r.out.includes("off limits"), r.out);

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
ok("finish releases the screen and forgets the snapshots", r.code === 0 && broker.released.includes("screen") && !fs.existsSync(join(HOME, "run", "desk-t-test.json")), r.out);

// ---- a hand-off link ------------------------------------------------------------------
// The real relay, a pretend owner's browser (this process), the pretend Mac helper.
{
  const crypto = await import("node:crypto");
  const port = 20000 + Math.floor(Math.random() * 20000);
  const relay = spawn(process.execPath, [join(REPO, "relay", "handoff-relay.mjs")], { env: { ...process.env, PORT: String(port) }, stdio: "ignore" });
  await new Promise((f) => setTimeout(f, 600));
  const relayEnv = { MIU_DESK_RELAY: `http://127.0.0.1:${port}`, MIU_DESK_RELAY_LINK: "https://relay.test", MIU_DESK_HANDOFF_DONE: `printf %s "$MIU_DESK_HOLDER" > "${join(HOME, "done-said")}"` };
  r = await cli(["handoff", "Notes", "sign", "in"], "", relayEnv);
  const link = r.out.match(/https:\/\/relay\.test\/h\/([\w-]+)#k=([\w-]+)/);
  ok("with a relay configured, a hand-off returns a link for the owner", r.code === 0 && !!link && r.out.includes('"minutes": 15') && mac.requests.some((x) => x.cmd === "activate" && x.window === 7), r.out);
  const [, id, k] = link || [];
  const key = Buffer.from(k || "", "base64url"), guest = "g".repeat(20);
  const sealed = (obj) => { const iv = crypto.randomBytes(12), c = crypto.createCipheriv("aes-256-gcm", key, iv); return Buffer.concat([iv, c.update(JSON.stringify(obj)), c.final(), c.getAuthTag()]); };
  const base = `ws://127.0.0.1:${port}/h/${id}`;
  let head = null, raw = Buffer.alloc(0);
  // The host opens the session a moment after handOff returns; like the page, try until it is there.
  let browser;
  const open = () => {
    browser = new WebSocket(`${base}/guest?c=${guest}`);
    browser.binaryType = "arraybuffer";
    browser.onerror = () => {};
    browser.onclose = (e) => { if (e.code === 4404) setTimeout(open, 200); };
    browser.onmessage = (m) => {
      if (head) return;
      raw = Buffer.from(m.data);
      const d = crypto.createDecipheriv("aes-256-gcm", key, raw.subarray(0, 12));
      d.setAuthTag(raw.subarray(raw.length - 16));
      const plain = Buffer.concat([d.update(raw.subarray(12, raw.length - 16)), d.final()]);
      head = { ...JSON.parse(plain.subarray(4, 4 + plain.readUInt32BE(0)).toString()), picture: plain.subarray(4 + plain.readUInt32BE(0)).toString() };
    };
  };
  open();
  for (let i = 0; i < 30 && !head; i++) await new Promise((f) => setTimeout(f, 200));
  ok("the owner's browser gets the window's picture, and the relay only ever holds it sealed", head?.app === "Notes" && head?.w === 800 && head?.picture === "jpeg-bytes" && !raw.includes("jpeg-bytes") && !raw.includes("Notes"), JSON.stringify(head));
  const otherCode = await new Promise((f) => { const o = new WebSocket(`${base}/guest?c=${"h".repeat(20)}`); o.onclose = (e) => f(e.code); o.onerror = () => {}; setTimeout(() => f(0), 3000); });
  ok("a second browser is turned away", otherCode === 4403, String(otherCode));
  const before = Date.now();
  for (const e of [{ t: "click", x: 40, y: 50 }, { t: "type", text: "s3cret" }]) browser.send(sealed(e));
  for (let i = 0; i < 40 && !mac.requests.some((q) => q.cmd === "type" && q.owner === true); i++) await new Promise((f) => setTimeout(f, 50));
  ok("the owner's click and typing reach the window as the owner's, promptly", mac.requests.some((q) => q.cmd === "click" && q.x === 40 && q.y === 50 && q.owner === true && q.window === 7) && mac.requests.some((q) => q.cmd === "type" && q.text === "s3cret" && q.owner === true) && Date.now() - before < 1500, `${Date.now() - before}ms`);
  browser.send(sealed({ t: "done" }));
  const ended = await new Promise((f) => { browser.onclose = (e) => f(e.code); setTimeout(() => f(0), 3000); });
  ok("pressing done ends the link", ended === 4410, String(ended));
  await new Promise((r) => setTimeout(r, 300));
  const told = (() => { try { return fs.readFileSync(join(HOME, "done-said"), "utf8"); } catch { return null; } })();
  ok("pressing done runs the configured command, with the holder's name", !!told && told.length > 0, String(told));
  r = await cli(["nodejs"], `const win = await app("Notes")\nconsole.log(await win.takeBack())`, relayEnv);
  ok("takeBack says the owner pressed done and leaves no hand-off files behind", r.code === 0 && r.out.includes('"ownerPressedDone": true') && !fs.readdirSync(join(HOME, "run")).some((f) => f.startsWith("handoff-")), r.out + fs.readdirSync(join(HOME, "run")).join());
  relay.kill();
}

const skill = (await cli(["skill"])).out;
ok("skill prints the guide", skill.includes("# miu-desk") && skill.includes("win.mouse"));

desk.close(); brokerServer.close();
fs.rmSync(HOME, { recursive: true, force: true });
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
