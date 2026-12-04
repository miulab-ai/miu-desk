# miu-use

Operate apps on this Mac, the owner's Android phone and browser tabs. You write a short JavaScript script; it runs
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

- Binding a target (`use.app(name)`, `use.phone(package)`, `use.tab(url)`) prints its screen: one
  line per element. On the Mac and the phone every line starts with a ref; on a web page the
  elements that can be acted on do.
- Every action prints a receipt: `> click @12 button "Save" — accessibility press`.
- When the script ends, the screen after its last action is printed.
- A Mac window or a web page that was printed before comes back as a diff: `+` new, `~` changed, `-` gone, or
  `(no change since your last snapshot)`. `snapshot({ full: true })` prints all of it.
- Reading waits for the screen to settle.

## Targets

| | Mac app | Phone | Browser tab |
|---|---|---|---|
| bind | `use.app("Notes")`, by name, bundle id or path; `{ window: id or "title" }` for another window | `use.phone("com.tencent.mm")`, or `use.phone()` for what is in front | `use.tab("https://…")` loads a URL; `use.tab()` binds the task's current tab as it is; `{ new: true }` opens another tab; `{ page: "p2" }` binds that one |
| list | `use.apps()` | `use.phoneApps("word")` | `tab.tabs()` |

`use.status()` says which devices are reachable.

Tabs live in the owner's browser (ego lite), signed in to what the owner is signed in to. A task's
tabs are kept in a group of their own, apart from the owner's.

## Naming an element

- `"@12"` (phone: `"@e5"`): the ref at the start of a line in the latest printout.
- `'text=Save'` contains, `'text="Save"'` exact.
- `'role=button[name="Save"]'`. Roles are the second word of a line: `button`, `textfield`, `checkbox`,
  `menuitem`, `link`, …
- add `' >> nth=1'` when several match (the error lists them with their refs).
- `[x, y]`: a point in the screenshot, for what the element list does not show.
- On a web page also a CSS selector (`'#login button'`) or `'xpath=…'`. There, `role=` matches an
  element's own name or, when it has none, the text inside it.

On the Mac and on a web page a ref stays valid for as long as its element exists. On the phone refs
belong to the latest screen only.

## Actions (every kind of target)

```js
await t.snapshot()                    // the screen as text; { full: true } all of it, not a diff; { shot: true } adds a picture
await t.screenshot()                  // a picture only, saved to a file; look at it with your image tool
await t.click(target)                 // Mac, tab: { right: true }, { count: 2 }   phone: { long: true }
await t.type("text", { into: target })  // without `into`: at the keyboard focus
await t.key("return")                 // Mac, tab: "cmd+s", "escape", "down", { count: 3 }   phone: "back", "enter", "home"
await t.scroll("down")                // shows what is further down; Mac, tab: { at: target, amount: 10 }
await t.drag([x1, y1], [x2, y2])
await t.wait(target)                  // until it appears; { gone: true } until it goes; { timeout: ms }
await t.find(target)                  // the matching lines, without acting
await t.handOff("why")                // give this step to the owner; then takeBack()
```

Mac and tab: `setValue(target, "text")` replaces a field's content.

Mac only: `menu("File > Export…")` presses a menu-bar item and `menu("File")` lists one;
`action(target, "ShowMenu")` runs an action an element lists in `[brackets]` (`"ScrollToVisible"`
is accepted where an app offers it and is not listed); `windows()`.

Tab only: `goto(url)`, `back()`, `reload()`; `eval("document.title")` runs JavaScript in the page
and prints its result, and the page is not printed after it; `use.tab({ quiet: true })` binds the
tab without printing the page; `text()` prints the page's visible text; `snapshot({ page: true })` reads the
whole document instead of what is in view; `upload(target, ["/abs/path"])`;
`download(target)` clicks what starts a download, saves the file and prints its path, and
`download("https://…")` fetches a URL with the page's cookies (same site as the page, or one that
allows it); `{ to: "/abs/dir or file" }`; `dialog("accept")` or
`dialog("dismiss")` answers a JavaScript dialog; `tabs()`; `close()`; `drag(target, target)`.

Phone only: `launch(package)`, `open(url)`, `script(js)` (several steps on the phone in one request),
`notes(name)` (what agents have learned about an app on this phone).

`use.finish()` releases the devices for other tasks and closes the task's tabs.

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

## How a browser tab is operated

- Clicks, keys and scrolling are real input events in the browser. A receipt that a click opened a
  new tab names it (`p2`); one that the page shows a dialog quotes it.
- A snapshot shows what is in view; a line at its end says when there is more below.
- The owner can also take a task's tabs over in the browser itself; `takeBack()` resumes them.

## Handing a step to the owner

`handOff(reason)` gives the target to the owner; nothing acts on it until `takeBack()`.
Where the owner has set up hand-off links, `handOff` also prints a link: opened in any browser, it
shows that window (or that web page) and passes the owner's clicks and typing on to it. The link
works in one browser, for 15 minutes or until `takeBack()`. `takeBack()` says whether the owner
pressed "done" on that page. What the owner types there is not shown to you.

## What is refused

- Typing or setting a value in a password field. `handOff(reason)` puts the window (on the phone: the
  app; in the browser: the task's tabs) in front of the owner; `takeBack()` resumes.
- Apps the owner has not opened to agents: by default terminals, password managers, Keychain Access
  and System Settings.
- A device another task is using: the error says who has it.
