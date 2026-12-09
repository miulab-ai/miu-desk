# Contributing

Thanks for looking. A few things to know before you send a change.

1. **Read the principles first.** [Design principles](https://github.com/miulab-ai/miu-harness/blob/main/docs/principles.md)
   (in Chinese) say what belongs here and what does not. Most changes that get turned down break
   one of them: a rule added to a prompt where a tool should have been fixed, a policy made into
   a config option, a keyword check where the agent should decide.
2. **One change, one thing.** Small pull requests get read sooner.
3. **Tests run offline.** `npm test` must pass with no network, no keys and no real accounts. Test
   what the agent or a person would see, not how the code is laid out inside.
4. **No real data.** No names, addresses, account ids or chat text from real people, in code,
   tests, docs or commit messages.

For a bug, say what you did, what you expected, and what happened, with the app and the macOS
version. Remove anything private from a snapshot before pasting it.

By contributing you agree that your work is licensed under Apache-2.0.
