# miu-desk

Operate the apps of this Mac from a script. Call `help()` or `help("win.click")` in a script to
print signatures and options of what is named below; it prints by itself.

## Run scripts

```bash
miu-desk nodejs <<'EOF'
const win = await app("Notes");
await win.click('role=button[name="New Note"]');
await win.keyboard.type("Milk, eggs");
console.log(await win.snapshot());
EOF
```

`miu-desk nodejs -e '<code>'` and `miu-desk nodejs file.mjs` also work; `--timeout 300` raises the
120-second limit of one script.

The script runs inside an `async` function body in Node.js: top-level `await` works, and Node
built-in modules are loaded dynamically with `await import("node:fs/promises")` (static top-level
`import ... from ...` statements are not supported). Every invocation is a new process: windows
stay as they are, JavaScript variables do not. Nothing is printed unless the script prints it.
Every action returns a receipt (`{ action, target, how }`) that says what was dispatched, not what
the app did with it; a snapshot shows that.

A window is operated the way a browser automation script operates a page. It is a small API of
its own: only what is listed here exists.

## Apps and windows

- `await app(name, { window?, launch? })` returns a window of that app, starting the app if needed.
  `name` is a name (`"Notes"`), a bundle id or a path. Without `window` it is the app's front
  window; `window` is an id from `win.windows()` or part of a title.
- `await apps()` returns the running apps and their windows as text.
- When a window closes (a dialog that was answered), reading (`snapshot()`, `info()`, `screenshot()`)
  moves `win` to the app's front window with a notice, while actions (`click()`, `fill()`, etc.)
  refuse with `DESK_WINDOW_CLOSED` so stale refs or coordinates are never sent to another window.
- `await finish()` releases the screen for other tasks. One task at a time acts on the screen;
  while another holds it, actions fail with `DESK_BUSY` and say who holds it.

## Two ways to work in a window

### By elements: snapshot and selectors

`await win.snapshot()` returns the window as text: a head line (`Notes · window 412 "Notes" · 1100×700`),
then one line per element that the app exposes through accessibility:

```
@12 button "Save" [ShowMenu]
@13 textfield (Title) ="Shopping" focused
```

ref, role, `"title"`, `(description)`, `="value"`, `disabled`, `focused`, `[actions]`.
`snapshot({ changes: true })` returns only what differs from the snapshot before it;
`snapshot({ screenshot: true })` also saves a picture and names its file.

Element actions: `click()`, `dblclick()`, `hover()`, `focus()`, `fill()`, `type()`, `press()`,
`dragAndDrop()`, `scrollIntoView()`, `action()`. Reading and waiting: `find()`,
`waitForSelector()`, `waitForTimeout()`, `info()`, `title()`.

They take:

- a ref from the latest snapshot: `"@12"` or `"ref=12"`. It stays valid while its element exists.
- `text=Save` (contains, any case) or `text="Save"` (exact)
- `role=button[name="Save"]`, also written `loc=role:button[name='Save']`
- any of these followed by ` >> nth=N`

A selector must match exactly one element; when several match, the error lists them with their refs.

`fill(selector, value)` replaces an element's whole value through accessibility, without key
presses. `type(selector, text)` focuses the element and types at the keyboard.

### By sight: screenshot, mouse and keyboard

Some windows expose few or no elements (games, canvases, maps, some chat and cross-platform apps).
A snapshot of such a window says so and comes with a picture. On macOS, Miu Desk holds the system
Screen Recording permission needed for window/screen captures; running macOS `screencapture` directly
from a background daemon fails without Screen Recording permission.

```js
const path = await win.screenshot();           // a JPEG; or { path: "/absolute/file.jpg" }
await win.mouse.click(420, 260);               // x and y are pixels of that picture
await win.keyboard.type("hello");
await win.keyboard.press("Enter");
```

- `win.mouse`: `click(x, y, { button?, clickCount? })`, `dblclick(x, y)`, `move(x, y)`, `down()`,
  `up()`, `wheel(deltaX, deltaY)`. `down` and `up` act where `move` last put the pointer. `wheel`
  is in pixels; positive `deltaY` shows what is further down.
- `win.keyboard`: `type(text)`, `press(key, { count? })`. Keys are named as in a browser
  (`"Enter"`, `"Escape"`, `"ArrowDown"`, `"Meta+S"`, `"Meta+Shift+G"`); the Mac's own names
  (`"cmd+s"`, `"return"`) work too. Keys go to whatever has the focus in the window.
- A picture is looked at with an image-viewing tool. One pixel of it is one unit of `win.mouse`
  and of `width` and `height` in `win.info()`.

The two ways mix: a point `[x, y]` is accepted wherever `click()` and `dragAndDrop()` take a selector.

## The menu bar

`await win.menu("File > Export…")` presses a menu item. `await win.menu()` returns the menus and
`win.menu("File")` the items of one.

## Handing a window to the owner

```js
const { url } = await win.handOff("log in to the bank");
// … the owner does their part …
const { ownerOperated } = await win.takeBack("Done"); // optional message shown on open pages
```

`handOff()` brings the window to the front of the Mac's screen and returns a link. Opened in the
owner's browser, on any device and from anywhere, the link shows that window live and passes their
mouse, touch and typing to it. It can be opened again and again, on several devices at once, until
`takeBack()` (or the end of the task it was made for); handing off the same window again gives the
same link (`again: true`) and returns control to the owner. The page has a continuous control toggle
in the bottom dock (Return to agent ↔ Take over, localized to the browser's language) that switches
control back and forth without closing the link: what the owner does (opened it, operating, handed
control back, took control, idle for 2 minutes after operating, closed it) is told to the task
(config `handoff.event`). While the owner holds control, acting on the screen fails with
`DESK_OWNER_BUSY` (reading still works). `url` is `null` when no relay is configured. What the owner
types is not returned or logged. Any window of this Mac can be handed off, a browser's included. For an app that `app()`
refuses (a terminal, System Settings), `await handOff("Terminal", "run the sudo command")` gives its
window to the owner without the script seeing or operating it; `await takeBack(message?)` ends it.
`miu-desk handoff "ego lite" "log in"` and `miu-desk takeback [message]` do the same from the shell.

`await handOffScreen(reason, { front? })` (`miu-desk handoff --screen [--front <app>|--front-last] [reason]`)
gives the owner the whole main display: every app on it, pop-up windows, the Dock, the menu bar, and
system dialogs. `front` (an app name, or `true` / `--front-last` for the last window) brings that
window to the front first when it is open; if bringing it to the front fails, the whole-screen link
is still returned with `frontError` explaining why. Their input goes wherever they put it. Single-window
`handOff()` shows only that app's window rectangle, so system dialogs and other apps do not appear in it.

## Recording

```js
const rec = await record("screen");            // or an app name, or a Window from app()
// … what should be on the video …
const [file] = await stopRecording(rec.id);    // { path, seconds, bytes, … }
```

The video is an .mp4 with the sound the Mac plays (a window's recording: that app's sound; `audio: false` for none), written by the system while it runs; screenshots and actions go on as usual,
and a script may end while it records (`miu-desk record stop` ends it later). A window's recording
shows only that app's windows. Without `path` the file goes to the work folder. It stops by itself
after `minutes` (30). From the shell: `miu-desk record start <app|--screen> [file.mp4]`,
`miu-desk record stop [id]`, `miu-desk record list`. Recording is local-only: in remote mode (`MIU_DESK_URL` + `MIU_DESK_TOKEN`) it throws `DESK_REFUSED`.

## Remote mode

When `MIU_DESK_URL` and `MIU_DESK_TOKEN` are set, scripts run over an end-to-end encrypted (`e1.`)
control relay to the owner's computer without needing a local helper socket. Screenshots are
transferred inline and saved to the local path (images larger than 1.5 MB fail with
`DESK_NO_SCREENSHOT`). `handOff()` / `handOffScreen()` / `takeBack()` bridge to the remote computer;
`record()` and `handoff --stream` are local-only (`DESK_REFUSED`). Mutating actions are not
silently retried on `502`/`504`/timeout.

## What is refused

- Apps the owner has closed to agents (by default: terminals, password managers, System Settings,
  Keychain Access): `app()` fails and says so. They can still be handed to the owner: `handOff(name, reason)`.
- Typing or filling into a password field refuses by default (`DESK_PASSWORD_FIELD`). Only enter
  a password when the owner explicitly gives you the credential and asks you to fill it — pass
  `{ allowPassword: true }` to `fill()` / `type()` / `keyboard.type()` / `keyboard.press()`;
  otherwise hand the step to the owner with `handOff()`.
- Acting while another task holds the screen (`DESK_BUSY`), or while the owner holds control on the
  hand-off page (`DESK_OWNER_BUSY`; reading still works).

## Errors

A failed call throws a `DeskError`; an uncaught one ends the script and prints `CODE: message`.
The message says what the situation is and what can be done. Codes: `DESK_NOT_FOUND`,
`DESK_AMBIGUOUS`, `DESK_NOT_ACTIONABLE`, `DESK_WAIT_TIMEOUT`, `DESK_NO_WINDOW`, `DESK_WINDOW_CLOSED`, `DESK_NO_TREE`,
`DESK_NO_SCREENSHOT`, `DESK_BUSY`, `DESK_OWNER_BUSY`, `DESK_OFF_LIMITS`, `DESK_PASSWORD_FIELD`,
`DESK_BAD_SELECTOR`, `DESK_BAD_REQUEST`, `DESK_SCRIPT_TIMEOUT`, `DESK_TIMEOUT`, `DESK_REFUSED`,
`DESK_OFFLINE`, `DESK_UNAUTHORIZED`, `DESK_UNREACHABLE`,
`DESK_NOT_RUNNING`, `DESK_FAILED` (anything else the helper itself refused, in its words).
