# Miu Desk

English | [简体中文](README.zh-CN.md)

**One command for any AI agent to operate Mac apps with short scripts, record the screen, and hand control to you via an encrypted link.**

[![License](https://img.shields.io/github/license/miulab-ai/miu-desk)](LICENSE)
![macOS](https://img.shields.io/badge/platform-macOS-000000?logo=apple)
![Node](https://img.shields.io/badge/node-%3E%3D22-339933)

<p align="center"><img src="docs/hero.png" alt="Left: a browser sign-in window on your Mac. Right: the live end-to-end encrypted WebRTC hand-off page open on a phone with Sign in to continue, You have control, and Return to agent." width="640"></p>

A window is operated the way a browser automation script operates a page: the same method names
(`click`, `fill`, `press`, `waitForSelector`, `mouse`, `keyboard`) and selector spellings. Standard
macOS apps are driven through the accessibility tree; canvases, games, and cross-platform apps work
seamlessly through screenshots and pointer/keyboard coordinates. Built on public macOS APIs only
(Accessibility, ScreenCaptureKit, VideoToolbox).

## Install

Requires macOS, Xcode Command Line Tools (`swiftc`), and Node.js 22+.

```bash
git clone https://github.com/miulab-ai/miu-desk && cd miu-desk
npm install                                          # optional: node-datachannel for direct WebRTC video
mkdir -p ~/.local/bin && ln -sf "$PWD/bin/miu-desk" ~/.local/bin/miu-desk
desk/install.sh                                      # builds, signs, and starts MiuDesk.app (no sudo)
```

Make sure `~/.local/bin` is on your `PATH`. Then, once, in **System Settings → Privacy & Security**,
enable **MiuDesk** under **Accessibility** and **Screen & System Audio Recording**. Run
`miu-desk status` to verify both grants.

`desk/install.sh` signs the helper with a local self-signed identity kept in its own `0600`
keychain, so rebuilding never invalidates your privacy grants.

## Connect an agent

Miu Desk is a plain CLI — no MCP client or vendor SDK required. Any agent with a shell (Claude Code,
Codex, or your own harness) can use it right away.

Add one line to your `CLAUDE.md` / `AGENTS.md` (or paste it directly into a chat):

```text
To operate Mac apps, record the screen, or hand the screen to me, run `miu-desk skill` once and use `miu-desk nodejs` scripts.
```

Example script an agent runs in one round trip:

```bash
miu-desk nodejs <<'EOF'
const win = await app("Notes");
await win.click('role=button[name="New Note"]');
await win.keyboard.type("buy milk");
console.log(await win.snapshot({ changes: true }));
EOF
```

## What an agent can do

| | |
| --- | --- |
| **See** | `win.snapshot({ changes?, screenshot? })` reads the accessibility tree with stable `@ref` IDs; `win.screenshot()` saves a JPEG |
| **Act** | `click`, `dblclick`, `hover`, `focus`, `fill`, `type`, `press`, `dragAndDrop`, `scrollIntoView`, `win.mouse.*`, `win.keyboard.*` |
| **Navigate & menus** | `apps()`, `app(name, { window?, launch? })`, `win.windows()`, `win.menu("File > Export…")`, `waitForSelector` |
| **Record** | `record("screen" \| app, { fps?, minutes?, audio? })` and `stopRecording()` write hardware-encoded H.264 `.mp4` with system/app audio (macOS 15+) |
| **Hand off to you** | `handOffScreen(reason, { front? })` or `win.handOff(reason)` opens an E2EE live browser link with continuous **Return to agent ↔ Take over** control |

## Hand-off links

When a task hits a sign-in, 2FA prompt, CAPTCHA, or payment, the agent hands the screen to you as a
link (`miu-desk handoff --screen --front <app> [reason]` or `miu-desk handoff <app> [reason]`):

- **Whole screen or single window:** `--screen` streams the entire main display (bringing `--front`
  to the top first) so OAuth pop-ups, permission prompts, and system dialogs stay visible and
  clickable. Single-window `handoff <app>` exposes only that app's window.
- **Continuous control, not one-shot:** Open the link on any phone or browser (up to 8 concurrent
  viewers, up to 12 hours). Use the bottom-dock toggle (**Return to agent ↔ Take over**, auto-localized
  in English and Chinese) to pass control back and forth without closing the page. While you hold
  control, agent actions fail with `DESK_OWNER_BUSY`.
- **Automatic fallbacks:** Operating and then staying inactive for 2 minutes returns control
  automatically while keeping the page open; closing the tab also falls back cleanly.
- **End-to-end encrypted:** The AES-256-GCM key stays in the URL `#k=` fragment and never reaches
  the relay. Direct WebRTC video runs peer-to-peer when reachable; relayed JPEG delta patches /
  WebCodecs act as fallback. What you type is never logged or returned to the agent.
- **USB phone hand-off too:** Works with [Miu Bridge](https://github.com/miulab-ai/miu-bridge) via
  `miu-desk handoff --stream 127.0.0.1:<port>` over `adb forward` (H.264 video + Opus audio).

See [docs/handoff.md](docs/handoff.md) for the full protocol, event hooks (`handoff.event`), and
multi-task broker leases (`MIU_DESK_BROKER`), and [docs/relay.md](docs/relay.md) to self-host the
zero-dependency relay.

## Configuration

State and config live under `~/.miu-desk` (`MIU_DESK_HOME`). Optional `config.json`:

```json
{
  "desk": { "input": "front", "deny": ["com.apple.Terminal"], "allow": [] },
  "handoff": { "relay": "https://relay.example.com" }
}
```

- `desk.input`: `"front"` (default) raises the target window before synthetic input; `"background"`
  posts events directly to the app's PID (best effort).
- `desk.deny` / `desk.allow`: bundle IDs closed or allowed for agents. By default, terminals,
  password managers, Keychain Access, and System Settings are refused (`DESK_OFF_LIMITS`), though
  they can still be handed off to the owner.

## What it is not

Miu Desk operates macOS apps and nothing else. Agent-native browsers ([ego lite](https://lite.ego.app))
and Android bridges ([Miu Bridge](https://github.com/miulab-ai/miu-bridge)) each have their own
purpose-built SDKs; what they share is Miu Desk's hand-off page.

## Limits, said plainly

- **Not a security boundary.** The denied-app list (`DESK_OFF_LIMITS`) and default password-field
  refusal (`DESK_PASSWORD_FIELD`, overridable only via explicit `{ allowPassword: true }` for
  owner-authorized credentials) protect against mistakes and prompt injection — not against a
  hostile process already running as your macOS user.
- **Accessibility depth varies by app.** Games, canvases, and some cross-platform apps expose sparse
  trees; there, the agent falls back to screenshots and pixel coordinates.
- **macOS only.** Screen recording (`record`) requires macOS 15 or later.

## Tests

```bash
npm test
```

Runs offline against a mock Mac helper and mock broker (no grants needed, no real apps touched).

## Credits

Miu Desk's design — the `skill` + `nodejs` script interface, Playwright-shaped window API, and
human–agent hand-off flow — is directly inspired by **[ego lite](https://lite.ego.app)**
([github.com/citrolabs/ego-lite](https://github.com/citrolabs/ego-lite)).

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). Report a vulnerability privately as [SECURITY.md](SECURITY.md) describes.

## License

[Apache-2.0](LICENSE)
