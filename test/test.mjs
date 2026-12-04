// Tests of the script layer against a pretend Mac helper and a pretend broker: no real app
// is touched and no grant is needed. The Swift helper itself is only exercised on a real Mac.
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
const env = { ...process.env, MIU_USE_HOME: HOME, MIU_USE_BROKER: BROKER, MIU_USE_HOLDER: "t-test" };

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
const cli = (args, input = "") => new Promise((resolve) => {
  const child = spawn(process.execPath, [join(REPO, "src", "cli.mjs"), ...args], { env });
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

r = await script(`await use.tab("https://example.com")`);
ok("browser tabs are declined with a pointer elsewhere", r.code === 1 && r.out.includes("browser tool"), r.out);

r = await script(`await use.finish()`);
ok("finish releases the devices and forgets the diffs", r.code === 0 && broker.released.includes("screen") && broker.released.includes("phone") && !fs.existsSync(join(HOME, "run", "use-t-test.json")), r.out);

const skill = (await cli(["skill"])).out;
ok("skill prints the guide", skill.includes("# miu-use") && skill.includes("What is refused"));

desk.close(); brokerServer.close();
fs.rmSync(HOME, { recursive: true, force: true });
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
