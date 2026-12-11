// `miu-desk`: the command an agent runs from its shell.
import fs from "node:fs";
import { named } from "./base.mjs";
import { HOME, apps, finish, handOff, handOffLast, handOffScreen, record, recordings, runScript, status, stopRecording } from "./desk.mjs";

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
  handoff --screen [--front <app>|--front-last] [reason]
                           the whole main display: every app, pop-up and system dialog (--front brings an app to the front first)
  handoff --stream <host:port> [name] [reason]   a screen that streams itself (Miu Bridge's cast socket, through adb forward)
  takeback [message]       end that hand-off (open pages show the message); prints whether the owner ever operated it
  record start <app|--screen> [file.mp4] [--fps n] [--minutes m] [--no-audio]
                           record a window (that app's windows and sound) or the whole main display (all sound) to an .mp4;
                           without a file it goes to the work folder; stops by itself after m minutes (30)
  record stop [id]         stop it (or all) and print the file, its length and size
  record list              the recordings running now
  status                   whether the helper runs and has its grants
  apps                     running apps and their windows
  done                     let other tasks use the screen

home: ${HOME}  (MIU_DESK_HOME)`;

const argv = process.argv.slice(2);
const flag = (...names) => { for (const n of names) { const i = argv.indexOf(n); if (i >= 0) { const v = argv[i + 1]; argv.splice(i, 2); return v; } } return undefined; };
const timeout = flag("--timeout");
const fps = flag("--fps"), minutes = flag("--minutes");
const noAudio = argv.includes("--no-audio") ? (argv.splice(argv.indexOf("--no-audio"), 1), true) : false;
const front = flag("--front");
const frontLast = argv.includes("--front-last") ? (argv.splice(argv.indexOf("--front-last"), 1), true) : false;
const inline = flag("-e", "--eval");
const [cmd, ...rest] = argv;

const run = async (fn) => { try { const v = await fn(); if (v !== undefined) console.log(typeof v === "string" ? v : JSON.stringify(v, null, 2)); } catch (e) { console.error(e.code ? `${e.code}: ${e.message}` : e.message); process.exitCode = 1; } };

if (cmd === "skill") console.log(named(fs.readFileSync(new URL("./skill.md", import.meta.url), "utf8")));
else if (cmd === "nodejs") {
  const code = inline ?? (rest[0] ? fs.readFileSync(rest[0], "utf8") : process.stdin.isTTY ? "" : fs.readFileSync(0, "utf8"));
  if (!code.trim()) { console.error("miu-desk nodejs: give a script on stdin, as a file, or with -e"); process.exit(2); }
  process.exitCode = await runScript(code, { timeoutMs: (Number(timeout) || 120) * 1000 });
} else if (cmd === "handoff") {
  if (!rest[0]) { console.error("usage: miu-desk handoff <app> [reason] | handoff --last [reason] | handoff --screen [reason]"); process.exit(2); }
  if (rest[0] === "--last") await run(async () => handOffLast(rest.slice(1).join(" ")));
  else if (rest[0] === "--screen") await run(async () => handOffScreen(rest.slice(1).join(" "), { front: front || frontLast || undefined }));
  else if (rest[0] === "--stream") await run(async () => {
    if (!/^[\w.-]+:\d+$/.test(rest[1] || "")) throw new Error("usage: miu-desk handoff --stream <host:port> [name] [reason]");
    const { startHandoff } = await import("./handoff.mjs");
    const link = await startHandoff({ stream: rest[1], app: rest[2] || "手机", reason: rest.slice(3).join(" ") });
    return { handedOff: rest[2] || "手机", url: link?.url ?? null, again: link?.again === true };
  });
  else await run(async () => handOff(rest[0], rest.slice(1).join(" ")));
} else if (cmd === "takeback") await run(async () => { const { stopHandoff } = await import("./handoff.mjs"); const h = await stopHandoff(rest.join(" ") || undefined); return { ownerOperated: h?.operated === true, hadLink: !!h }; });
else if (cmd === "record") {
  const [action, target, file] = rest;
  if (action === "start" && target) await run(async () => record(target, { path: file, ...(fps ? { fps: Number(fps) } : {}), ...(minutes ? { minutes: Number(minutes) } : {}), ...(noAudio ? { audio: false } : {}) }));
  else if (action === "stop") await run(async () => stopRecording(target));
  else if (action === "list") await run(recordings);
  else { console.error("usage: miu-desk record start <app|--screen> [file.mp4] [--fps n] [--minutes m] | record stop [id] | record list"); process.exit(2); }
}
else if (cmd === "status") await run(status);
else if (cmd === "apps") await run(apps);
else if (cmd === "done") await run(finish);
else { console.log(named(USAGE)); if (cmd && cmd !== "help" && cmd !== "--help") process.exitCode = 2; }
