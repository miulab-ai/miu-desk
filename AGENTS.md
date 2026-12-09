# For agents working on this code

Miu Desk lets an agent operate the apps of a Mac with short scripts, and hands a window to its
owner as a link. If you want to **use** it, run `miu-desk skill` and read that instead.

## Working here

- `src/` is Node 22 with no required dependencies. `desk/MiuDesk.swift` is the one process that
  holds the macOS grants; `desk/install.sh` builds and signs it.
- `npm test` runs against a pretend helper and a pretend broker. It needs no grants and touches no
  real app.
- Public macOS APIs only.
- The script API keeps the shape of browser automation (`click`, `fill`, `press`, the selector
  spellings). Do not invent a new name where that vocabulary has one.
- A refusal says why and what to do instead. Nothing falls back silently.
- `src/skill.md` is what an agent reads to use this. When behavior changes, change it there too.
- No real names, addresses or account ids anywhere, tests and commit messages included.
