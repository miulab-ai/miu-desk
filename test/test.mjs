// Tests of the script layer against a pretend Mac helper, a pretend broker and a pretend
// browser: no real app is touched and no grant is needed. The Swift helper itself is only exercised on a real Mac.
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..");
const HOME = mkdtempSync(join(tmpdir(), "miu-use-test-"));
fs.mkdirSync(join(HOME, "run"), { recursive: true });
const BROKER = join(HOME, "run", "broker.sock");
const EGO_STATE = join(HOME, "fake-ego.json");
const env = { ...process.env, MIU_USE_HOME: HOME, MIU_USE_BROKER: BROKER, MIU_USE_HOLDER: "t-test", MIU_USE_EGO: join(REPO, "test", "fake-ego.mjs"), FAKE_EGO_STATE: EGO_STATE };
const ego = () => JSON.parse(fs.readFileSync(EGO_STATE, "utf8"));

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
  { id: 2, depth: 1, role: "Button", title: "New Note", press: true },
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
  if (req.cmd === "open") return /terminal/i.test(req.app) ? { ok: false, error: "Terminal is off limits: the owner has not opened it to agents" }
    : { ok: true, name: "Notes", bundle: "com.apple.Notes", pid: 9, launched: false, windows: [{ id: 7, title: "Notes", w: 800, h: 600 }] };
  if (req.cmd === "state" && req.shot) fs.writeFileSync(req.shot, "jpeg-bytes");
  if (req.cmd === "state") return { ok: true, window: 7, app: "Notes", title: "Notes", frameW: 800, frameH: 600, tree: "", nodes: nodes() };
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

// ---- a pretend broker with a pretend phone behind it ----------------------------------
const broker = { leases: [], released: [], phone: [], busy: false };
const brokerServer = await serve(BROKER, (req) => {
  if (req.op === "lease") { if (broker.busy) return { ok: false, code: "busy", error: "the screen is being used by task t1 (book a table). Wait a minute and try again." }; broker.leases.push(req.device); return { ok: true }; }
  if (req.op === "release") { broker.released.push(req.device); return { ok: true }; }
  if (req.op === "phone") {
    broker.phone.push({ tool: req.tool, args: req.args });
    return { ok: true, data: { snapshot: 'com.example.chat\n[e1] input "Message" @540,1500\n[e2] button "Send" @900,1500', done: req.tool === "phone_tap" ? "tapped" : undefined }, images: [] };
  }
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

// ---- the Mac --------------------------------------------------------------------------
let r = await script(`const app = await use.app("Notes")`);
ok("binding an app prints its whole window with refs", r.code === 0 && r.out.includes("mac · Notes · window 7") && r.out.includes('@2 button "New Note"') && r.out.includes("@3 textfield (Title)"), r.out);

r = await script(`const app = await use.app("Notes")\nawait app.click('text=New Note')`);
ok("the second look at a window is a diff", /\(no change since your last snapshot\)/.test(r.out.split("> click")[0]), r.out);
ok("an action prints a receipt saying how it was done", r.out.includes('> click @2 button "New Note" — accessibility press'), r.out);
ok("the state after the last action is printed unasked, as a diff", r.code === 0 && /1 change since your last snapshot[^\n]*\n\+ @200 statictext ="Untitled 1"/.test(r.out) && !r.out.split("> click")[1].includes("line 3"), r.out);
ok("acting takes the device's lease from the broker", broker.leases.includes("screen"));

r = await script(`const app = await use.app("Notes")\nawait app.click('text=Delete')`);
ok("an ambiguous target is refused and the candidates are listed", r.code === 1 && r.out.includes("matches 2 elements") && r.out.includes("@4 button") && r.out.includes("@5 button") && !mac.requests.some((q) => q.cmd === "click" && (q.index === 4 || q.index === 5)), r.out);

r = await script(`const app = await use.app("Notes")\nawait app.click('role=button[name="Delete"] >> nth=1')\nawait app.setValue('role=input[name="Title"]', "买牛奶")\nawait app.click([10, 20])`);
ok("role selectors, nth, setValue and points reach the helper", r.code === 0 && mac.requests.some((q) => q.cmd === "click" && q.index === 5) && mac.requests.some((q) => q.cmd === "set" && q.index === 3 && q.value === "买牛奶") && mac.requests.some((q) => q.cmd === "click" && q.x === 10 && q.y === 20), r.out);
ok("diffs are kept per window", Object.keys(JSON.parse(fs.readFileSync(join(HOME, "run", "use-t-test.json"), "utf8")).seen).join() === "mac:7");
ok("a changed value shows as ~ in the diff", r.out.includes('~ @3 textfield (Title) ="买牛奶"'), r.out);

r = await script(`const app = await use.app("Notes")\nawait app.type("hunter2", { into: "@6" })\nconsole.log("not reached")`);
ok("typing into a password field is refused and stops the script", r.code === 1 && r.out.includes("password field") && !r.out.includes("not reached"), r.out);

r = await script(`await use.app("Terminal")`);
ok("a closed app is refused", r.code === 1 && r.out.includes("off limits"), r.out);

r = await script(`const app = await use.app("Notes")\nawait app.wait('text=Nowhere', { timeout: 400 })`);
ok("wait reports what did not appear", r.code === 1 && r.out.includes("did not appear"), r.out);

broker.busy = true;
r = await script(`const app = await use.app("Notes")\nawait app.click("@2")`);
ok("a busy device is reported in the broker's words and nothing is clicked", r.code === 1 && r.out.includes("being used by task t1") && mac.notes === 1, r.out);
broker.busy = false;

// ---- the phone ------------------------------------------------------------------------
r = await script(`const p = await use.phone("com.example.chat")\nawait p.type("你好", { into: "@e1" })\nawait p.click('text=Send')\nawait p.scroll("down")`);
ok("the phone speaks the same verbs, through the broker", r.code === 0 && broker.phone.map((c) => c.tool).join() === "phone_launch,phone_type,phone_tap,phone_swipe", JSON.stringify(broker.phone));
ok("phone refs are shown as @e5 and sent back as e5; scroll down swipes up", r.out.includes('@e2 button "Send"') && broker.phone[1].args.ref === "e1" && broker.phone[2].args.ref === "text=Send" && broker.phone[3].args.direction === "up", r.out);

// ---- browser tabs ---------------------------------------------------------------------
r = await script(`const tab = await use.tab("https://shop.test/")`);
ok("binding a tab opens the task's space, loads the URL and prints the page with refs", r.code === 0 && ego().calls.some((c) => c[0] === "taskSpace" && c[1] === "miu-use t-test") && r.out.includes("> goto https://shop.test/") && r.out.includes('tab · p1 · "Shop" · https://shop.test/ · 1200×800') && r.out.includes('@1 textbox "User"') && r.out.includes("@3 anchor (https://shop.test/cart)"), r.out);

r = await script(`const tab = await use.tab()\nawait tab.click('role=button[name=Search] >> nth=0')`);
ok("a tab's second look is a diff, and so is the state after an action", /\(no change since your last snapshot\)/.test(r.out.split("> click")[0]) && r.out.includes('> click @4 button "Search"') && /1 change since your last snapshot[^\n]*\n\+ @10 anchor "Result 1"/.test(r.out), r.out);

r = await script(`const tab = await use.tab()\nawait tab.click('role=button[name=Search]')`);
ok("an ambiguous role selector on a page is refused with the candidates", r.code === 1 && r.out.includes("matches 2 elements") && r.out.includes("@4 button") && r.out.includes("@5 button"), r.out);

r = await script(`const tab = await use.tab()\nawait tab.click('role=link[name="Open cart"]')\nawait tab.type("alice", { into: "@1" })\nawait tab.key("cmd+a")\nawait tab.scroll("down")\nawait tab.click('text=row 3')`);
ok("an element is found by the text inside it; keys and scroll are translated; other selectors pass through", r.code === 0 && ego().calls.some((c) => c[0] === "click" && c[1] === "@3") && r.out.includes('a new tab opened: p2') && ego().calls.some((c) => c[0] === "press" && c[1] === "Meta+a") && ego().calls.some((c) => c[0] === "wheel" && c[2] === 600) && ego().calls.some((c) => c[0] === "click" && c[1] === "text=row 3"), r.out);

r = await script(`const tab = await use.tab()\nawait tab.type("hunter2", { into: "@2" })\nconsole.log("not reached")`);
ok("typing into a password field on a page is refused", r.code === 1 && r.out.includes("password field") && !r.out.includes("not reached") && !ego().calls.some((c) => c[0] === "type" && c[1] === "hunter2"), r.out);

r = await script(`const tab = await use.tab()\nawait tab.setValue("@2", "x")`);
ok("setting a password field's value is refused too", r.code === 1 && r.out.includes("password field") && !ego().calls.some((c) => c[0] === "fill"), r.out);

r = await script(`const tab = await use.tab()\nawait tab.wait('text=Nowhere', { timeout: 300 })`);
ok("a tab's wait reports what did not appear", r.code === 1 && r.out.includes("did not appear"), r.out);

r = await script(`const tab = await use.tab()\nconst f = await tab.download("@5")\nconsole.log("FILE", f)`);
ok("download clicks, saves the file where screenshots go and says where", r.code === 0 && /> download @5 button "Search" — saved .*report\.pdf \(9 bytes\)/.test(r.out) && fs.existsSync(join(HOME, "run", "shots", "report.pdf")) && ego().calls.some((c) => c[0] === "click" && c[1] === "@5"), r.out);

r = await script(`const tab = await use.tab()\nawait tab.handOff("log in")`);
const handed = r.out;
r = await script(`const tab = await use.tab()\nawait tab.click("@4")`);
ok("after a hand-off the tab is bound without being read, and acting on it is refused", handed.includes("handed off") && r.code === 1 && r.out.includes("with the owner") && r.out.includes("takeBack()"), handed + r.out);
r = await script(`const tab = await use.tab()\nawait tab.takeBack()`);
ok("takeBack resumes the tabs and prints the page", r.code === 0 && ego().calls.some((c) => c[0] === "takeOver") && r.out.includes('@1 textbox "User"'), r.out);

r = await script(`await use.finish()`);
ok("finish releases the devices, closes the task's tabs and forgets the diffs", r.code === 0 && broker.released.includes("screen") && broker.released.includes("phone") && ego().calls.some((c) => c[0] === "finish") && ego().spaces.length === 0 && !fs.existsSync(join(HOME, "run", "use-t-test.json")), r.out);

r = await cli(["nodejs"], `await use.tab("https://shop.test/")`, { MIU_USE_EGO: join(HOME, "no-such-ego") });
ok("without ego lite, a tab says what is missing", r.code === 1 && r.out.includes("ego lite") && r.out.includes("MIU_USE_EGO"), r.out);

// ---- a hand-off link ------------------------------------------------------------------
// The real relay, a pretend owner's browser (this process), the pretend Mac helper.
{
  const crypto = await import("node:crypto");
  const port = 20000 + Math.floor(Math.random() * 20000);
  const relay = spawn(process.execPath, [join(REPO, "relay", "handoff-relay.mjs")], { env: { ...process.env, PORT: String(port) }, stdio: "ignore" });
  await new Promise((f) => setTimeout(f, 600));
  const relayEnv = { MIU_USE_RELAY: `http://127.0.0.1:${port}`, MIU_USE_RELAY_LINK: "https://relay.test", MIU_USE_HANDOFF_DONE: `printf %s "$MIU_USE_HOLDER" > "${join(HOME, "done-said")}"` };
  r = await cli(["nodejs"], `const app = await use.app("Notes")\nawait app.handOff("sign in")`, relayEnv);
  const link = r.out.match(/https:\/\/relay\.test\/h\/([\w-]+)#k=([\w-]+)/);
  ok("with a relay configured, handOff prints a link for the owner", r.code === 0 && !!link && r.out.includes("15 minutes"), r.out);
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
  r = await cli(["nodejs"], `const app = await use.app("Notes")\nawait app.takeBack()`, relayEnv);
  ok("takeBack says the owner pressed done and leaves no hand-off files behind", r.code === 0 && r.out.includes('pressed "done"') && !fs.readdirSync(join(HOME, "run")).some((f) => f.startsWith("handoff-")), r.out + fs.readdirSync(join(HOME, "run")).join());
  relay.kill();
}

const skill = (await cli(["skill"])).out;
ok("skill prints the guide", skill.includes("# miu-use") && skill.includes("What is refused"));

desk.close(); brokerServer.close();
fs.rmSync(HOME, { recursive: true, force: true });
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
