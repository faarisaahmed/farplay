# Farplay protocol (Mac ⇄ viewer)

How the pieces of Farplay talk to each other. The pieces:

| Piece | Where | Does |
|---|---|---|
| Website | `site/`, published at `https://faarisaahmed.github.io/farplay/` | Sign-in and the game viewer |
| Mac app | `host/app/` (Swift) | Reads the capture card, encodes H.264 video and Opus sound, owns the menu bar and the login item |
| Host | `host/node/` (Node.js; the app launches it) | Meeting the viewer, the WebRTC connection, checking sign-ins, the Setup page, talking to Farplay Pad |
| Farplay Pad | `pad/` (on a Raspberry Pi) | Presses the buttons on the Switch; its own protocol is in [PAD-PROTOCOL.md](PAD-PROTOCOL.md) |

The protocol version is `PROTO` in `site/js/shared/proto.js`, currently **1**. Everything in `site/js/shared/` runs
on both sides, in the browser and in Node 22 or later, so it has to stay plain ES modules.

## Identities and secrets

Each Mac has:

| Item | What it is | Kept in | Used for |
|---|---|---|---|
| `hostId` | 16 bytes, random | `config.json` | Says which Mac; the host topic is a hash of it |
| `sigKey` | 32 bytes, random | the secrets | The key that seals the host topic, where passkey sign-ins and pairings meet |
| `macName` | like `harbor-3907-kazoo` | `config.json` | A name people can read, and the backup sign-in's username. Farplay makes one up (`MAC_NAME_RE`); the owner may pick one in Setup instead (`CUSTOM_MAC_NAME_RE`: 4 to 40 lowercase letters and digits, single hyphens between them), which Setup advises against |
| TOTP secret | 20 bytes, random | the secrets | 6-digit authenticator codes: RFC 6238, SHA-1, 30-second steps |
| OPAQUE server setup | string from the library | the secrets | The server half of the backup password |
| OPAQUE registration record | string from the library | `config.json` | Lets the Mac check the backup password without knowing it |
| Devices | one entry for each paired passkey | `config.json` | The credential's id, its public key in COSE form, signature counter, transports, label, RP ID and dates |

`config.json` sits in `$FARPLAY_HOME`, which is `~/Library/Application Support/Farplay/` unless a test changes it,
with mode 0600. "The secrets" means one login Keychain item (generic password, service
`io.github.faarisaahmed.farplay`, account `secrets`) whose value is the JSON `{sigKey, totpSecret, opaqueServerSetup}`,
bytes as base64url. Tests use `$FARPLAY_HOME/secrets.json` instead by setting `FARPLAY_SECRETS=file`.

**The Mac's certificate.** Each Mac makes one DTLS certificate (`secrets.dtls`) the first time it needs it and keeps
it until **Start over**. Every WebRTC connection from that Mac uses it. Cut the certificate's SHA-256 fingerprint to
16 bytes and you have the Mac's **pin**.

**What a passkey carries.** Passkeys for a Mac all get the user handle `hostId ‖ sigKey ‖ pin`: 64 bytes in total, the
longest WebAuthn allows. Passkeys from Farplay 0.1 have the older 48-byte `hostId ‖ sigKey`, and the Mac still takes
those. Since passkeys sync between a person's devices, any of them can find the Mac from the handle alone, and the pin
lets it check it found the right one: the viewer drops offers whose certificate doesn't match. So whoever else has
`sigKey` (say, from an old pairing link or a removed device) still can't pretend to be the Mac.

## Rendezvous

The viewer and the Mac find each other through public MQTT brokers, using every broker in `BROKERS` at once. They
speak MQTT 3.1.1 with QoS 0, carried over `wss://`. When a broker wants a login, even a public one, it is written into
the URL; `wss://public:public@public.cloud.shiftr.io/` is one. Farplay strips it from the WebSocket address and sends
it in the MQTT CONNECT packet instead. Because that broker answers on port 443, it gets through on networks that pass
nothing but normal browsing.

**Topics** (`site/js/shared/rendezvous.js`). `H(label, bytes)` below means the first 22 characters of
`b64url(SHA-256(label ‖ bytes))`.

| Topic | Name | Carries | Listened to |
|---|---|---|---|
| host | `farplay/v1/h/<H("farplay topic v1", hostId)>` | Passkey sign-in and pairing | Always |
| name | `farplay/v1/n/<H("farplay name v1", utf8(normalized macName))>` | Backup sign-in | While the backup password is switched on |
| guest | `farplay/v1/g/<H("farplay guest v1", guestId)>` | Spectators | While a spectator link is live |
| reply | `<topic>/<sid>` | The Mac's answers | By the viewer, from before its hello |

**Sealing.** Every MQTT payload is the JSON `{"v":1,"i":<12-byte IV, b64url>,"c":<AES-GCM ciphertext, b64url>}`. The
additional data is the topic in UTF-8. Decrypted, it holds a JSON message whose `ts` field is the sender's clock in
ms. A receiver throws away an envelope bigger than 64 KB, one whose `ts` is more than 5 minutes from its own clock,
one that won't decrypt, and one whose IV it has seen before. Keys come from HKDF with salt `"farplay env v1"`:

| Topic and its replies | Key |
|---|---|
| host | `HKDF(sigKey, "farplay env v1", "host")` |
| name | `HKDF(utf8(normalized macName), "farplay env v1", "name")` |
| guest | `HKDF(guestSecret, "farplay env v1", "guest")` |

The name key keeps casual watchers out, nothing more: anyone who guesses the name can make it. No security rests on it
(see Binding).

**Messages.** The viewer picks `sid`, 16 random bytes in base64url, and every message carries it.

1. **Hello**, from the viewer to the topic: `{t:"hello", sid, pv, route, label, pairId?, opaque1?}`.
   - `pv`: the website's protocol version (`PROTO`).
   - `route`: `"passkey"` or `"pair"` on the host topic, `"backup"` on the name topic, `"guest"` on the guest topic.
     A route on the wrong topic is dropped.
   - `label`: what to call the device in the owner's activity list, for example `"Safari on iPhone"` (at most 64
     characters are kept).
   - `pairId`: sent with `route:"pair"`.
   - `opaque1`: backup only, from the 0.3.5 website on. It is OPAQUE's first login message, sent early so a mistyped
     password shows up before any connection is built. The Mac counts it toward the backup lockout at once, and its
     OPAQUE reply rides back inside the offer as `opaque2`. Should that reply show the password is wrong, the viewer
     doesn't answer the offer; it sends `{t:"cancel", sid, reason:"wrong-password"}`, which makes the Mac record a
     failed try and release the session's slot. With the right password the viewer goes on to connect, and later sends
     only `opaque3`, which is tied to this connection.
2. **Offer or refusal**, from the Mac to the reply topic:
   `{t:"offer", sid, pv, minPv, hv, sdp, caps?, iceServers?, ws?, opaque2?}` or
   `{t:"refuse", sid, reason, retryAfter?, pv, minPv, hv}`.
   - `hv`: the app's version. `sdp`: the whole offer, sent after ICE gathering ends (Farplay doesn't trickle).
   - `caps`: extras this Mac supports on top of version 1: `quick` (one-tap sign-in; present once the Mac has its
     certificate), `view`, `pad` and `volume`.
   - `iceServers`: TURN logins, when the owner has a TURN key (see Relay).
   - `ws`: the Worker relay offer, when the owner has a Worker relay (see Worker relay).
   - `reason`: `version`, `busy`, `paused`, `locked-out`, `backup-off`, `not-set-up`, `rate`, `link-expired` (the
     spectator link is gone) or `wrong-password` (an early `opaque1` failed).
3. **Answer**, from the viewer to the topic: `{t:"answer", sid, sdp, view?}`, or on the Worker relay
   `{t:"answer", sid, ws, view?, why?}`. It goes out when ICE gathering finishes, or 50 ms once a first STUN-derived
   address appears (the first TURN address when relaying), or after 3 s, whichever is first. `view: 1` promises a
   `{t:"view", edge}` straight after sign-in, so the Mac waits up to 400 ms (`FIRST_VIEW_WAIT_MS`) for it before
   starting the picture. Without `view: 1`, the picture starts immediately. `why` explains, for the Mac's log, why the
   viewer chose the relay.

If the same `sid` says hello again (a retry, or a copy arriving through another broker), the Mac repeats its offer, at
most 3 times.

**Versions.** If the Mac's `pv` is below `MIN_PEER_PROTO` the website says "Update Farplay on your Mac". If the
viewer's `pv` is below the Mac's `minPv`, the Mac refuses with `version` and the page asks for a reload.

**Limits on the Mac.** Each topic has its own budget, so strangers who only know the Mac's name can't use up what the
owner's own devices need: 20 hellos a minute (past that, `rate` with `retryAfter`, answered at most once a second) and
at most 3 sessions still signing in (past that, `busy`). Every session gets 15 s to answer the offer and 2 minutes
(`AUTH_TIMEOUT_MS`) to finish signing in.

## WebRTC

The Mac always makes the offer. It contains:

- **Video**, `sendonly`, H.264 and nothing else, so the browser can't choose something the Mac can't make. It is
  listed three ways, best first: `profile-level-id=640c1f` (Constrained High, as Safari names it), `64001f` (the same
  stream under Chrome's name for it, High) and `42e01f` (Constrained Baseline). Each one carries
  `packetization-mode=1;level-asymmetry-allowed=1` and the RTCP feedback types nack, nack pli, goog-remb. Whatever
  the viewer picks is what gets encoded. There is only one picture for all viewers, so High is used only if every one
  of them picked it: a spectator without High moves everyone to Baseline. Worker relay viewers always count as
  Baseline.
- **Sound**: the game's audio as Opus, 48 kHz, two channels, with the fmtp
  `minptime=10;useinbandfec=1;stereo=1;sprop-stereo=1`.
- **Three data channels**, made by the Mac, all JSON text:

  | Label | Delivery | Carries |
  |---|---|---|
  | `control` | ordered, reliable | Sign-in, then settings and status |
  | `input` | ordered, reliable | The controller's "let go of everything" |
  | `pointer` | unordered, `maxRetransmits: 0` | Controller states: a late one is useless, and the next one replaces it |

ICE uses the public STUN servers in `ICE_SERVERS`. They are passed to werift explicitly, because left with none it
quietly uses Google's. Before sign-in, no media leaves the Mac and anything sent as input is thrown away.

**Video.** The capture card delivers video-range NV12 (`420v`) at its own rate, normally 60 pictures a second.
VideoToolbox encodes them with low-latency rate control switched on, holding to the bitrate by skipping frames rather
than overshooting. It never makes a keyframe on its own after the first, so the Mac requests one at the start of each
session, whenever the browser sends a PLI, and when the viewer asks with `{t:"keyframe"}`. The card never stops sending,
so that keyframe is the very next picture. werift can't packetize H.264, so the host does it itself
(`host/node/src/h264.mjs`): single NAL units, STAP-A for runs of small ones, FU-A for large ones, 1200-byte payloads.
werift handles NACK resends and RTCP sender reports.

**Size, frame rate and bitrate**, all in `host/node/src/media.mjs`. Two things steer the target bitrate: loss figures
from the browser's receiver reports, and the browser's own bandwidth estimate (REMB). The estimate can't grow past
roughly one and a half times what is actually arriving, so when the Mac sends far less than its target (a quiet scene),
a low estimate is not believed. The quality presets in `QUALITY`:

| Preset | Longest edge | Frames a second | When the link is tight |
|---|---|---|---|
| `smooth` | 1280 | 60 | The picture gets smaller |
| `balanced` (default) | 1920 | 60 | The picture gets smaller |
| `sharp` | 1920 | 60 | Keeps its size (`holdSize`) and gets blurrier instead |

For the picture's longest edge, the Mac takes the minimum of three things: `maxEdge` from the preset; the size of the
viewer's screen, from `view`, rounded up to the next step of `EDGE_LADDER`; and, unless the preset holds its size, what
the link can carry. For that last one the Mac compares the target with `EDGE_NEEDS_KBPS` (times 1.5 at 60 frames a
second): two low readings in a row step the size down, and five in a row with a quarter to spare step it up one rung.
Over the Worker relay the frame rate is fixed at 30, to stretch the free daily allowance. A change of size or frame rate
swaps the encoder on the running capture, without restarting it and without a gap in the sound; each `capture` command
carries the current target bitrate.

**Sound.** The card's sound (AVFoundation, 48 kHz Float32 stereo) becomes 20 ms Opus packets at 64 kbit/s. The host
sends them with the RTP timestamp moving 960 per packet.

## Binding

Once `control` is open, the Mac's `hi` delivers a new random `nonce` of 32 bytes. Each side then works out

```
bind = SHA-256( "farplay bind v1" ‖ nonce
              ‖ SHA-256(offerSdpText) ‖ SHA-256(answerSdpText) )
```

using the SDP texts byte for byte as it sent or received them (`site/js/shared/bind.js`). Those SDPs contain the
fingerprints of the DTLS certificates that WebRTC checks during its handshake. Anyone who changed either SDP to get in
the middle would leave the two sides with different `bind` values. All sign-in proofs are computed over `bind`:

| Route | Proof |
|---|---|
| Passkey | `bind` is used as the WebAuthn challenge |
| Pairing | `HMAC-SHA256(pairSecret, "farplay pair v1" ‖ bind)` |
| Backup | `HMAC-SHA256(opaqueSessionKey, "farplay backup v1" ‖ bind)` |
| Spectator | `HMAC-SHA256(guestSecret, "farplay guest v1" ‖ bind)` |

**A gap in werift, and why it doesn't matter.** When a viewer's certificate arrives, werift hashes it and compares the
result with the answer SDP's fingerprint, failing the connection on a mismatch (see
`verifyRemoteCertificateFingerprint` in `werift/lib/webrtc/src/transport/dtls.js`). What werift skips is the DTLS
handshake signature, so it never confirms the viewer owns that certificate's private key. Sign-in stays safe for three
reasons:

1. The browser does check the Mac's certificate and its signature completely, and with a pin it accepts only the
   Mac's own certificate.
2. Each proof answers a nonce the Mac sent through one DTLS session, and is accepted only when it returns through
   that same session. (One-tap sign-in is the exception: there the passkey covers the viewer's own certificate, a
   certificate the viewer only ever presents to its pinned Mac, together with an `r` that is good for one use.)
   Either way, a copied proof is worthless anywhere else.
3. The Mac sends nothing private before sign-in.

So an attacker who replays a viewer's public certificate to complete a handshake with the Mac ends up alone in a
separate session, holding a nonce that no real viewer is ever going to sign. SECURITY.md lists this among the known
limitations.

## Control channel: signing in

The Mac speaks first: `{t:"hi", pv, hv, nonce, name, route}`. What follows depends on the route. Any step can end in
`{t:"denied", reason, retryAfter?, final}`.

**Passkey** (`route:"passkey"`)

1. The viewer calls `navigator.credentials.get()` with `challenge: bind`, the site's `rpId`, `allowCredentials` set
   to the passkey it knows (or left empty) and `userVerification: "required"`, then sends `{t:"assert", response}`.
   `response` has the shape of `PublicKeyCredential.toJSON()`:
   `{id, rawId, type, response: {clientDataJSON, authenticatorData, signature, userHandle}, clientExtensionResults}`.
2. The Mac accepts it only if all of these hold:
   - the credential belongs to one of its devices, and that device's RP ID is this site's;
   - `id` equals `rawId`, and the client data type is `webauthn.get`;
   - the challenge is `bind`;
   - the origin is on the Mac's site list (see Sites below), with `crossOrigin` absent or false and no `topOrigin`;
   - the rpIdHash is SHA-256 of that site's RP ID;
   - the user was present **and verified**;
   - the signature checks out, and the counter hasn't gone backwards (0 and 0 is fine, as synced passkeys report);
     the Mac stores the new counter each time;
   - the user handle, if sent, is this Mac's (with or without the pin).

   `@simplewebauthn/server` looks at `crossOrigin` and `topOrigin` when verifying a sign-in but not a registration,
   so Farplay checks both fields itself, in both cases. Passkey failures are never counted toward the lockout.
3. The code: Mac `{t:"totp"}`, viewer `{t:"code", code:"123456"}`, then `ready`, or `denied` with
   `reason:"wrong-code"`. After a wrong code, `final: false` means the viewer may try again; a session gets 3 tries.

**One-tap sign-in** (offer `caps` includes `quick`). A browser that hasn't yet learned which Mac its passkey is for
would, on the plain route, need the passkey two times, first to learn the user handle and then again to sign the nonce.
One-tap avoids that. The browser generates its WebRTC certificate up front and has the passkey sign
`SHA-256("farplay quick v1" ‖ r ‖ ts ‖ fingerprint)`: `r` is 16 new random bytes, `ts` is the current time in ms, and
`fingerprint` belongs to that new certificate. From the user handle it learns which Mac to look for and that Mac's pin.
It then connects with the certificate it just made, skips any offer that fails the pin, and answers `hi` with
`{t:"assert", response, quick: {r, ts}}`. On its side the Mac requires exactly one sha-256 fingerprint in the answer
SDP, recomputes the challenge from it, and accepts `ts` only within 3 minutes and each `r` only once. The code follows
as usual.

**Backup password** (`route:"backup"`). OPAQUE from `@serenity-kit/opaque`; the user identifier is the normalized
`macName`.

1. The viewer runs `client.startLogin({password})` and sends `{t:"opaque1", req}`. The attempt is counted at this
   point, since the viewer learns by itself whether the password was right and might never report back.
2. The Mac runs `server.startLogin(...)` and sends `{t:"opaque2", res}`.
3. The viewer runs `client.finishLogin(...)`. If that gives nothing, the password was wrong: it sends
   `{t:"opaque-fail"}` and stops. Otherwise it sends `{t:"opaque3", fin, proof}`, `proof` being the backup HMAC from
   Binding.
4. The Mac runs `server.finishLogin(...)` and checks `proof`. A right password takes back the attempt counted in step
   1. Then comes the code, as for passkeys.

If `opaque1` came with the hello, steps 1 and 2 have already happened, and the session starts at step 3.

**Pairing** (`route:"pair"`): the viewer opened a pairing link.

1. The viewer sends `{t:"pair1", pairId, proof, origin}`, `proof` being the pairing HMAC.
2. The Mac checks the link is live and not held by another session, then sends `{t:"pair-options", options}`.
   `options` is a `PublicKeyCredentialCreationOptionsJSON` for the site at `origin` (or `denied` with `origin` if that
   isn't one of its sites):
   - `challenge` = `bind`; `rp: {id: <site's RP ID>, name: "Farplay"}`;
   - `user`: `id` is `hostId ‖ sigKey ‖ pin`, `name` is `"Farplay · <macName>"` and `displayName` is
     `"Farplay on <macName>"`;
   - algorithms ES256, EdDSA and RS256; `residentKey`, `userVerification` both `"required"`; `attestation` `"none"`;
   - `excludeCredentials`: the devices already paired on that site.
3. After a tap (Safari wants one), the viewer calls `navigator.credentials.create()` and sends
   `{t:"pair-cred", response, label}`.
4. The Mac checks the registration over `bind`, then asks for the code. When that's right it saves the device, sends
   `{t:"paired", name, credentialId}` and then `ready`.

Each pairing link is single-use, and three wrong proofs cancel it.

**Spectator** (`route:"guest"`). The owner can hand out a link that shows the game but never takes input:
`<connect page>#guest=<b64url(guestId ‖ guestSecret ‖ pin)>`. It lasts from 1 minute to 24 hours, as chosen, and only
one exists at a time. Its own topic and key (see Rendezvous) give away nothing about the Mac's other topics or keys.
After `hi` the spectator sends `{t:"guest1", proof}` with the spectator HMAC, and gets `ready` straight away: the link
is the whole pass, with no passkey or code. Up to 3 spectators watch at once, and they see and hear exactly what the
player gets; with no player connected, the first spectator sets the size. Everything they send is ignored except
`ping` and `keyframe`, and nothing they send reaches the Pad. When the link is stopped or runs out they get
`bye removed`.

**Sites.** Passkey sign-in and pairing are accepted only from origins on the Mac's site list. The list always holds
`https://faarisaahmed.github.io`. Saving a Worker relay adds the relay's own address (it serves the website too), and a
standby relay is added the same way. The owner can add more in Setup (`config.sites`, each `{origin, url}`; https and a
real domain name only). The browser ties each passkey to one domain, the RP ID, which is the site's hostname; a device
that plays from two sites is therefore paired on each. Every device record keeps its RP ID, and taking a site off the
list deletes the devices that were paired on it. Pairing and spectator links open on a site picked when they are made
(`pairStart(site)`), which is the Mac's own relay when there is one and the official site when there isn't. Devices
paired before each site had its own RP ID are treated as `faarisaahmed.github.io` ones. On the backup route there is no
origin to check, because the Mac never learns which page the password was entered on.

**Turning codes off.** Three settings, `codeWithPasskey`, `codeWithBackup` and `codeWithPairing`, decide whether a
6-digit code is asked for after a passkey sign-in, after the backup password, and when pairing. They are all on to
begin with. For a route with its code off, the Mac sends no `totp` and goes directly to `ready` (pairing: `paired`,
then `ready`), and viewers cope with either. A code can only be switched on once an authenticator app is set up, and
if all three are off, no authenticator is needed.

**Lockouts and limits.**

- Five wrong codes in a row shut that route for 1 minute. Every further failure doubles the wait, with an hour as the
  ceiling, and one success clears it.
- Passkey, pairing and backup are counted apart from each other, so neither someone guessing backup passwords nor a
  stranger holding a pairing link can shut the owner's passkeys out.
- A failed passkey check doesn't count. Nobody can guess a signature, and counting such failures would hand anyone
  with `sigKey` a way to lock the owner out on purpose. On the backup route each password attempt counts.
- A code is accepted for the 30-second step before, during and after the current one, and each step can be used once.

**Signed in.** The player gets `{t:"ready", name, hv, quality, audio, volume, pad, relay?}`. `pad` is the same Pad
summary as in `status` (below). `relay` is the Mac's Worker relay address, which the website stores with the Mac (in
`farplay.macs.v1`) and uses as an extra broker next time. A spectator gets
`{t:"ready", name, hv, quality, audio, guest: true}`.

## Control channel: during a session

**From the viewer** (a spectator may only send `ping` and `keyframe`):

| Message | Meaning |
|---|---|
| `{t:"quality", preset}` | `smooth`, `balanced` or `sharp` (see WebRTC) |
| `{t:"volume", v}` | How loud the game is in the stream, 0 to 1.5. Saved on the Mac |
| `{t:"view", edge}` | How big the picture is drawn on the viewer: its longer side in device pixels. The Mac never sends more |
| `{t:"keyframe"}` | Send a keyframe now |
| `{t:"pad-pair"}` | Tell the Pad to pair with the Switch, which must be on Controllers › Change Grip/Order |
| `{t:"ping", n, ts}` | Answered with `{t:"pong", n, ts}` |
| `{t:"bye"}` | The viewer is leaving |

Messages the Mac doesn't know are ignored, so newer websites can talk to older Macs.

**From the Mac:**

- `{t:"status", link, kbps, fps, width, height, pad?, volume?}` every 2 s, and sooner when something changes. `link`
  is `"good"` or `"slow"`. `volume` comes only when it has changed. `pad` (never sent to spectators) is
  `{set, found, address, name, version, console, paired, error}`, where `console` is `connected`, `connecting`,
  `pairing`, `unpaired`, `error` or `unknown`.
- `{t:"error", code, message}` with `code` `no-camera-permission`, `no-capture-card` or `capture-failed`.
- `{t:"bye", reason}` where `reason` is one of `signed-in-elsewhere`, `paused`, `quit`, `idle`, `removed`,
  `disconnected`.

If nobody presses anything for `idleMinutes` (60 by default; 0 means never), the session ends with `bye idle`.

## Controller channel

The viewer sends the controller on `pointer` as `{t:"pad", n, b, s: [lx, ly, rx, ry], r?}`:

- `n`: a sequence number from 0 to 65535 that wraps around; anything older than the last one seen is dropped.
- `b`: the buttons as bits. 0 A, 1 B, 2 X, 3 Y, 4 L, 5 R, 6 ZL, 7 ZR, 8 −, 9 +, 10 Home, 11 Capture, 12 left stick
  click, 13 right stick click, 14 to 17 the D-pad up, down, left, right. These are the same bit numbers the Pad uses.
- `s`: the sticks, −32767 to 32767, with right and up positive.

The viewer sends a new state the moment anything changes, and repeats it every 50 ms while anything is held. A state
with `r: true`, sent on the reliable `input` channel, releases everything: the page was hidden, the controller went
away, or the player is leaving.

The host takes states only from the signed-in player, at most 250 a second, and passes them to the Pad
([PAD-PROTOCOL.md](PAD-PROTOCOL.md)). It resends the latest one every 100 ms, and releases everything if the viewer
goes 400 ms without sending or leaves.

## Relay

This is the optional Cloudflare TURN relay. There is no shared one: an owner who wants it enters their own Cloudflare
TURN key in Setup (a Turn Token ID plus an API token), and the Mac keeps it with the secrets. Without a card on file,
the Worker relay below does the same job.

The Mac gets TURN logins that last 24 h by calling
`POST https://rtc.live.cloudflare.com/v1/turn/keys/<id>/credentials/generate-ice-servers`. A set is handed to viewers
only while at least half its life remains, and the next set is fetched in the background once a quarter has gone. The
TURN entries ride in the offer as `iceServers`. Both ends run them through `cleanIceServers` from
`site/js/shared/relay.js`, which keeps only stun, turn and turns URLs, rejects port 53, and requires every TURN entry to
have a login. The viewer puts them alongside its STUN servers, so even on a blocked network the browser can reach
`turns:turn.cloudflare.com:443` and get to the Mac that way. The relay is only ever used from the browser's side, never
by the Mac. If Cloudflare doesn't answer, the offer goes out without relay entries.

Since the logins are inside the sealed offer, only someone able to open it could take them: someone holding the
rendezvous key or, on the backup route, knowing the Mac's name. Until they expire such a person could relay traffic at
the owner's expense, and that is all.

## Worker relay

An optional relay of the owner's own that needs no payment details: a Cloudflare Worker (`relay/`, deployed with
`wrangler deploy`, using Durable Objects on the free plan). If WebRTC is blocked, the Mac and the viewer each open a
WebSocket to the Worker, which forwards whatever one sends to the other. The shared code is
`site/js/shared/wsrelay.js`; the Mac's side is `host/node/src/wsrelay.mjs`, and the viewer's lives in
`site/js/ui/connection.js` plus `site/js/ui/relaymedia.js`.

**Saving it.** In Setup the owner enters the Worker's `https://<name>.workers.dev` address. (The website's Content
Security Policy lets it open `wss://*.workers.dev` and no other relay host.) First the Mac asks `GET /v1/info`, which
returns `{farplay: "relay", v: 1, claimed}`. An unclaimed relay gets claimed with `POST /v1/claim {secret}`, where
`secret` is 32 random bytes in hex; whoever claims first owns it, unless the Worker's owner set `RELAY_SECRET`. Next
the Mac shows it knows the secret by calling `GET /v1/check?auth=HMAC-SHA256(secret, "farplay relay check v1")`, and
finally it saves `{url, secret}` among its secrets.

**Standby relays.** The Node.js relay in `relay/node/`, holding the same secret, can be saved as a standby: a fixed
address (`workerRelayBackupSet`, also added as a site and a broker) or a Cloudflare Quick Tunnel on the Mac itself
(`workerRelayTunnelSet` with its local address; the Mac asks `GET /v1/public` for the current public one). Each offer
names the main relay, unless `/v1/check` fails there and succeeds on a standby.

**Offer and answer.** While a Worker relay is saved, the Mac adds `ws` to every offer. Its value, the relay offer
text, is `{"v":1, sid, url, room, eph, cert?, sig?}` where

- `room` is 16 random bytes in base64url;
- `eph` is a fresh ECDH P-256 public key from the Mac, as a 65-byte uncompressed point;
- `cert` is the DER form of the Mac's DTLS certificate;
- `sig` is that certificate key's ECDSA P-256 signature, in IEEE P1363 form, over
  `SHA-256("farplay ws offer v1" ‖ sid ‖ "\n" ‖ url ‖ "\n" ‖ room ‖ eph)`.

If the viewer knows the Mac's pin, it refuses a relay offer lacking `cert` or `sig`, compares the pin with
`SHA-256(cert)` cut to 16 bytes, and verifies `sig`. With no pin to go on (backup sign-in), the binding covers it, as
described below. When the viewer goes by relay, its answer carries `ws` in place of `sdp`:
`{t:"answer", sid, ws}`, with `ws` set to `{"v":1, sid, eph}`, `eph` being a fresh key of the viewer's.

The viewer only chooses the relay if the offer includes one and its browser supports WebCodecs `VideoDecoder`. Even
then it needs a reason: either its own answer SDP lists no `srflx` and no `relay` candidates although it asked STUN
servers (UDP is blocked, so WebRTC has no chance), or a WebRTC attempt already failed before `hi` and this is the
retry. Through the relay the viewer leaves `quick` out of the caps, because one-tap sign-in depends on a WebRTC
certificate.

**Keys.**

```
shared = ECDH(eph_mac, eph_viewer)
salt   = SHA-256("farplay ws salt v1" ‖ SHA-256(offerText) ‖ SHA-256(answerText))
Mac → viewer key = HKDF-SHA256(shared, salt, "farplay ws mac to viewer v1")
viewer → Mac key = HKDF-SHA256(shared, salt, "farplay ws viewer to mac v1")
```

Both are AES-256-GCM keys. In the binding, the relay offer text takes the place of `offerSdp` and the relay answer
text that of `answerSdp`, byte for byte, so anyone who substitutes a key breaks every sign-in proof.

**Rooms.** When the answer arrives, the Mac connects to
`wss://…/v1/room/<room>?role=mac&auth=HMAC-SHA256(secret, "farplay relay room v1" ‖ room)`. The viewer opens
`…?role=viewer` after sending its answer. A room takes one of each. When both are in, each receives the text `peer`,
and only then do the channels open; if the other side hasn't come within 30 s, both are closed. Binary messages are
passed across untouched, the text `ping` gets `pong`, and when one side leaves the other is closed.

**Framing.** Each binary message is
`[u64 BE counter][AES-GCM(key, iv = 0⁴ ‖ counter, aad "farplay ws v1", u8 flags ‖ u8 type ‖ payload)]`. Each
direction counts from 0, and every message has to carry exactly the previous counter plus one; any other value closes
the connection. A payload over 256 KB is split, with flag bit 0 meaning another piece follows. Types:

| Type | Payload |
|---|---|
| `1` control, `2` input, `3` pointer | UTF-8 JSON, identical to what the matching WebRTC data channel carries |
| `16` video | `u8 flags` (bit 0 keyframe) · `u64 BE pts µs` · one H.264 Annex-B access unit |
| `17` audio | `u8 count` · count × (`u64 BE pts µs` · `u16 BE length` · one Opus packet), at most three per message |

**The relay as a broker.** `wss://…/v1/mqtt` implements just the MQTT that Farplay needs: CONNECT, PUBLISH and
SUBSCRIBE at QoS 0, UNSUBSCRIBE, PINGREQ, DISCONNECT. Subscriptions must name exact topics under `farplay/v1/` (no
wildcards), up to 8 on one connection. Each publish is limited to 70 KB, and a connection may send 60 in a burst,
refilled at 2 a second. Only sealed envelopes pass through it, exactly like those on the public brokers. While a
relay is saved the Mac uses it as one of its brokers, and tells signed-in players its address in `ready`.

**The website on the relay.** The Worker serves `site/` from its own address (Workers static assets). When the page
itself was loaded from a relay (it asks `GET /v1/info` and gets `{farplay: "relay"}`), it tries that relay's broker
before any other. That way the Mac can be found on the very first visit from a network where only `*.workers.dev` is
reachable. A passkey made on that page is tied to the relay's address, which is why the relay is on the Mac's site
list and each device needs pairing there once.

**Media.** No receiver reports exist on the relay, so the Mac watches its WebSocket's send queue instead. If more
than roughly half a second's worth of the target bitrate sits queued there, new video frames are dropped and a keyframe
is requested (frames after a dropped one can't be decoded), and the fraction dropped is fed into the bitrate control
just as WebRTC packet loss is. Video is Baseline at 30 frames a second. In the browser, WebCodecs does the decoding:
`VideoDecoder`, configured from the SPS, and `AudioDecoder` for the Opus when the browser offers it. Frames are drawn
to a canvas and sound is played through an AudioContext; the viewer then sees a normal MediaStream, made from
`canvas.captureStream()` plus a `MediaStreamAudioDestinationNode`. If decoding can't keep up, the viewer jumps ahead
to the next keyframe, which it requests with `{t:"keyframe"}`.

## App ⇄ host process (IPC)

The host is a child process of the Swift app. Frames from app to host go over the child's stdin, frames back come
on its stdout, and whatever the host writes to stderr is its log. Each frame is a `u32` big-endian length (of
everything after it), then a `u8` type, then the payload.

| Type | Direction | Payload |
|---|---|---|
| `0x01` HELLO | app → host | JSON `{app, version, ipc: 1, macos, synthetic, permissions: {camera, microphone}, devices: {video, audio}, loginItem}`. Each device is `{id, name, card}`, with `card` set when it looks like a capture card |
| `0x02` VIDEO | app → host | `u8 flags` (bit 0 keyframe) · `u64 BE pts µs` · an H.264 Annex-B access unit, with SPS and PPS before each keyframe |
| `0x03` AUDIO | app → host | `u64 BE pts µs` · a single 20 ms Opus packet, 48 kHz stereo |
| `0x04` EVENT | app → host | A JSON event |
| `0x10` COMMAND | host → app | A JSON command |

**Events** (`e`):

- `permissions {camera, microphone}`;
- `devices {video, audio}`, when a capture card or sound input comes or goes;
- `capture-started {width, height, fps, profile, device}`, `capture-stopped {reason}`;
- `capture-error {code, message}`, `code` being `no-camera-permission`, `no-capture-card` or `capture-failed`;
- `login-item {on, status, error?}`;
- `menu {action}`, where `action` is one of `pause`, `resume`, `disconnect`, `backup-on`, `backup-off`,
  `keep-awake-on`, `keep-awake-off`, `login-item-on`, `login-item-off`, `check-updates`, `update`, `restart`, `quit`;
- `permission-reset {which, ok, error?}`;
- `relaunch {ok, error}`, sent only when relaunching failed;
- `log {level, message}`.

**Commands** (`c`):

- `capture {on, device?, audioDevice?, pi?, maxEdge, fps, kbps, audio, profile?, maxQp?, volume?}`. Without `device`, the
  app picks the input that looks like a capture card; it never falls back to the Mac's own camera. Without
  `audioDevice`, it uses the card's own sound. `pi {address, port, key, name}` means a card plugged into the Raspberry
  Pi instead ([PAD-PROTOCOL.md](PAD-PROTOCOL.md#the-capture-card-on-the-pi)), which needs no macOS permission.
- `volume {volume}`, `keyframe {}`, `bitrate {kbps}`.
- `devices {}` and `permissions {}` ask for the matching event.
- `session {active, viewer?, route?}`: the menu bar shows who is playing, a notification goes up, and the Mac stays
  awake while active.
- `status {state, text, macName, setupUrl, settings, update?, restart?}`: what the menu bar shows. `state` is one of
  `starting`, `ready`, `needs-setup`, `offline`, `paused`, `connected` or `error`.
- `notify {title, body}`, `open-url {url}`, `login-item {on}`, `keep-awake {on}`, `uninstall {}`, `quit {}`.
- `request-permission {which}` (`camera` or `microphone`): macOS's own prompt the first time, System Settings after
  that. `reset-permission {which}` runs `tccutil reset` and asks again. `relaunch {}` restarts the app. None of these
  three does anything in test runs.

## Setup page

Setup is served by the host on `http://127.0.0.1:<port>/`, the port chosen at random. A request is answered only
when it has the page's random key (in the address as `?k=` the first time, in an `X-Farplay-Key` header after
that), its `Host` is `127.0.0.1:<port>` or `localhost:<port>`, and, if it is a POST, its `Origin` is that same page.
**Open Setup…** in the menu opens that address. The JSON API lives under `/api/`; `host/node/src/setup-server.mjs`
lists every call.

**Pairing links** are `<connect page>#pair=<b64url(hostId ‖ sigKey ‖ pairId ‖ pairSecret ‖ pin)>`, where the connect
page is the chosen site's (on the official site, `https://faarisaahmed.github.io/farplay/connect.html`). Links from
Farplay 0.1 have no pin. They expire after 10 minutes.

**Updates.** A minute after it starts, the host checks GitHub's latest release, then checks again once a day (every
six hours if `autoUpdate` is on). To install, it runs `site/install.sh --update`: the script quits Farplay, waits for
it to exit, puts the new app in place, and starts it. The script runs as a descendant of Farplay, and `pgrep` and
`pkill` leave out their own ancestors unless given `-a`, so it uses `pgrep -a` and `pkill -a`.

Twice a minute the host compares the version of Farplay.app on disk with its own. A mismatch means an update landed but
Farplay never restarted, so the menu bar and Setup both offer a restart. If for two minutes no one has been playing,
signing in or pairing, and no spectator link has been open, the host restarts Farplay on its own, but only into a copy
signed by the same certificate, so that Camera and Microphone stay allowed. With `autoUpdate` on, new releases get
installed in that same idle window. After a failed attempt, the same version waits 30 minutes before another restart, or
6 hours before another install.

## Test mode

Only with `FARPLAY_TEST=1` does the host read:

| Variable | Effect |
|---|---|
| `FARPLAY_HOME` | Where `config.json` lives |
| `FARPLAY_SECRETS=file` | Secrets in a file, not the Keychain |
| `FARPLAY_BROKERS` | Brokers to use, comma-separated |
| `FARPLAY_TEST_ORIGIN` | One more origin to accept sign-ins from, for example `http://localhost:8765` |
| `FARPLAY_RP_ID` | The RP ID for passkeys |
| `FARPLAY_SITE` | Where pairing links point |
| `FARPLAY_SETUP_PORT` and `FARPLAY_SETUP_KEY` | A fixed Setup port and key |
| `FARPLAY_ICE=none` | No STUN: host and loopback candidates only |
| `FARPLAY_TEST_PAD_PORT` | Send controller states to a stand-in Pad on 127.0.0.1 at this port |
| `FARPLAY_TEST_NETEM` | Push what the Mac sends through a pretend slow or lossy link |

In test mode Setup also answers `GET /api/test/state` and `GET /api/test/pad-echo` (the controller states sent to the
Pad). On the website, `?brokers=` and `?test=1` do nothing unless the page comes from `localhost` or `127.0.0.1`.

For development the app takes `--synthetic` (a moving pattern and a tone in place of the card), `--devices` (print
the inputs, then exit), `--no-ui` (runs without its menu bar item), plus `--node <path>` and `--host <path>`.
