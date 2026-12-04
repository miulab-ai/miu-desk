# miu-use

One command that lets any agent with a shell operate **the apps on a Mac**, **an Android phone**
and **browser tabs** with the same short scripts.

```bash
miu-use skill            # the guide, written for the agent; it reads this once
miu-use nodejs <<'EOF'
const notes = await use.app("Notes")        // a Mac app: binds a window, prints it as text
await notes.click('text=New Note')
await notes.type("buy milk")

const chat = await use.phone("com.example.chat")   // the phone: same verbs, same selectors
await chat.click('text=Send')

const tab = await use.tab("https://example.com")   // a browser tab: same again
await tab.click('role=link[name="Learn more"]')
EOF
```

What the agent gets back is text: one line per element, each with a ref it can act on.

```
mac · Notes · window 4120 "Notes" · 1100×720
@1 window "Notes"
 @2 button "New Note"
 @3 textfield (Title)
> click @2 button "New Note" — accessibility press
1 change since your last snapshot (+ new, ~ changed, - gone; snapshot({ full: true }) for everything):
+ @41 statictext ="Untitled"
```

## Why

- **Any model, any harness.** It is a command line. If the agent can run a shell command it can use
  this; no MCP client, no vendor SDK.
- **Text first.** The screen arrives as an accessibility tree, and after the first look as a diff.
  Screenshots are the fallback, so models that are cheap or cannot see still get work done.
- **Several steps per round trip.** The agent writes a script, not one tool call per click, and the
  state after the last action is printed without being asked for.
- **One interface, more than one device.** Targets, selectors, receipts and hand-off are learned
  once.
- **Made for a machine nobody is watching, on the owner's real accounts.** One task per device,
  hand-off to the owner, password fields refused, sensitive apps closed by default.

## What is in here

```
src/use.mjs        the script layer: targets, selectors, diffs, receipts, sessions
src/cli.mjs        the miu-use command
src/skill.md       the guide `miu-use skill` prints
desk/MiuDesk.swift the Mac helper: the one process that holds the two macOS grants
desk/install.sh    builds, signs and starts it (no sudo)
vendor/            the Miu Bridge SDK (the phone side)
src/handoff.mjs    the hand-off host: shows one window or page to the owner through a relay
relay/             the hand-off relay and the page the owner opens
test/              tests against a pretend helper, a pretend broker and a pretend browser
```

| Device | Backend | State |
|---|---|---|
| Mac apps | **Miu Desk**, in this repository: macOS accessibility + synthetic input, public APIs only | new; tests run against a stand-in, plus manual runs on TextEdit, Safari and Feishu (Chromium-based). Not yet tried: drag, background input |
| Android phone | [Miu Bridge](https://github.com/miulab-ai/miu-bridge), a separate project | adapter written against its SDK |
| Browser tabs | ego lite, a separate product: a Chromium built for agents, driven through its `ego-browser` command | adapter run by hand against ego lite 0.6.4 (navigation, selectors, typing, dialogs, new tabs, downloads, hand-off) |

## Install

Needs Node 20 or later. The Mac backend needs macOS and the Xcode command line tools.

```bash
git clone <this repository> && cd miu-use
ln -s "$PWD/bin/miu-use" /usr/local/bin/miu-use     # or anywhere on PATH
desk/install.sh                                      # builds and starts Miu Desk
```

Then, once, in **System Settings > Privacy & Security**, turn **MiuDesk** on under **Accessibility**
and under **Screen & System Audio Recording**. `miu-use status` shows whether both are granted.

`install.sh` signs the helper with a self-signed identity kept in its own keychain, so rebuilding it
does not lose the grants.

For browser tabs, install ego lite so that `ego-browser` is on PATH (or set `MIU_USE_EGO` to it).
Without it, `use.tab()` says so and the other two devices work as before.

For the phone, install Miu Bridge on it, tap "连接一个 agent", and set `MIU_BRIDGE_URL` and
`MIU_BRIDGE_TOKEN`.

## Configuration

Everything lives under `~/.miu-use` (`MIU_USE_HOME`). `config.json` there:

```json
{ "desk": { "input": "front", "deny": ["com.apple.Terminal"], "allow": [] } }
```

- `input`: `"front"` (default) brings a window to the front before pointer and keyboard events,
  which every app understands. `"background"` sends them to the app's process without raising it; it
  keeps the screen free for a person, and some apps ignore events delivered that way.
- `deny`: bundle ids agents may not operate. Leaving it out keeps the default: terminals, password
  managers, Keychain Access, System Settings.
- `allow`: when not empty, only these bundle ids may be operated.

Environment: `MIU_USE_HOLDER` names the task using the devices, `MIU_USE_OUT` is where screenshots
go, `MIU_USE_BROKER` is described below.

## Using it from a harness

On its own, miu-use talks to the devices directly. A harness that runs several tasks can stand
between: point `MIU_USE_BROKER` at a Unix socket that answers one JSON line per connection.

```
{ "op": "lease",   "device": "screen" | "phone", "holder": "task-1" }  ->  { "ok": true } | { "ok": false, "error": "...", "code": "busy" }
{ "op": "release", "device": "...", "holder": "task-1" }               ->  { "ok": true }
{ "op": "phone",   "holder": "task-1", "tool": "phone_tap", "args": {} } ->  { "ok": true, "data": {}, "images": ["<base64>"] }
```

With a broker, only one task acts on a device at a time, and the phone's address and token stay in
the broker's process instead of the agent's shell.

## Hand-off links

Some steps are the owner's: a password, a verification code, a payment. `handOff()` gives the
window or the web page to them, and with a relay configured it prints a link the agent can send
them. Opened on a phone or any browser, the link shows that one window (or that one page) and
passes their taps and typing on to it; a "done" button gives it back.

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
- Without a direct connection, and for a browser tab, it is pictures: the whole window once,
  then only the part that changed, the next one only after the browser has shown the last.
  Through the relay that is as fast as the relay's line allows.
- Pictures, input and the introduction are sealed with a key that exists on the Mac and in the part of the link after
  `#`, which browsers do not send to servers. The relay passes on what it cannot read.
- A link is for one window, works in the first browser that opens it, and ends after 15 minutes, on
  "done", or when the agent takes the window back.
- What the owner types goes to the window as key events and is not logged or returned to the
  agent. A password field does not refuse the owner.
- `handoff.done` in config.json is a shell command run when the owner presses "done", with the
  holder (the task that handed off) in `MIU_USE_HOLDER`: the way to tell whatever is waiting
  for the owner, instead of the owner having to say so.
- Whoever has the whole link can operate that window until it ends. There is no second check yet.
- On the page a mouse works as it does on the Mac (press, move, release, wheel), and typing goes
  through the browser's own text input, so input methods and paste work. On a touch screen a tap
  clicks, a moving finger scrolls, a finger held still and then moved drags (held and released:
  a right click), and two fingers enlarge the picture. The header shows which way it is
  connected, the round-trip time and the frames per second.

## Limits, said plainly

- **It is not a security boundary.** The closed-app list and the password-field refusal protect
  against mistakes and against text on a screen talking the agent into something.
  They do not contain a hostile process that already runs as your user.
- **It sees what the app tells the accessibility interface.** Games, canvases and some cross-platform
  apps expose little; there the agent works from a screenshot and coordinates, which is slower and
  less sure.
- **Background input is best effort.** Elements that can be pressed through accessibility need no
  focus at all. Everything else needs the window in front, unless you opt into `"background"`.
- **The browser is one specific browser.** Tabs go through ego lite, which is not part of this
  project and not open source; stock Chrome is not driven. Password fields inside a cross-origin
  frame are not recognised as such.
- **macOS and Android only.**

## Tests

```bash
npm test
```
