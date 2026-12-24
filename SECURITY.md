# Security

Miu Desk reads the screen of a Mac and sends it clicks and keys. Please treat problems in it
seriously, and report them privately.

## Reporting

Write to jin@miulab.ai, or use GitHub's "Report a vulnerability" on this repository (Security tab). Please do not open a public
issue for a vulnerability. You will get an answer within a few days.

## What the design promises

- Apps on the closed list (terminals, password managers, Keychain Access, System Settings by
  default) are not operated or window-recorded for an agent (`DESK_OFF_LIMITS`).
- An agent's typing or filling into a password field (`AXRole` or `AXSubrole` `AXSecureTextField`)
  is refused by default (`DESK_PASSWORD_FIELD`), and password field values are masked in snapshots.
  Only when the owner explicitly provides a credential and authorizes entering it may an agent pass
  `{ allowPassword: true }` (with the value redacted as `***` in action receipts); otherwise the
  step is handed to the owner via `handOff()`.
- A hand-off link exposes only what was handed off (one window, the whole main display when
  `--screen` is used, or an explicitly attached `--stream` source), allows up to 8 concurrent
  viewers, and closes after at most 12 hours or as soon as the agent calls `takeBack()`. Control
  switches continuously between owner and agent (with agent actions refused as `DESK_OWNER_BUSY`
  while the owner holds control, automatic return after 2 minutes of inactivity following owner
  input, or fallback return on page close).
- Pictures, relayed media, signaling, and input on a hand-off are end-to-end encrypted (AES-256-GCM)
  with a key kept only on the Mac and in the URL `#k=` fragment, which browsers never send to the
  relay; direct WebRTC media is encrypted peer-to-peer.
- What the owner types during a hand-off is not logged and not returned to the agent.
- The local signing keychain and hand-off state files are created with `0600` permissions.

Whoever holds the full link (including `#k=`) can view and operate the handed-off screen until it
ends — treat the link like a live remote-control token and share it only over a private channel.

A report that breaks one of these promises is exactly what we want to hear.

## Known limits

The README's "Limits, said plainly" section lists them. The main one: this is not a security
boundary against a hostile process that already runs as your user.
