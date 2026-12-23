// `miu-desk`: the command an agent runs from its shell.
import fs from "node:fs";
import { NAME, named } from "./base.mjs";
import { HOME, apps, DeskError, finish, handOff, handOffLast, handOffScreen, record, recordings, runScript, status, stopRecording, takeBack } from "./desk.mjs";
import { isRemote } from "./remote.mjs";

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
  agent setup [--relay u] [--name n] [--rotate]
                           register this computer with a control relay and generate a local E2EE deskToken
  agent [start] [--relay u] [--cloud-api u] [--cloud-token t]
                           run the outbound encrypted control agent so remote Miu can operate this computer
  agent status             show local remote-agent registration (without printing secrets)
  done                     let other tasks use the screen

home: ${HOME}  (MIU_DESK_HOME)`;

const [cmd, ...rest] = process.argv.slice(2);

const bad = (msg) => { console.error(msg); process.exit(2); };
const positiveNum = (raw, name) => {
  if (raw === undefined || String(raw).trim() === "") bad(`${NAME}: ${name} requires a number`);
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) bad(`${NAME}: ${name} must be a positive number (got ${JSON.stringify(raw)})`);
  return n;
};
const run = async (fn) => { try { const v = await fn(); if (v !== undefined) console.log(typeof v === "string" ? v : JSON.stringify(v, null, 2)); } catch (e) { console.error(e.code ? `${e.code}: ${e.message}` : e.message); process.exitCode = 1; } };

if (cmd === "skill") console.log(named(fs.readFileSync(new URL("./skill.md", import.meta.url), "utf8")));
else if (cmd === "nodejs") {
  let inline, timeoutSec = 120;
  const pos = [];
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === "--") { pos.push(...rest.slice(i + 1)); break; }
    if (a === "-e" || a === "--eval") {
      if (i + 1 >= rest.length) bad(`${NAME} nodejs: ${a} requires a script`);
      inline = rest[++i];
    } else if (a === "--timeout") {
      if (i + 1 >= rest.length) bad(`${NAME} nodejs: --timeout requires a number`);
      timeoutSec = positiveNum(rest[++i], "--timeout");
    } else if (a.startsWith("-")) {
      bad(`${NAME} nodejs: unknown option ${a}`);
    } else {
      pos.push(a);
    }
  }
  let timedOut = false;
  await run(async () => {
    const code = inline !== undefined ? inline : (pos[0] ? fs.readFileSync(pos[0], "utf8") : process.stdin.isTTY ? "" : fs.readFileSync(0, "utf8"));
    if (!code.trim()) { console.error(`${NAME} nodejs: give a script on stdin, as a file, or with -e`); process.exitCode = 2; return; }
    const rc = await runScript(code, { timeoutMs: timeoutSec * 1000, onTimeout: () => { timedOut = true; } });
    if (rc) process.exitCode = rc;
  });
  if (timedOut) {
    process.stdout.write("", () => process.exit(1));
    setTimeout(() => process.exit(1), 50).unref();
  }
} else if (cmd === "handoff") {
  if (!rest[0]) bad(`usage: ${NAME} handoff <app> [reason] | handoff --last [reason] | handoff --screen [--front <app>|--front-last] [reason] | handoff --stream <host:port> [name] [reason]`);
  if (rest[0] === "--last") {
    const unknown = rest.slice(1).find((a) => a.startsWith("-"));
    if (unknown) bad(`${NAME} handoff --last: unknown option ${unknown}`);
    await run(async () => handOffLast(rest.slice(1).join(" ")));
  } else if (rest[0] === "--screen") {
    let front, frontLast = false;
    let i = 1;
    while (i < rest.length) {
      if (rest[i] === "--front") {
        if (i + 1 >= rest.length) bad(`${NAME} handoff --screen: --front requires an app name`);
        front = rest[i + 1];
        i += 2;
      } else if (rest[i] === "--front-last") {
        frontLast = true;
        i += 1;
      } else if (rest[i].startsWith("-")) {
        bad(`${NAME} handoff --screen: unknown option ${rest[i]}`);
      } else break;
    }
    await run(async () => handOffScreen(rest.slice(i).join(" "), { front: front || frontLast || undefined }));
  } else if (rest[0] === "--stream") await run(async () => {
    if (isRemote()) throw new DeskError("handoff --stream requires a local adb/cast socket and is not supported in remote mode", "DESK_REFUSED");
    const unknown = rest.slice(1).find((a) => a.startsWith("-"));
    if (unknown) bad(`${NAME} handoff --stream: unknown option ${unknown}`);
    if (!/^[\w.-]+:\d+$/.test(rest[1] || "")) throw new Error(`usage: ${NAME} handoff --stream <host:port> [name] [reason]`);
    const { startHandoff } = await import("./handoff.mjs");
    const link = await startHandoff({ stream: rest[1], app: rest[2] || "手机", reason: rest.slice(3).join(" ") });
    return { handedOff: rest[2] || "手机", url: link?.url ?? null, again: link?.again === true };
  });
  else if (rest[0].startsWith("-")) bad(`${NAME} handoff: unknown option ${rest[0]}`);
  else await run(async () => handOff(rest[0], rest.slice(1).join(" ")));
} else if (cmd === "takeback") {
  const unknown = rest.find((a) => a.startsWith("-"));
  if (unknown) bad(`${NAME} takeback: unknown option ${unknown}`);
  await run(async () => takeBack(rest.join(" ") || undefined));
} else if (cmd === "record") {
  const [action, ...rargs] = rest;
  if (action === "start") {
    let fps, minutes, noAudio = false;
    const pos = [];
    for (let i = 0; i < rargs.length; i++) {
      const a = rargs[i];
      if (a === "--fps") {
        if (i + 1 >= rargs.length) bad(`${NAME} record start: --fps requires a number`);
        fps = positiveNum(rargs[++i], "--fps");
      } else if (a === "--minutes") {
        if (i + 1 >= rargs.length) bad(`${NAME} record start: --minutes requires a number`);
        minutes = positiveNum(rargs[++i], "--minutes");
      } else if (a === "--no-audio") {
        noAudio = true;
      } else if (a === "--screen") {
        pos.push(a);
      } else if (a.startsWith("-")) {
        bad(`${NAME} record start: unknown option ${a}`);
      } else {
        pos.push(a);
      }
    }
    const [target, file] = pos;
    if (!target || pos.length > 2) bad(`usage: ${NAME} record start <app|--screen> [file.mp4] [--fps n] [--minutes m] [--no-audio]`);
    await run(async () => record(target, { path: file, ...(fps !== undefined ? { fps } : {}), ...(minutes !== undefined ? { minutes } : {}), ...(noAudio ? { audio: false } : {}) }));
  } else if (action === "stop") {
    const unknown = rargs.find((a) => a.startsWith("-"));
    if (unknown) bad(`${NAME} record stop: unknown option ${unknown}`);
    if (rargs.length > 1) bad(`usage: ${NAME} record stop [id]`);
    await run(async () => stopRecording(rargs[0]));
  } else if (action === "list") {
    if (rargs.length) bad(`${NAME} record list: unexpected argument ${rargs[0]}`);
    await run(recordings);
  } else bad(`usage: ${NAME} record start <app|--screen> [file.mp4] [--fps n] [--minutes m] [--no-audio] | record stop [id] | record list`);
}
else if (cmd === "agent") {
  const [sub = "start", ...aargs] = rest;
  const parseAgentFlags = (valueFlags, boolFlags = []) => {
    const out = {};
    for (let i = 0; i < aargs.length; i++) {
      const a = aargs[i];
      if (valueFlags.includes(a)) {
        if (i + 1 >= aargs.length) bad(`${NAME} agent ${sub}: ${a} requires a value`);
        out[a] = aargs[++i];
      } else if (boolFlags.includes(a)) {
        out[a] = true;
      } else if (a.startsWith("-")) {
        bad(`${NAME} agent ${sub}: unknown option ${a}`);
      } else {
        bad(`${NAME} agent ${sub}: unexpected argument ${a}`);
      }
    }
    return out;
  };
  if (sub === "setup") {
    const f = parseAgentFlags(["--relay", "--name"], ["--rotate"]);
    await run(async () => {
      const { registerDevice } = await import("./agent.mjs");
      const saved = await registerDevice({
        relay: f["--relay"],
        name: f["--name"],
        rotateToken: Boolean(f["--rotate"]),
      });
      return { deviceId: saved.deviceId, deskUrl: saved.deskUrl, deskToken: saved.deskToken, relay: saved.relay, name: saved.name };
    });
  } else if (sub === "status") {
    parseAgentFlags([], []);
    await run(async () => {
      const { loadRemoteState } = await import("./agent.mjs");
      const s = loadRemoteState();
      if (!s) return "Miu Desk remote agent is not set up (run `miu-desk agent setup`)";
      return { deviceId: s.deviceId, deskUrl: s.deskUrl, relay: s.relay, name: s.name, hasToken: Boolean(s.deskToken), updatedAt: s.updatedAt };
    });
  } else if (sub === "start") {
    const f = parseAgentFlags(["--relay", "--cloud-api", "--cloud-token"], []);
    await run(async () => {
      const { loadRemoteState, startAgent } = await import("./agent.mjs");
      const s = loadRemoteState();
      if (!s) throw new Error(`remote agent is not set up; run \`${NAME} agent setup\` first`);
      const agent = startAgent({
        relay: f["--relay"] || s.relay,
        deviceId: s.deviceId,
        deviceKey: s.deviceKey,
        deskToken: s.deskToken,
        cloudApi: f["--cloud-api"] || process.env.MIU_CLOUD_API || s.cloudApi || "",
        cloudToken: f["--cloud-token"] || process.env.MIU_CLOUD_TOKEN || s.cloudToken || "",
      });
      const onSig = async () => { await agent.stop(); };
      process.once("SIGINT", onSig);
      process.once("SIGTERM", onSig);
      const exit = await agent.done;
      process.off("SIGINT", onSig);
      process.off("SIGTERM", onSig);
      if (exit?.permanent) process.exitCode = 1;
    });
  } else {
    bad(`usage: ${NAME} agent setup [--relay <url>] [--name <name>] [--rotate] | agent start [--relay <url>] [--cloud-api <url>] [--cloud-token <token>] | agent status`);
  }
}
else if (cmd === "status") { if (rest.length) bad(`${NAME} status: unexpected argument ${rest[0]}`); await run(status); }
else if (cmd === "apps") { if (rest.length) bad(`${NAME} apps: unexpected argument ${rest[0]}`); await run(apps); }
else if (cmd === "done") { if (rest.length) bad(`${NAME} done: unexpected argument ${rest[0]}`); await run(finish); }
else { console.log(named(USAGE)); if (cmd && cmd !== "help" && cmd !== "--help") process.exitCode = 2; }
