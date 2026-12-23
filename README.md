# Farplay

Farplay lets you play your docked Nintendo Switch from your phone or laptop, from the next room or from across the
country. Works with Nintendo Switch and Nintendo Switch 2 (the Switch 2 controller is still being
tested). Farplay is not affiliated with Nintendo.

- **Picture and sound**: the Switch's dock HDMI goes into a USB capture card (one with the MS2130 chip, about $20)
  plugged into your Mac. Farplay streams it at up to 1080p and 60 frames a second, with very little delay. If the Mac
  lives in another room, the card can plug into the Raspberry Pi instead.
- **Controls**: play with your phone's touchscreen, a Bluetooth or USB controller connected to your phone or laptop,
  or a keyboard. They go to your Mac, then to a Raspberry Pi (3, 4, 5 or Zero 2 W) that pretends to be a Pro
  Controller over Bluetooth ([Farplay Pad](pad/README.md)).
- **Private**: end-to-end encrypted between your own devices, signed in with passkeys. No account, no server of ours
  in the middle.

## Install

On your Mac (macOS 13.5 or later), in Terminal:

```
curl -fsSL https://faarisaahmed.github.io/farplay/install.sh | bash
```

Farplay opens its Setup page and walks you through the rest: the capture card, the Raspberry Pi, and pairing your
phone. Then open **https://faarisaahmed.github.io/farplay** on your phone and press Play.

## What's here

| Path | What |
|---|---|
| `host/app/` | The Mac app (Swift): menu bar, capture card video and sound (AVFoundation), H.264 and Opus encoding |
| `host/node/` | The host the app runs: sign-in, WebRTC, the Setup page, and the link to Farplay Pad |
| `site/` | The website (GitHub Pages, faarisaahmed.github.io/farplay): the front page, sign-in and the game viewer |
| `pad/` | Farplay Pad, the Raspberry Pi side (Python, NXBT) |
| `relay/` | The relay Worker (farplay.helloimthesigma.workers.dev): for networks that block direct connections, and a second copy of the website |
| `docs/` | `PROTOCOL.md` (Mac ⇄ viewer), `PAD-PROTOCOL.md` (Mac ⇄ Pi), `DEVELOPMENT.md` |

Free and open source under the Apache License 2.0.
