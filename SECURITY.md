# Security

Miu Desk reads the screen of a Mac and sends it clicks and keys. Please treat problems in it
seriously, and report them privately.

## Reporting

Write to jin@miulab.ai, or use GitHub's "Report a vulnerability" on this repository (Security tab). Please do not open a public
issue for a vulnerability. You will get an answer within a few days.

## What the design promises

- Apps on the closed list (terminals, password managers, Keychain Access, System Settings by
  default) are not operated for an agent.
- An agent's typing into a password field is refused.
- A hand-off link shows one window, works in the first browser that opens it, and ends after 15
  minutes, on "done", or when the agent takes the window back.
- Pictures and input on a hand-off are sealed with a key the relay never receives.
- What the owner types during a hand-off is not logged and not returned to the agent.

A report that breaks one of these is exactly what we want to hear.

## Known limits

The README's "Limits, said plainly" section lists them. The main one: this is not a security
boundary against a hostile process that already runs as your user.
