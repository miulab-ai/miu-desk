# Hand-off links & Harness Broker

Miu Desk lets an agent hand a Mac window, the whole Mac display, or a USB-streamed screen to its
owner as an end-to-end encrypted web link. Opened on a phone or any browser, the link streams the
screen live and sends the owner's mouse, touch, and keyboard input back.

## Hand-off modes

| Mode | CLI | Script API | What the owner sees |
| --- | --- | --- | --- |
| Whole screen (recommended when pop-ups or system dialogs may appear) | `miu-desk handoff --screen [--front <app>\|--front-last] [reason]` | `await handOffScreen(reason, { front? })` | The whole main display (every app, pop-up window, Dock, menu bar, system dialog). `--front` raises the named app first if open. |
| Single window | `miu-desk handoff <app> [reason]` or `miu-desk handoff --last [reason]` | `await win.handOff(reason)` or `await handOff(name, reason)` | That app's window rectangle only (including its own sheets and menus, no other apps or system dialogs). Works even for denied apps (`Terminal`, `System Settings`) without opening them to the script. |
| External video stream (e.g. Android phone via [Miu Bridge](https://github.com/miulab-ai/miu-bridge)) | `miu-desk handoff --stream 127.0.0.1:<port> [name] [reason]` | — | The streamed screen (H.264 video + optional Opus audio). On touch screens one finger acts directly on the phone and a Back button appears. |

Ending a hand-off: `miu-desk takeback [message]` or `await takeBack()` closes every open viewer tab
and returns `{ ownerOperated, hadLink }`.

## Continuous control (`Return to agent` ↔ `Take over`)

A link stays alive for the duration of the task (up to 12 hours), can be reopened freely, and
supports up to 8 simultaneous viewers across devices. Re-handing off the same screen returns the
same link (`again: true`) and transfers control back to the owner without reloading open tabs.

- **Owner in control:** The bottom dock shows **Return to agent** (localized to the browser's
  language). Agent write actions (`click`, `type`, `fill`, `press`, `drag`, menu clicks) fail with
  `DESK_OWNER_BUSY`; reading (`snapshot`, `screenshot`, `info`) continues to work.
- **Agent in control:** Clicking **Return to agent** notifies the task immediately without closing
  the page. The owner can keep watching live (pinch-to-zoom still works; stray clicks are ignored)
  and click **Take over** at any time to step back in.
- **Automatic fallbacks:**
  - **Post-operation idle (2 minutes):** If the owner operates the screen and then stops for 2
    minutes without clicking **Return to agent**, control returns to the agent automatically while
    keeping the page open. Never fires if the owner has not operated yet.
  - **Page close:** Closing the tab (`pagehide`) triggers a fallback return after 5 seconds (short
    grace for manual reloads). Unannounced disconnects (such as switching apps on mobile to fetch a
    2FA code) wait 2 minutes before falling back. Closing a tab after already returning control does
    not emit a duplicate event.

## Transport & encryption

- **End-to-end encryption:** A random 256-bit key lives only on the Mac and in the URL `#k=`
  fragment, which browsers never send to servers. Everything crossing the relay (signaling, frames,
  relayed media, and owner input) is sealed with AES-256-GCM.
- **Direct WebRTC first:** When `node-datachannel` is installed (`npm install`), the Mac and the
  browser negotiate a direct WebRTC connection through the relay using `handoff.stun`. Mac screens
  stream hardware-encoded H.264 video (`ScreenCaptureKit` + `VideoToolbox`) with input over a data
  channel.
- **Relay fallback:** When direct connectivity is unavailable, Mac screens fall back to adaptive
  JPEG delta patches (only changed rectangles), and streamed screens decode relayed H.264/Opus in
  the browser via WebCodecs. Append `&relay=1` to the URL fragment to test the relay path explicitly.
- **Privacy of input:** What the owner types goes straight to the screen as key events; it is never
  printed, logged, or returned to the agent, and password fields do not refuse the owner.

## Event hook (`handoff.event`)

Configure `handoff` in `~/.miu-desk/config.json` (or `$MIU_DESK_HOME/config.json`):

```json
{
  "handoff": {
    "relay": "https://relay.example.com",
    "stun": ["stun:stun.cloudflare.com:3478"],
    "event": "my-harness-notify \"$MIU_DESK_HOLDER\" \"$MIU_DESK_EVENT\" \"$MIU_DESK_TEXT\""
  }
}
```

When the owner interacts with the page, the host runs `handoff.event` with three environment
variables: `MIU_DESK_HOLDER`, `MIU_DESK_EVENT`, and `MIU_DESK_TEXT`.

| `MIU_DESK_EVENT` | When it fires |
| --- | --- |
| `opened` | First time any browser opens the link |
| `operating` | First time the owner clicks, scrolls, or types |
| `return` | Owner clicks **Return to agent** |
| `takeover` | Owner clicks **Take over** while the agent has control |
| `idle` | Owner operated and then stayed inactive for 2 minutes (control auto-returned) |
| `closed` | Last viewer closed the page while the owner still held control |
| `viewers` | A second (or additional) browser opens the same link concurrently |

Environment overrides: `MIU_DESK_RELAY`, `MIU_DESK_RELAY_LINK`, `MIU_DESK_HANDOFF_EVENT`,
`MIU_DESK_STREAM_WAKE`.

## Harness screen broker (`MIU_DESK_BROKER`)

On its own, Miu Desk allows any caller to act immediately. A multi-task harness can serialize access
to the screen by setting `MIU_DESK_BROKER` to a Unix socket that answers one JSON line per
connection:

```json
{ "op": "lease",   "device": "screen", "holder": "task-1" }
-> { "ok": true } | { "ok": false, "error": "screen is held by task-2", "code": "busy" }

{ "op": "release", "device": "screen", "holder": "task-1" }
-> { "ok": true }
```

When the broker refuses with `busy`, Miu Desk throws `DESK_BUSY` with the broker's message.
`miu-desk done` (`await finish()`) releases the lease, ends any active hand-off for that holder, and
clears its cached snapshots.
