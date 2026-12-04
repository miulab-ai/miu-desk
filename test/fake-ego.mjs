#!/usr/bin/env node
// A pretend `ego-browser` for the tests: `fake-ego.mjs nodejs` reads a script on stdin and runs
// it against one pretend task space with one pretend page. State lives in $FAKE_EGO_STATE so it
// survives from one run to the next, as the real browser's does.
import fs from "node:fs";

const FILE = process.env.FAKE_EGO_STATE;
const state = (() => { try { return JSON.parse(fs.readFileSync(FILE, "utf8")); } catch { return { spaces: [], calls: [], url: "about:blank", user: "", results: 0 }; } })();
const save = () => fs.writeFileSync(FILE, JSON.stringify(state));
const call = (name, ...args) => { state.calls.push([name, ...args]); save(); };

const snapshot = () => [
  `[p1 "Shop" | space "x"(1): 1 managed, 0 untracked]`,
  "root",
  `  textbox "User" [ref=1]`,
  ...(state.user ? [`    text "${state.user}"`] : []),
  `  textbox "Secret" [ref=2]`,
  `  anchor [ref=3, loc=href:/cart, url=https://shop.test/cart]`,
  `    text "Open cart"`,
  `  button "Search" [ref=4]`,
  `  button "Search" [ref=5]`,
  ...Array.from({ length: 30 }, (_, i) => `  text "row ${i}"`),
  ...Array.from({ length: state.results }, (_, i) => `  anchor "Result ${i + 1}" [ref=${10 + i}, url=https://shop.test/r${i + 1}]`),
].join("\n");

const page = {
  label: "p1",
  info: async () => ({ url: state.url, title: "Shop", w: 1200, h: 800 }),
  snapshot: async () => snapshot(),
  screenshot: async ({ path }) => { fs.writeFileSync(path, "png"); return path; },
  goto: async (url) => { state.url = url; call("goto", url); },
  click: async (sel, opts) => { call("click", sel, opts); if (sel === "@4") state.results++; save(); return sel === "@3" ? { popups: [{ label: "p2" }] } : {}; },
  focus: async (sel) => { state.focus = sel; call("focus", sel); },
  fill: async (sel, value) => { state.user = value; call("fill", sel, value); },
  hover: async (sel) => call("hover", sel),
  evaluate: async (code) => { if (/activeElement/.test(code)) return state.focus === "@2"; call("evaluate", code); return "evaluated"; },
  waitForEvent: (name) => (state.armed = name, Promise.resolve({ suggestedFilename: () => "report.pdf", saveAs: async (file) => { fs.writeFileSync(file, "pdf-bytes"); call("saveAs", file); } })),
  waitForSelector: async (sel, opts) => { call("wait", sel, opts); if (/Nowhere/.test(sel)) throw new Error(`page.waitForSelector timed out after ${opts.timeout}ms: ${sel}`); },
  keyboard: { type: async (text) => { state.user += text; call("type", text); }, press: async (chord) => call("press", chord) },
  mouse: { click: async (x, y) => { call("mouse.click", x, y); return {}; }, move: async (x, y) => call("mouse.move", x, y), wheel: async (dx, dy) => call("wheel", dx, dy), down: async () => {}, up: async () => {} },
};

const space = (s) => {
  if (s.ownership === "agentDelegatedToUser") { console.log("Control of this task space is with the user, either through task.handOff() or a takeover in the browser."); process.exit(1); }
  return {
    spaceId: s.id,
    page: () => page,
    pages: async () => [page],
    tabs: async () => [{ label: "p1", page, title: "Shop", url: state.url, active: true }],
    handOff: async () => { s.ownership = "agentDelegatedToUser"; call("handOff"); },
    finish: async (opts) => { state.spaces = state.spaces.filter((x) => x.id !== s.id); call("finish", opts); },
  };
};
const globals = {
  listTaskSpaces: async () => state.spaces,
  taskSpace: async (idOrName) => {
    let s = state.spaces.find((x) => x.id === idOrName);
    if (!s) { s = { id: state.spaces.length + 1, name: String(idOrName), ownership: "agent", createdBy: "agent" }; state.spaces.push(s); call("taskSpace", idOrName); }
    return space(s);
  },
  takeOverTaskSpace: async (id) => { const s = state.spaces.find((x) => x.id === id); s.ownership = "agent"; call("takeOver", id); return space(s); },
  claimTaskSpace: async (id) => space(state.spaces.find((x) => x.id === id)),
};

let code = "";
for await (const chunk of process.stdin) code += chunk;
const AsyncFunction = (async () => {}).constructor;
await new AsyncFunction(...Object.keys(globals), code)(...Object.values(globals));
save();
