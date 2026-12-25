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
- **Private**: only your own devices can unlock the stream, and only your passkeys get in. No account, and nothing of
  ours in the middle.

The keyboard comes with layouts for Hollow Knight, Silksong, both Switch Zeldas, Mario Kart 8 Deluxe, Super Mario
Odyssey, Smash, Splatoon 3, Pokémon Scarlet and Violet, and Animal Crossing. Each one works with W A S D or the arrow
keys. Pick a game in the bar; click a key in the Controls panel to change it, or add layouts of your own. Your changes
stay in that browser. On a phone, the game you pick also puts its own words on the buttons.

## Install

The Mac needs macOS 13.5 or newer. Give its Terminal this:

```
curl -fsSL https://faarisaahmed.github.io/farplay/install.sh | bash
```

A Setup page comes up in your browser and takes it step by step from there: capture card, Raspberry Pi, phone. Then open **https://faarisaahmed.github.io/farplay** on your phone and press Play.

## What's here

| Path | What |
|---|---|
| `host/app/` | The Mac app (Swift): menu bar, capture card video and sound (AVFoundation), H.264 and Opus encoding |
| `host/node/` | The host the app runs: sign-in, WebRTC, the Setup page, and the link to Farplay Pad |
| `site/` | The website (GitHub Pages, faarisaahmed.github.io/farplay): the front page, sign-in and the game viewer |
| `pad/` | Farplay Pad, the Raspberry Pi side (Python, NXBT) |
| `relay/` | The relay Worker (farplay.helloimthesigma.workers.dev): for networks that block direct connections, and a second copy of the website |
| `docs/` | `PROTOCOL.md` (Mac ⇄ viewer), `PAD-PROTOCOL.md` (Mac ⇄ Pi), `DEVELOPMENT.md` |

Licensed under [Apache 2.0](LICENSE); [THIRD_PARTY.md](THIRD_PARTY.md) credits the work Farplay builds on.
