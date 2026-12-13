# Miu Desk

One command that lets any agent with a shell operate **the apps on a Mac** with short scripts, and
hand any window of that Mac to its owner as a link.

```bash
miu-desk skill            # the guide, written for the agent; it reads this once
miu-desk nodejs <<'EOF'
const win = await app("Notes");
await win.click('role=button[name="New Note"]');
await win.keyboard.type("buy milk");
console.log(await win.snapshot());
EOF
```

A window is operated the way a browser automation script operates a page: the same method names
(`click`, `fill`, `press`, `waitForSelector`, `mouse`, `keyboard`), the same selector spellings.
A snapshot is text, one line per element, each with a ref:

```
Notes · window 4120 "Notes" · 1100×720
@2 button "New Note"
@3 textfield (Title) ="buy milk" focused
```

## Why

- **Any model, any harness.** It is a command line. If the agent can run a shell command it can use
  this; no MCP client, no vendor SDK.
- **Nothing new to learn.** Models have written a great deal of browser automation. The API takes
  that shape instead of inventing one.
- **Several steps per round trip.** The agent writes a script, not one tool call per click. Nothing
  is printed unless the script prints it.
- **Two ways in, both first class.** By elements (the accessibility tree) where an app exposes
  them; by sight (screenshot, mouse, keyboard) where it does not. They mix freely.
- **Made for a machine nobody is watching, on the owner's real accounts.** One task on the screen
  at a time, hand-off to the owner, password fields refused, sensitive apps closed by default.

## What it is not

It does the Mac and nothing else. A browser built for agents ([ego lite](https://lite.ego.app)) and a phone's own SDK
([Miu Bridge](https://github.com/miulab-ai/miu-bridge)) each already have a script interface made
for agents, so each device keeps its own tool. What they share is the hand-off link, because a
browser window is a window of the Mac like any other.

## What is in here

```
src/desk.mjs       the script API: app(), windows, selectors, snapshots, mouse and keyboard
src/cli.mjs        the miu-desk command
src/skill.md       the guide `miu-desk skill` prints
desk/MiuDesk.swift the Mac helper: the one process that holds the two macOS grants
desk/install.sh    builds, signs and starts it (no sudo)
src/handoff.mjs    the hand-off host: shows one window to the owner through a relay
relay/             the hand-off relay and the page the owner opens
test/              tests against a pretend helper and a pretend broker
```

Miu Desk uses macOS accessibility, ScreenCaptureKit and synthetic input: public APIs only. Run by
hand so far on TextEdit, Safari, Feishu and ego lite.

## Install

Needs Node 22 or later. The Mac backend needs macOS and the Xcode command line tools.

```bash
git clone https://github.com/miulab-ai/miu-desk && cd miu-desk
npm install                                          # optional: installs node-datachannel for direct WebRTC video
ln -s "$PWD/bin/miu-desk" /usr/local/bin/miu-desk   # or anywhere on PATH
desk/install.sh                                      # builds, signs and starts the helper
```

Then, once, in **System Settings > Privacy & Security**, turn **MiuDesk** on under **Accessibility**
and under **Screen & System Audio Recording**. `miu-desk status` shows whether both are granted.

`install.sh` signs the helper with a self-signed identity kept in its own keychain, so rebuilding it
does not lose the grants.

## Configuration

Everything lives under `~/.miu-desk` (`MIU_DESK_HOME`). `config.json` there:

```json
{ "desk": { "input": "front", "deny": ["com.apple.Terminal"], "allow": [] } }
```

- `input`: `"front"` (default) brings a window to the front before pointer and keyboard events,
  which every app understands. `"background"` sends them to the app's process without raising it; it
  keeps the screen free for a person, and some apps ignore events delivered that way.
- `deny`: bundle ids agents may not operate. Leaving it out keeps the default: terminals, password
  managers, Keychain Access, System Settings.
- `allow`: when not empty, only these bundle ids may be operated.

Environment: `MIU_DESK_HOLDER` names the task using the screen, `MIU_DESK_OUT` is where screenshots
go, `MIU_DESK_BROKER` is described below.

## Using it from a harness

On its own, Miu Desk lets whoever calls it act. A harness that runs several tasks can stand
between: point `MIU_DESK_BROKER` at a Unix socket that answers one JSON line per connection.

```
{ "op": "lease",   "device": "screen", "holder": "task-1" }  ->  { "ok": true } | { "ok": false, "error": "...", "code": "busy" }
{ "op": "release", "device": "screen", "holder": "task-1" }  ->  { "ok": true }
```

With a broker, only one task acts on the screen at a time; the others get `DESK_BUSY` with the
broker's words.

## Hand-off links

Some steps are the owner's: a password, a verification code, a payment. `win.handOff()` (or
`miu-desk handoff <app>` from the shell) gives a window to them, and with a relay configured it
returns a link the agent can send them. Opened on a phone or any browser, the link stays open for
as long as the task lasts; a continuous control toggle ("交给助理" ↔ "接管") lets the owner hand
control back to the agent, watch it work, and take control again any number of times without closing
the page.

The whole screen can be handed off as well: `miu-desk handoff --screen [--front <app>|--front-last]`
(`handOffScreen(reason, { front })` in a script) brings an app (or the last window) to the front
when open and shows the owner the Mac's main display with every app, pop-up window, Dock, menu bar
and system dialog on it, and their input goes wherever they put it, as if they sat at the Mac.
Single-window `miu-desk handoff <app>` shows only that app's window rectangle (no system dialogs
or other apps).

A web page is handed off the same way: the agent's browser is an app on this Mac, so
`miu-desk handoff --screen --front "ego lite"` brings the browser to the front and hands over the
whole display (including OAuth pop-ups and system permission dialogs). There is no separate path for tabs.

A phone plugged into this Mac by USB can be handed off too. [Miu Bridge](https://github.com/miulab-ai/miu-bridge)
serves its background screen as video on a socket that adb reaches
(`adb forward tcp:0 localabstract:miubridge-cast`), and `miu-desk handoff --stream 127.0.0.1:<port>`
puts that on the same page: one finger there is one finger on the phone, and a 返回 button is Back.
The phone sends its own H.264 video and the Opus sound of the apps on that screen (they never
sound on the phone's speaker). Over a direct connection they are a video and an audio track;
through the relay the page decodes them itself (WebCodecs). If the phone's side has gone to
sleep when the link is opened, `MIU_DESK_STREAM_WAKE` (a shell command) is run to wake it.

```json
{ "handoff": { "relay": "https://relay.example.com" } }
```

- The Mac and the owner's browser both connect out to the relay (`relay/handoff-relay.mjs`: one
  Node process, no packages, a WebSocket each way, behind any reverse proxy that holds the
  certificate). The Mac opens no port.
- Through the relay the two set up a direct connection (WebRTC) and use it when it works: on the
  same network, or through most home routers. Then the relay carries only the introduction.
  Direct connections need the optional package `node-datachannel` (`npm install`);
  `handoff.stun` in config.json lists the STUN servers.
- Over a direct connection a window of the Mac is video: Miu Desk captures it with
  ScreenCaptureKit (the window's rectangle, with every window of the same app in it, so its
  sheets and menus show), the Mac's hardware encoder makes H.264 of it, and the browser plays
  it in a `<video>`. Input travels on a data channel beside it.
- Without a direct connection it is pictures: the whole window once,
  then only the part that changed, the next one only after the browser has shown the last.
  Through the relay that is as fast as the relay's line allows.
- Pictures, input and the introduction are sealed with a key that exists on the Mac and in the part of the link after
  `#`, which browsers do not send to servers. The relay passes on what it cannot read.
- A link is for one window and lives until the agent takes the window back (at most 12 hours).
  Handing off the same window again gives the same link. It can be opened again and again, and
  on several devices at once (up to 8); each sees the same screen and can operate it.
- Control switches continuously on the page with the bottom-dock toggle (**"交给助理" ↔ "接管"**)
  without closing the link, and syncs across all open devices. While the owner holds control, agent
  actions are refused with `DESK_OWNER_BUSY` (reading the screen still works). If the owner operates
  and then stays inactive for 2 minutes, control returns to the agent automatically while keeping
  the page open; closing the page (`pagehide`, 5 s grace for reload; 2 min for unannounced mobile
  backgrounding) also falls back to returning control.
- Sound is off on the page until the owner turns it on.
- What the owner types goes to the window as key events and is not logged or returned to the
  agent. A password field does not refuse the owner.
- `handoff.event` in config.json is a shell command run on each state change, with the holder (the
  task that handed off) in `MIU_DESK_HOLDER`, the event in `MIU_DESK_EVENT` (`opened`, `operating`,
  `return`, `takeover`, `idle`, `closed`, `viewers`) and a sentence for the task in `MIU_DESK_TEXT`.
- Whoever has the whole link can operate that window until it ends. There is no second check yet.
- On the page a mouse works as it does on the Mac (press, move, release, wheel), and typing goes
  through the browser's own text input, so input methods and paste work. On a touch screen a tap
  clicks, a moving finger scrolls, a finger held still and then moved drags (held and released:
  a right click), and two fingers enlarge the picture. The header shows which way it is
  connected, the round-trip time and the frames per second.

## Recording

`miu-desk record start <app|--screen> [file.mp4]` records a window, or the whole main display, to
an H.264 .mp4 until `miu-desk record stop`; `record(target)` and `stopRecording()` do the same in a
script. ScreenCaptureKit writes the file itself (macOS 15 or later), so a recording costs the agent
nothing while it runs and its screenshots keep working. A window's recording shows that app's
windows only and follows the window when it moves. Without a path the file goes to the work folder
(`MIU_DESK_OUT`). A recording that is not stopped ends after 30 minutes (`--minutes`). Apps closed to
agents cannot be recorded as a window; the whole display is recorded as it is, as a screenshot of
it is.

## Limits, said plainly

- **It is not a security boundary.** The closed-app list and the password-field refusal protect
  against mistakes and against text on a screen talking the agent into something.
  They do not contain a hostile process that already runs as your user.
- **It sees what the app tells the accessibility interface.** Games, canvases and some cross-platform
  apps expose little; there the agent works from a screenshot and coordinates, which is slower and
  less sure.
- **Background input is best effort.** Elements that can be pressed through accessibility need no
  focus at all. Everything else needs the window in front, unless you opt into `"background"`.
- **A handed-off browser shows its whole window.** The owner sees the browser's own chrome and
  whatever else is in that window, not only the one page.
- **macOS only.**

## Tests

```bash
npm test
```

Against a pretend helper and a pretend broker: no grants needed, no real app touched.

## Credits

Miu Desk's design — the `skill` + `nodejs` script interface, Playwright-shaped window API, and
human–agent hand-off flow — is directly inspired by **[ego lite](https://lite.ego.app)**
([github.com/citrolabs/ego-lite](https://github.com/citrolabs/ego-lite)).

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). Report a vulnerability as [SECURITY.md](SECURITY.md) says.

## License

[Apache-2.0](LICENSE)
