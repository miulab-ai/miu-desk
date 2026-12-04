# miu-use

Operate apps on this Mac and on the owner's Android phone. You write a short JavaScript script; it runs
against one object, `use`, and prints what the screen shows as text.

```bash
miu-use nodejs <<'EOF'
const app = await use.app("Notes")          // binds a window and prints it
await app.click('text=New Note')
await app.type("buy milk")
EOF
```

Scripts are separate runs: nothing in JavaScript survives from one to the next, so bind the target again
at the top of each (`use.app(...)` is cheap). The apps themselves stay as you left them.

## What a script prints

- Binding a target (`use.app(name)`, `use.phone(package)`) prints its screen: one line per element,
  each starting with a ref.
- Every action prints a receipt: `> click @12 button "Save" — accessibility press`.
- When the script ends, the screen after its last action is printed.
- A Mac window that was printed before comes back as a diff: `+` new, `~` changed, `-` gone, or
  `(no change since your last snapshot)`. `snapshot({ full: true })` prints all of it.
- Reading waits for the screen to settle.

## Targets

| | Mac app | Phone |
|---|---|---|
| bind | `use.app("Notes")`, by name, bundle id or path; `{ window: id or "title" }` for another window | `use.phone("com.tencent.mm")`, or `use.phone()` for what is in front |
| list | `use.apps()` | `use.phoneApps("word")` |

`use.status()` says which devices are reachable. Browser tabs are not covered.

## Naming an element

- `"@12"` (phone: `"@e5"`): the ref at the start of a line in the latest printout.
- `'text=Save'` contains, `'text="Save"'` exact.
- `'role=button[name="Save"]'`. Roles are the second word of a line: `button`, `textfield`, `checkbox`,
  `menuitem`, `link`, …
- add `' >> nth=1'` when several match (the error lists them with their refs).
- `[x, y]`: a point in the screenshot, for what the element list does not show.

On the Mac a ref stays valid for as long as its element exists. On the phone refs belong to the latest
screen only.

## Actions (both kinds of target)

```js
await t.snapshot()                    // the screen as text; { full: true } the whole tree; { shot: true } adds a picture
await t.screenshot()                  // a picture only, saved to a file; look at it with your image tool
await t.click(target)                 // Mac: { right: true }, { count: 2 }   phone: { long: true }
await t.type("text", { into: target })  // without `into`: at the keyboard focus
await t.key("return")                 // Mac: "cmd+s", "escape", "down", { count: 3 }   phone: "back", "enter", "home"
await t.scroll("down")                // shows what is further down; Mac: { at: target, amount: 10 }
await t.drag([x1, y1], [x2, y2])
await t.wait(target)                  // until it appears; { gone: true } until it goes; { timeout: ms }
await t.find(target)                  // the matching lines, without acting
await t.handOff("why")                // give this step to the owner; then takeBack()
```

Mac only: `setValue(target, "text")` replaces a field's content without the keyboard; `menu("File > Export…")` presses a menu-bar item and `menu("File")` lists
one; `action(target, "ShowMenu")` runs an action an element lists in `[brackets]`; `windows()`.

Phone only: `launch(package)`, `open(url)`, `script(js)` (several steps on the phone in one request),
`notes(name)` (what agents have learned about an app on this phone).

`use.finish()` releases the devices for other tasks.

## How the Mac is operated

- An element that supports it is pressed through the accessibility interface: no pointer, no focus,
  the window can be behind others. Otherwise the pointer and keyboard are used and the window is
  brought to the front. The receipt says which.
- A receipt is what was sent; the printout after it is what happened.
- `type` goes through the app's own input handling (an app may autocorrect or capitalize);
  `setValue` writes exactly the text given.
- When the bound window closes, the target moves to the app's front window and says so.
- Some windows expose few or no elements (games, canvases, some cross-platform apps);
  `screenshot()` and `[x, y]` work there.

## What is refused

- Typing or setting a value in a password field. `handOff(reason)` puts the window (on the phone: the
  app) in front of the owner; `takeBack()` resumes.
- Apps the owner has not opened to agents: by default terminals, password managers, Keychain Access
  and System Settings.
- A device another task is using: the error says who has it.
