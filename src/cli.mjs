// `miu-use`: the command an agent runs from its shell.
import fs from "node:fs";
import { HOME, runScript, use } from "./use.mjs";

const USAGE = `miu-use <command>

  skill                    how to use this, written for the agent: read it once before the first script
  nodejs [file] [--timeout s]
                           run a script (from the file or stdin) against the \`use\` object:
                             miu-use nodejs <<'EOF'
                             const app = await use.app("Notes")
                             await app.click('text=New Note')
                             EOF
  status                   which devices are reachable, and whether the Mac helper has its grants
  apps                     running Mac apps and their windows
  done                     let other tasks use the devices

home: ${HOME}  (MIU_USE_HOME)`;

const argv = process.argv.slice(2);
const flag = (name) => { const i = argv.indexOf(`--${name}`); if (i < 0) return undefined; const v = argv[i + 1]; argv.splice(i, 2); return v; };
const timeout = flag("timeout");
const [cmd, file] = argv;

const run = async (fn) => { try { await fn(); } catch (e) { console.error(e.message); process.exitCode = 1; } };

if (cmd === "skill") console.log(fs.readFileSync(new URL("./skill.md", import.meta.url), "utf8"));
else if (cmd === "nodejs") {
  const code = file ? fs.readFileSync(file, "utf8") : process.stdin.isTTY ? "" : fs.readFileSync(0, "utf8");
  if (!code.trim()) { console.error("miu-use nodejs: give a script on stdin or as a file"); process.exit(2); }
  process.exitCode = await runScript(code, { timeoutMs: (Number(timeout) || 120) * 1000 });
} else if (cmd === "status") await run(() => use.status());
else if (cmd === "apps") await run(() => use.apps());
else if (cmd === "done") await run(() => use.finish());
else { console.log(USAGE); if (cmd && cmd !== "help" && cmd !== "--help") process.exitCode = 2; }
