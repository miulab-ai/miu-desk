// `miu-desk`: the command an agent runs from its shell.
import fs from "node:fs";
import { HOME, apps, finish, handOff, handOffLast, runScript, status } from "./desk.mjs";

const USAGE = `miu-desk <command>

  skill                    the guide for agents: read it once before the first script
  nodejs [file] [-e code] [--timeout s]
                           run a script (a file, -e, or stdin):
                             miu-desk nodejs <<'EOF'
                             const win = await app("Notes");
                             console.log(await win.snapshot());
                             EOF
  handoff <app> [reason]   give an app's front window to the owner; prints the link for their browser
  handoff --last [reason]  the same for the window this holder last worked in
  takeback                 end that hand-off; prints whether the owner pressed "done"
  status                   whether the helper runs and has its grants
  apps                     running apps and their windows
  done                     let other tasks use the screen

home: ${HOME}  (MIU_DESK_HOME)`;

const argv = process.argv.slice(2);
const flag = (...names) => { for (const n of names) { const i = argv.indexOf(n); if (i >= 0) { const v = argv[i + 1]; argv.splice(i, 2); return v; } } return undefined; };
const timeout = flag("--timeout");
const inline = flag("-e", "--eval");
const [cmd, ...rest] = argv;

const run = async (fn) => { try { const v = await fn(); if (v !== undefined) console.log(typeof v === "string" ? v : JSON.stringify(v, null, 2)); } catch (e) { console.error(e.code ? `${e.code}: ${e.message}` : e.message); process.exitCode = 1; } };

if (cmd === "skill") console.log(fs.readFileSync(new URL("./skill.md", import.meta.url), "utf8"));
else if (cmd === "nodejs") {
  const code = inline ?? (rest[0] ? fs.readFileSync(rest[0], "utf8") : process.stdin.isTTY ? "" : fs.readFileSync(0, "utf8"));
  if (!code.trim()) { console.error("miu-desk nodejs: give a script on stdin, as a file, or with -e"); process.exit(2); }
  process.exitCode = await runScript(code, { timeoutMs: (Number(timeout) || 120) * 1000 });
} else if (cmd === "handoff") {
  if (!rest[0]) { console.error("usage: miu-desk handoff <app> [reason] | handoff --last [reason]"); process.exit(2); }
  if (rest[0] === "--last") await run(async () => handOffLast(rest.slice(1).join(" ")));
  else await run(async () => handOff(rest[0], rest.slice(1).join(" ")));
} else if (cmd === "takeback") await run(async () => { const { stopHandoff } = await import("./handoff.mjs"); const h = await stopHandoff(); return { ownerPressedDone: h?.done === true, hadLink: !!h }; });
else if (cmd === "status") await run(status);
else if (cmd === "apps") await run(apps);
else if (cmd === "done") await run(finish);
else { console.log(USAGE); if (cmd && cmd !== "help" && cmd !== "--help") process.exitCode = 2; }
