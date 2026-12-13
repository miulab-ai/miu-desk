# Contributing

Thanks for looking. A few things to know before you send a change.

1. **Design principles.** Keep changes aligned with how Miu Desk is built:
   - Give atomic capabilities and clear facts; do not add workflow coaching into prompts or manuals.
   - When something breaks, fix the tool instead of working around it with rules or silent fallbacks.
   - Keep configuration minimal; avoid turning decisions an agent can make into config switches.
   - Keep the browser-automation vocabulary (`click`, `fill`, `press`, selectors) instead of inventing new names.
   - Manuals state facts and consequences, not dated trial notes.
2. **One change, one thing.** Small pull requests get read sooner.
3. **Tests run offline.** `npm test` must pass with no network, no keys and no real accounts. Test
   what the agent or a person would see, not how the code is laid out inside.
4. **No real data.** No names, addresses, account ids or chat text from real people, in code,
   tests, docs or commit messages.

For a bug, say what you did, what you expected, and what happened, with the app and the macOS
version. Remove anything private from a snapshot before pasting it.

By contributing you agree that your work is licensed under Apache-2.0.
