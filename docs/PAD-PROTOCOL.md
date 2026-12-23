# Farplay Pad protocol (Mac ↔ Raspberry Pi)

Farplay Pad is the small program on a Raspberry Pi that pretends to be a Nintendo Switch Pro Controller over
Bluetooth (with [NXBT](https://github.com/Brikwerk/nxbt)). The Mac running Farplay sends it the viewer's controller
state over the home network; the Pad presses those buttons on the Switch.

The controller side is UDP on port **47811**, one datagram per message, both directions. All numbers are big-endian. A
capture card plugged into the Pi has its own connection, TCP on the same port number: see
[The capture card on the Pi](#the-capture-card-on-the-pi).

## The key

When the owner sets up a Pad, the Mac makes a random 32-byte **pad key** and shows an install command with it
(base64url, 43 characters). The Pi saves it (`/etc/farplay-pad/key`, mode 0600). Every datagram is authenticated
with it; anything that fails the check is dropped silently.

`keyId` = the first 4 bytes of SHA-256(key). It lets a Pad ignore Macs that aren't its own without computing an HMAC.

## Datagram layout

```
offset size  field
0      4     magic  "FPAD" (0x46 0x50 0x41 0x44)
4      1     version  1
5      1     type
6      4     keyId
10     8     time   sender's clock, milliseconds since 1970 (uint64)
18     n     body   (depends on type)
18+n   16    tag    HMAC-SHA256(key, bytes 0 .. 18+n-1), first 16 bytes
```

The receiver checks magic, version, keyId, length, then the tag (constant-time). Then **freshness**: `time` must be
within ±5000 ms of the receiver's own clock and strictly greater than the last accepted `time` from that peer for that
**type**, tracked per key (not per address: a replay must not get through by changing its source port). Senders
stamp each datagram `max(now, last time of that type + 1)`, so two sent in the same millisecond both count. Both
machines keep NTP time, so 5 s is plenty. A datagram of an unknown type, or of a type that doesn't go that way (a
`status` arriving at the Pad), is dropped.

## Types

| type | name     | direction  | body |
|------|----------|------------|------|
| 1    | `find`   | Mac → Pad  | empty. Sent to the broadcast address 255.255.255.255:47811 (and to the last known Pad address) every 2 s while no Pad is known, and every 2 s to the known Pad as a keep-alive. |
| 2    | `status` | Pad → Mac  | UTF-8 JSON (≤ 1000 bytes), sent to the source address/port of every `find` and `command`, of a `state` from an address it hasn't heard from before, and at once when it changes (at most every 250 ms). |
| 3    | `state`  | Mac → Pad  | 13 bytes: controller state (below). Sent at least every 100 ms while a viewer is playing, and at once on every change. |
| 4    | `command`| Mac → Pad  | UTF-8 JSON (≤ 1000 bytes): `{"c":"pair"}` (start pairing: the Switch must be on *Controllers → Change Grip/Order*), `{"c":"forget"}` (forget the paired Switch). The Pad answers with a `status`. |

### `state` body (13 bytes)

```
offset size field
0      4    buttons  bitmask (uint32), bit numbers below
4      2    lx       left stick X,  int16, -32767 (full left) .. 32767 (full right)
6      2    ly       left stick Y,  int16, -32767 (full down) .. 32767 (full up)
8      2    rx       right stick X, same
10     2    ry       right stick Y, same
12     1    flags    bit 0: "release all": the viewer left or the stream ended; the Pad lets go of everything.
```

Button bits: 0 A, 1 B, 2 X, 3 Y, 4 L, 5 R, 6 ZL, 7 ZR, 8 MINUS, 9 PLUS, 10 HOME, 11 CAPTURE, 12 L-stick press,
13 R-stick press, 14 D-pad up, 15 D-pad down, 16 D-pad left, 17 D-pad right. Other bits are ignored.

Sticks: the Pad scales to NXBT's -100..100 (`round(v * 100 / 32767)`), clamped.

**Safety:** if no valid `state` arrives for 500 ms, the Pad releases every button and centres both sticks (a dropped
connection must never leave a button held down).

### `status` body (JSON)

```json
{
  "v": 1,
  "name": "farplay-pad",          // the Pi's hostname
  "pad": "0.1.0",                 // Farplay Pad version
  "switch": "connected",          // "connected" | "connecting" | "pairing" | "unpaired" | "error"
  "paired": true,                 // a Switch is remembered (NXBT reconnect address)
  "error": null,                  // short text when switch == "error" (e.g. "Bluetooth is off")
  "card": {                       // a capture card on this Pi's USB, or null (Pad 0.2.0 and later)
    "name": "USB3.0 Video",
    "guess": true,                // it looks like a capture card, not a webcam
    "port": 47811                 // TCP port of the service that sends its picture
  }
}
```

## The capture card on the Pi

The card can plug into the Pi instead of the Mac, so the Mac can be in another room. A second service on the Pi
(`farplay-card`, `pad/farplay_pad/cardserver.py`) reads the card and sends its picture and sound to the Mac, which
encodes them for the viewer just as it does for a card of its own (`host/app/Sources/FarplayMedia/PiCard.swift`).

The Mac connects by TCP. Both ends prove they hold the pad key, then everything is sealed.

```
Mac → Pi   "FPCV" · u8 version 1 · keyId (4) · nonceM (32 random bytes)
Pi → Mac   "FPCV" · u8 version 1 · nonceP (32 random bytes) · proof("pi")
Mac → Pi   proof("mac"), then records

proof(side)  = HMAC-SHA256(key, "farplay card proof " ‖ side ‖ 0x00 ‖ nonceM ‖ nonceP)
seal key(side) = HMAC-SHA256(key, "farplay card key " ‖ side ‖ 0x00 ‖ nonceM ‖ nonceP)     side = the sender
```

A record is a `u32` length, then that many bytes of ChaCha20-Poly1305: a `u8` type and the payload, under the sender's
seal key. The nonce is four zero bytes and a `u64` that counts the sender's records from 0. Any record that doesn't open
ends the connection.

| Type | Direction | Payload |
|---|---|---|
| 1 `start` | Mac → Pi | JSON `{"audio": true}`. The first record |
| 2 `ping` | Mac → Pi | Empty, every second. After 5 s of silence the Pi lets the card go |
| 1 `info` | Pi → Mac | JSON `{v, name, width, height, fps, sound}`: before the first picture, and again when the size changes |
| 2 `video` | Pi → Mac | One JPEG picture, as the card made it (missing Huffman tables put in) |
| 3 `audio` | Pi → Mac | 16-bit little-endian stereo at 48 kHz, 10 ms at a time |
| 4 `error` | Pi → Mac | JSON `{code, message}`, `code` being `no-card` or `failed`; the Pi then hangs up |
| 5 `idle` | Pi → Mac | Empty, when there was nothing else to send for a second |

Only the newest picture waits to be sent: a slow network means fewer pictures, never older ones. If fewer than three
quarters get through for about 6 s, the Pi switches the card to a smaller size (1080p60, 720p60, 720p30, as far as the
card has them) until the next connection. One Mac is served at a time; a newer connection that proves the key takes over.

## Test vectors

`pad/test/vectors.json` holds datagrams built from a fixed key and time, so the Mac side (Node) and the Pad (Python)
can each check they build and accept exactly the same bytes.
