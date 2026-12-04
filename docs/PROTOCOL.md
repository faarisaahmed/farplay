# Farplay protocol

This is the contract between the parts of Farplay:

- **the website** (`site/`, served from `https://faarisaahmed.github.io/farplay/`): sign-in and the game viewer;
- **the Mac app** (`host/app/`, Swift): capture card picture and sound, video and audio encoding, menu bar, login item;
- **the Mac host** (`host/node/`, Node.js, a child process of the app): rendezvous, WebRTC, sign-in, Setup page, and
  the link to Farplay Pad (the Raspberry Pi that presses the console's buttons: `docs/PAD-PROTOCOL.md`).

Protocol version: **1** (`PROTO` in `site/js/shared/proto.js`). Code shared by the website and the host lives in
`site/js/shared/` and must stay plain ES modules that run in browsers and in Node 22+.

## Identities and secrets (per Mac)

| Name | Size | Where it lives | Purpose |
|---|---|---|---|
| `hostId` | 16 random bytes | `config.json` | Which Mac. Hashed into the rendezvous topic. |
| `sigKey` | 32 random bytes | secrets | Seals rendezvous messages for passkey sign-ins and pairing. |
| `macName` | e.g. `harbor-kazoo-3907` | `config.json` | Human name; the username for backup sign-in. Made up by Farplay (`MAC_NAME_RE`), or chosen by the owner in Setup (`CUSTOM_MAC_NAME_RE`: 4–40 letters, digits and single hyphens; not recommended). |
| TOTP secret | 20 random bytes | secrets | Authenticator app codes (RFC 6238, SHA-1, 6 digits, 30 s). |
| OPAQUE server setup | library string | secrets | Backup sign-in server key. |
| OPAQUE registration record | library string | `config.json` | Backup password verifier (not the password). |
| Devices | per passkey | `config.json` | credential id, COSE public key, counter, transports, label, dates. |

`config.json` lives in `$FARPLAY_HOME` (default `~/Library/Application Support/Farplay/`, mode 0600). Secrets live in the
login Keychain (generic password, service `io.github.faarisaahmed.farplay`, account `secrets`, a JSON object
`{sigKey, totpSecret, opaqueServerSetup}` with byte values in base64url) — or in `$FARPLAY_HOME/secrets.json` when
`FARPLAY_SECRETS=file` (tests).

Each Mac also has a fixed DTLS certificate (`secrets.dtls`, made once, replaced only by Start over); every WebRTC
connection uses it. Its **pin** is the first 16 bytes of its SHA-256 fingerprint.

Every passkey made for a Mac has **user handle = `hostId ‖ sigKey ‖ pin`** (64 bytes, WebAuthn's maximum; passkeys
made by Farplay 0.1 have the 48-byte `hostId ‖ sigKey`, which is still accepted). A synced passkey therefore carries
everything a new device needs to find its Mac, and to recognise it: the viewer ignores any offer whose certificate
doesn't match the pin, so someone else holding `sigKey` (an old pairing link, a removed device) can't pose as the Mac.

## Rendezvous

Viewer and Mac meet through every broker in `BROKERS` (public MQTT 3.1.1 over secure WebSocket, QoS 0) at once.

Topics (`site/js/shared/rendezvous.js`):

- host topic `farplay/v1/h/<b64url(SHA-256("farplay topic v1" ‖ hostId))[0..22]>` — passkey sign-ins and pairing;
- name topic `farplay/v1/n/<b64url(SHA-256("farplay name v1" ‖ utf8(normalized macName)))[0..22]>` — backup sign-in,
  subscribed only while backup sign-in is on;
- reply topic `<topic>/<sid>` — the viewer subscribes to it before saying hello; the Mac answers there.

Envelope: every MQTT payload is `{"v":1,"i":<b64url 12-byte IV>,"c":<b64url AES-GCM ciphertext>}` where the AAD is the
UTF-8 topic and the plaintext is a JSON message with `ts` (sender's clock, ms). Receivers drop envelopes over 64 KB,
with `|now − ts| > 5 min`, that fail to decrypt, or whose IV was already seen. Keys: host topic and its reply topics
use `HKDF(sigKey, salt "farplay env v1", info "host")`; name topic and its reply topics use
`HKDF(utf8(normalized macName), "farplay env v1", "name")`. (The name key only hides traffic from casual observers;
security never depends on it — see Binding.)

Messages (all carry `sid`, a random 16-byte base64url session id chosen by the viewer):

1. viewer → topic: `{t:"hello", sid, pv, route, label, pairId?, opaque1?}` — `pv` = viewer's `PROTO`; `route` is
   `"passkey"`, `"backup"` or `"pair"`; `label` is a short device description such as `"Safari on iPhone"`.
   `opaque1` (backup only, from 0.3.5's website on): OPAQUE's first login message, so the password is checked here
   rather than after connecting. The Mac counts it against the backup lockout at once, as it would `opaque1` over
   the connection, and puts its reply in the offer as `opaque2`; the viewer checks the password from that reply and,
   if it is wrong, sends `{t:"cancel", sid, reason:"wrong-password"}` instead of an answer (the Mac logs the failure
   and frees the session's place). A right one connects and gives only `opaque3` (bound to the connection).
2. Mac → reply topic: `{t:"offer", sid, pv, minPv, hv, sdp, iceServers?, ws?, opaque2?}` — `hv` is the app version; `sdp` the
   complete offer (ICE gathering finished, no trickle); `iceServers` the owner's relay logins, if a relay is set up
   (see Relay). Or `{t:"refuse", sid, reason, retryAfter?, pv, minPv, hv}` where reason is
   `version | busy | paused | locked-out | backup-off | not-set-up | rate`.
3. viewer → topic: `{t:"answer", sid, sdp, view?}` — the answer, sent when ICE gathering finishes, 50 ms after the
   first STUN (or, on the relay, TURN) address, or after 3 s. `view: 1`: this viewer sends `{t:"view", edge}` as soon
   as it is signed in, so the first picture waits for it (up to 400 ms); an older viewer's starts at once.

The viewer refuses a Mac whose `pv < MIN_PEER_PROTO` ("Update Farplay on your Mac"); the Mac refuses a viewer whose
`pv < minPv` ("version"), and the page then tells the user to reload. The Mac rate-limits hellos (20 a minute) and
keeps at most 3 unauthenticated sessions, each per topic (see Limits); each must answer within 15 s and finish
signing in within `AUTH_TIMEOUT_MS` (2 minutes).

Brokers that want a (public) login carry it in their URL (`wss://public:public@public.cloud.shiftr.io/`); the login
goes in MQTT's CONNECT and the WebSocket uses the plain URL. That broker listens on port 443, so viewers on networks
that only allow ordinary web traffic can still reach the Mac.

## Relay

TURN logins come only from the owner's own Cloudflare TURN key, set in Setup (there is no shared relay: everyone
brings their own, or uses their own Worker relay, below). Logins are handed out while at least half their life
remains, and refreshed in the background after a quarter.

With the owner's own key (Turn Token ID and API token, kept with the secrets), the Mac obtains short-lived (24 h) TURN
logins from
`POST https://rtc.live.cloudflare.com/v1/turn/keys/<id>/credentials/generate-ice-servers` (cached until 12 h remain)
and puts the TURN entries in the offer's `iceServers`. Both sides pass relay settings through
`site/js/shared/relay.js` `cleanIceServers` (stun/turn/turns URLs only, no port 53, TURN entries need a login). The
viewer adds them to its own STUN servers, so on a network that blocks direct connections its browser reaches the Mac
through `turns:turn.cloudflare.com:443`. The Mac itself does not use the relay. If Cloudflare can't be reached the
offer simply has no relay. The logins travel inside the sealed envelope; anyone able to open it (a holder of the
rendezvous key, or of the Mac's name on the backup route) could use them until they expire, which would only cost the
owner relay traffic.

## Worker relay

Optional, per Mac, and needing no payment details: the owner's own Cloudflare Worker (`relay/`, deployed with
`wrangler deploy`; Durable Objects on the Workers free plan). When WebRTC can't get through, the two ends talk over
WebSockets to it instead, and it passes bytes between them. Shared code: `site/js/shared/wsrelay.js`; Mac side
`host/node/src/wsrelay.mjs`; viewer side `site/js/ui/connection.js` and `site/js/ui/relaymedia.js`.

**Setting it up.** Setup saves the Worker's address (`https://<name>.workers.dev` only: the website's CSP allows
`wss://*.workers.dev` and nothing else). The Mac reads `GET /v1/info` (`{farplay: "relay", v: 1, claimed}`); if the
relay is unclaimed it claims it with `POST /v1/claim {secret}` (32 random bytes, hex), and the first claim wins (or
the Worker's `RELAY_SECRET`, if its owner set one). It then proves it holds the secret with
`GET /v1/check?auth=HMAC-SHA256(secret, "farplay relay check v1")` and keeps `{url, secret}` with the secrets.

**Offer and answer.** With a relay set up, every offer also carries `ws`, the relay offer text:
`{"v":1, sid, url, room, eph, cert?, sig?}` — `room` 16 random bytes (base64url), `eph` the Mac's fresh ECDH P-256 key
(65-byte uncompressed point), `cert` the Mac's DTLS certificate (DER) and `sig` its ECDSA P-256 signature (IEEE P1363)
over `SHA-256("farplay ws offer v1" ‖ sid ‖ "\n" ‖ url ‖ "\n" ‖ room ‖ eph)`. A viewer with the Mac's pin requires
`cert` and `sig`, the first 16 bytes of `SHA-256(cert)` = pin, and a valid signature; without a pin (backup sign-in)
the binding protects it, as below. A viewer that uses the relay answers `{t:"answer", sid, ws}` instead of `sdp`, with
`ws` = `{"v":1, sid, eph}` (its own fresh key).

The viewer uses the relay when the Mac offers one and its browser has WebCodecs `VideoDecoder`, and either its answer
has no `srflx` or `relay` candidate although STUN servers were asked (UDP is blocked: WebRTC can't work), or a WebRTC
attempt failed before `hi` (it then connects again, over the relay). On the relay the viewer leaves out the `quick`
and `mic` caps: one-tap sign-in is tied to a WebRTC certificate, and there is no microphone line.

**Keys.** `shared = ECDH(eph_mac, eph_viewer)`; `salt = SHA-256("farplay ws salt v1" ‖ SHA-256(offerText) ‖
SHA-256(answerText))`; two AES-256-GCM keys `HKDF-SHA256(shared, salt, "farplay ws mac to viewer v1" | "farplay ws viewer
to mac v1")`. **Binding**: `offerSdp` and `answerSdp` in the binding (see Binding) are the relay offer and answer texts,
exactly as sent and received, so a party that swapped either key makes every sign-in proof fail.

**Rooms.** The Mac opens `wss://…/v1/room/<room>?role=mac&auth=HMAC-SHA256(secret, "farplay relay room v1" ‖ room)`
once the answer arrives; the viewer opens `…?role=viewer` once it has sent it. A room holds one of each; each gets the
text `peer` when the other is there (within 30 s, or both are closed), and only then are the channels open. Binary
messages go across unchanged; `ping` is answered `pong`; either side leaving closes the other.

**Messages.** Every binary message is `[u64 BE counter][AES-GCM(key, iv = 0⁴ ‖ counter, aad "farplay ws v1",
u8 flags ‖ u8 type ‖ payload)]`. Counters start at 0 in each direction and must go up by exactly one (anything else
ends the connection). Payloads over 256 KB are split; flag bit 0 means more pieces follow. Types: `1` control, `2`
input, `3` pointer (UTF-8 JSON, exactly as on the WebRTC data channels of those names); `16` video: `u8 flags` (bit 0
keyframe) · `u64 BE pts µs` · the H.264 Annex-B access unit; `17` audio: `u8 count` · count × (`u64 BE pts µs` ·
`u16 BE length` · one Opus packet), up to three packets per message.

**Rendezvous through the relay.** The relay is also a broker: `wss://…/v1/mqtt` speaks the MQTT subset Farplay's
client uses (CONNECT, QoS 0 PUBLISH and SUBSCRIBE, UNSUBSCRIBE, PINGREQ, DISCONNECT), for exact topics under
`farplay/v1/` only (no wildcards; at most 8 per connection; a publish is at most 70 KB and limited to a burst of 60 and
2 a second per connection). Everything published there is the same sealed envelope as on the public brokers. The Mac
adds it to its brokers while a relay is set up, and names the relay to signed-in viewers in `ready` (`relay`, its
https address), which remember it with the Mac (`farplay.macs.v1`, `relay`) and add its broker the next time.

**The website from the relay.** The relay Worker also serves `site/` (Workers static assets) from its own address. A
page whose origin is a `workers.dev` relay (`GET /v1/info` answers `{farplay: "relay"}`) puts that relay's broker first,
so it can find the Mac even on a first visit where only `*.workers.dev` gets through. Passkeys belong to that address,
so it is one of the Mac's sites (Setup, "Sites that can sign in"), and devices pair there once.

**Media.** There are no receiver reports: the Mac drops video frames while more than about half a second of the
target bitrate is waiting in its WebSocket (asking for a keyframe, since what follows can't be decoded), and feeds the
share of dropped frames to the same bitrate controller as WebRTC's loss. The viewer decodes with WebCodecs
(`VideoDecoder`, codec from the SPS; `AudioDecoder` for Opus when the browser has it) onto a canvas and an
AudioContext, and hands the viewer an ordinary MediaStream from `canvas.captureStream()` and a
`MediaStreamAudioDestinationNode`. A viewer that falls behind skips to the next keyframe (`{t:"keyframe"}`).

## WebRTC

The Mac is the offerer. Its offer has:

- a video transceiver, `sendonly`, **H.264 only**, three codecs in this order: Constrained High
  (`profile-level-id=640c1f`), the same as High (`64001f`, which Chrome lists), and Constrained Baseline (`42e01f`),
  each `packetization-mode=1;level-asymmetry-allowed=1` with nack, nack pli and goog-remb. The Mac encodes whichever
  the viewer agreed to; one picture goes to every viewer, so High only while all of them agreed to it (a guest
  without it switches everyone to Baseline). The Worker relay always gets Baseline.
- an audio transceiver, Opus 48 kHz stereo (`minptime=10;useinbandfec=1`): the game's sound;
- three data channels it creates, all JSON text: `control` (ordered, reliable), `input` (ordered, reliable: "let go
  of everything") and `pointer` (unordered, `maxRetransmits: 0`: controller states, so a lost or late one never holds
  up anything and is simply superseded by the next).

ICE servers: `ICE_SERVERS` (public STUN), passed explicitly (werift otherwise falls back to Google's STUN server even
when given none). No TURN relay in version 1. No media is sent, and no input is accepted, until the session is
signed in.

Video: the Mac encodes Constrained Baseline H.264 with VideoToolbox's low-latency rate control (it meets the target
bitrate by dropping frames rather than overshooting), from video-range NV12 (`420v`). The low-latency encoder never
makes keyframes on its own, so the Mac makes one when the session starts, on every PLI from the browser and on
`{t:"keyframe"}`. The capture card sends pictures all the time (at its own rate, usually 60 a second), so the next
one is the keyframe; a lower frame rate is made by skipping pictures. werift has no H.264 packetizer; the host has its own (RFC 6184 single NAL,
STAP-A, FU-A at 1200-byte payloads). NACK retransmission and RTCP sender reports are werift's.

Picture size and bitrate (`host/node/src/media.mjs`). The bitrate target follows the browser's receiver reports
(loss) and its bandwidth estimate (REMB); a low estimate is ignored while little is being sent (a still screen),
because the estimate can't exceed about 1.5 times what the browser receives. The picture's longest edge is the
smallest of: the preset's `maxEdge`, the viewer's screen (`view`), and what the link carries at full frame rate
(`EDGE_LADDER` / `EDGE_NEEDS_KBPS`: step down after two low readings, up one step after five good ones). The frame
rate is the preset's `fps` (30), raised to its `maxFps` (60) after four readings with room for the picture at 60
(1.5 times its 30-frame needs, at least 1.5 Mbit/s, plus 30%), and back after two short ones. A size or frame-rate
change on the same display updates the running stream and swaps the encoder (no restart, no gap in the sound); `capture` commands carry
the current bitrate target. After the last new picture the Mac repeats it several times a second for 1.5 s so the
encoder can sharpen it, and a picture dropped by rate control is tried again within 40 ms.

Audio: the capture card's sound (AVFoundation, 48 kHz Float32 stereo) is encoded as 20 ms Opus packets (64 kbit/s)
and the host sends them with RTP timestamp steps of 960.

## Binding

After the `control` channel opens, the Mac sends `hi` with a fresh 32-byte `nonce`. Both sides compute

```
bind = SHA-256("farplay bind v1" ‖ nonce ‖ SHA-256(offerSdpText) ‖ SHA-256(answerSdpText))
```

over the SDP texts **exactly as each side sent or received them** (`site/js/shared/bind.js`). The SDPs carry the DTLS
certificate fingerprints WebRTC verifies in its handshake, so a party that substituted either SDP to sit in the middle
makes the two sides compute different values. Every sign-in proof is made over `bind`:

- passkey: the WebAuthn challenge **is** `bind`;
- pairing: `HMAC-SHA256(pairSecret, "farplay pair v1" ‖ bind)`;
- backup: `HMAC-SHA256(opaqueSessionKey, "farplay backup v1" ‖ bind)`.

werift checks that the certificate each viewer presents hashes to the fingerprint in the answer SDP
(`werift/lib/webrtc/src/transport/dtls.js`, `verifyRemoteCertificateFingerprint`; a tampered fingerprint fails the
connection). It does **not** check the DTLS handshake signatures, so it doesn't prove the viewer holds that
certificate's private key. That doesn't weaken Farplay's sign-in, for three reasons. Browsers do fully verify the
certificate the Mac announces and its signature, and with a pin (see Identities) the browser only accepts the Mac's
own certificate. Every proof answers the nonce the Mac sent inside one specific DTLS session, and must come back
inside that same session; a one-tap passkey instead signs the viewer's own certificate, which the viewer only ever
uses with the pinned Mac, and its `r` works once — so a copy is useless elsewhere. And the Mac sends nothing sensitive
before sign-in. Someone who completes a DTLS handshake with the Mac by replaying a viewer's public certificate gets a
session of their own, and the real viewer will never sign that session's nonce. SECURITY.md records this as a known
limitation.

## Control channel: signing in

Mac → viewer first: `{t:"hi", pv, hv, nonce, name, route}`.

**Passkey** (`route:"passkey"`):

1. viewer: `navigator.credentials.get({publicKey: {challenge: bind, rpId, allowCredentials: [known credential] or [],
   userVerification: "required"}})` → `{t:"assert", response}` (`response` = `PublicKeyCredential.toJSON()` shape:
   `{id, rawId, type, response: {clientDataJSON, authenticatorData, signature, userHandle}, clientExtensionResults}`).
2. Mac verifies: the credential is one of its devices; `id` = `rawId`; signature; `type` `webauthn.get`; challenge =
   `bind`; origin is `APP_ORIGIN` (or the test origin); `crossOrigin` false/absent and no `topOrigin`; rpIdHash =
   SHA-256(`RP_ID`); user present and **user verified**; counter not going backwards (0/0 allowed for synced
   passkeys; the new counter is saved after every sign-in); user handle, if sent, = `hostId ‖ sigKey`. The
   `crossOrigin`/`topOrigin` check is Farplay's own: `@simplewebauthn/server` only checks it for sign-in, never for
   registration, and Farplay applies it to both.
3. Mac → `{t:"totp"}`; viewer → `{t:"code", code:"123456"}`; Mac → `{t:"ready", ...}` or
   `{t:"denied", reason, retryAfter?, final}`.

**Backup** (`route:"backup"`, OPAQUE, `@serenity-kit/opaque`, userIdentifier = normalized macName):

1. viewer: `client.startLogin({password})` → `{t:"opaque1", req}`; the Mac counts this as an attempt.
2. Mac: `server.startLogin(...)` → `{t:"opaque2", res}`.
3. viewer: `client.finishLogin(...)`; if it returns nothing the password was wrong: `{t:"opaque-fail"}` and stop.
   Otherwise `{t:"opaque3", fin, proof}` with `proof` = backup HMAC above.
4. Mac: `server.finishLogin(...)`, checks `proof`, then `{t:"totp"}` → `{t:"code"}` → `ready` / `denied`.

**Pairing** (`route:"pair"`, from a pairing link):

1. viewer → `{t:"pair1", pairId, proof}` (pairing HMAC above).
2. Mac checks the link is unexpired and unused → `{t:"pair-options", options}` where `options` is
   `PublicKeyCredentialCreationOptionsJSON`: challenge = `bind`, `rp {id: RP_ID, name: "Farplay"}`,
   `user {id: hostId‖sigKey, name: "Farplay · <macName>", displayName: "Farplay on <macName>"}`, ES256/EdDSA/RS256,
   `residentKey: "required"`, `userVerification: "required"`, `attestation: "none"`, `excludeCredentials` = devices.
3. viewer: `navigator.credentials.create()` (after a tap, so Safari allows it) → `{t:"pair-cred", response, label}`.
4. Mac verifies the registration over `bind`, then `{t:"totp"}` → `{t:"code"}`; on success it saves the device and
   sends `{t:"paired", name, credentialId}` followed by `ready`. A pairing link works once; three bad proofs burn it.

**One-tap sign-in** (`caps: ["quick"]` in the offer; `site/js/shared/bind.js`). When a browser doesn't know which Mac
a passkey is for, asking for it twice (once to read the user handle, once to sign the nonce) is avoided: the browser
makes its WebRTC certificate first and the passkey signs `SHA-256("farplay quick v1" ‖ r ‖ ts ‖ fingerprint)` with a fresh
16-byte `r`, the time `ts` (ms) and the browser's own certificate fingerprint. The user handle names the Mac and its
pin; the browser connects with that certificate, refuses offers that don't match the pin, and on `hi` sends
`{t:"assert", response, quick: {r, ts}}`. The Mac requires that the answer SDP announces exactly one sha-256
fingerprint, recomputes the challenge with it, and accepts each `r` once and `ts` within 3 minutes. Then the code, as
usual.

**Guest link** (`route:"guest"`). The owner can make a link that lets someone watch, never control:
`connect.html#guest=<b64url(guestId ‖ guestSecret ‖ pin)>`, valid for a chosen time (1 minute to 24 hours), one at a
time. It has a meeting point of its own, `farplay/v1/g/<hash(guestId)>` sealed with `HKDF(guestSecret, …, "guest")`, so
it reveals nothing about the Mac's usual address or key. After `hi` the guest sends
`{t:"guest1", proof: HMAC-SHA256(guestSecret, "farplay guest v1" ‖ bind)}` and gets `ready` with `guest: true,
input: false` (no passkey, no code: the link is the pass). Up to 3 guests at once receive the same picture and sound
as the owner's viewer (or the main display when the owner isn't connected); their input and every control message
except `ping` and `keyframe` are ignored. Stopping the link or its running out ends them with `bye removed`.

**Sites.** A Mac accepts passkey sign-ins and pairings only from its list of sites: `https://faarisaahmed.github.io`
always, its own Worker relay's address once that relay is saved (the relay serves the site too), plus any the owner
added in Setup (`config.sites`: `{origin, url}`, https and a domain name only). A passkey
belongs to one site's domain (its RP ID, the origin's hostname), so each device is paired once per site: `pair1`
carries the viewer's `origin`, the Mac answers with creation options for that site's RP ID (or `denied origin`), and
every registration and assertion is verified against the origin in its signed client data and that site's RP ID.
Devices remember their RP ID; removing a site removes the devices paired there. Pairing links are made for a chosen
site (`pairStart(site)`), by default the Mac's own relay's site when it has one, otherwise the official site; devices
paired before sites had their own RP IDs stay on
`faarisaahmed.github.io`. The backup route has no origin check (the Mac can't see where a password was typed).

**Codes are the owner's choice.** Settings `codeWithPasskey`, `codeWithBackup` and `codeWithPairing` (all on by
default) say whether the 6-digit code follows a passkey, the backup password and a pairing passkey. With one off, the
Mac sends `ready` (pairing: `paired`, then `ready`) straight after the step before, with no `totp`; viewers accept
either. Switching one on needs the authenticator app set up; with all three off the app is optional.

**Limits.** Five wrong 6-digit codes on a route lock that route for 1 minute, doubling per further failure up to 1
hour; a success resets it. A failed passkey step never counts (a signature can't be guessed, and counting it would
let anyone with `sigKey` lock the owner out); backup sign-in counts each password attempt. Passkey, pairing and backup
have separate counters, so a stranger guessing at the backup route or someone with a pairing link can't lock the
owner's passkeys. Hellos are limited per topic (host topic: passkey and pairing; name topic: backup), 20 a minute and
3 sessions signing in at once each, and a session whose viewer hasn't answered the offer within 15 s is dropped. TOTP codes are accepted for the previous, current and
next 30-second step, and each step only once.

`ready`: `{t:"ready", name, hv, quality, audio, volume, pad}` (`pad`: Farplay Pad's state, as in `status`) or, for a
guest, `{t:"ready", name, hv, quality, audio, guest: true}`.

## Control channel: during a session

viewer → Mac: `{t:"quality", preset}` (`smooth` 720p60 | `balanced` 1080p60, smaller on a slow link | `sharp` 1080p60
always), `{t:"volume", v}` (how loud the game is in what is sent, 0–1.5; saved), `{t:"view", edge}` (the longest edge
of the picture on the viewer's screen in device pixels: the Mac never sends a bigger picture than that),
`{t:"keyframe"}`, `{t:"pad-pair"}` (ask the Pad to pair with the console, which must be on Controllers › Change
Grip/Order), `{t:"ping", n, ts}`, `{t:"bye"}`. A guest may only send `ping` and `keyframe`.

Mac → viewer: `{t:"pong", n, ts}`, `{t:"status", link: "good"|"slow", kbps, fps, width, height, pad?, volume?}` every
2 s (`pad`, not for guests: `{set, found, address, name, version, console: connected|connecting|pairing|unpaired|error|unknown, paired, error}`),
`{t:"error", code, message}` (`no-camera-permission`, `no-capture-card`, `capture-failed`), `{t:"bye", reason}`.
A session with no button pressed for `idleMinutes` (default 60; 0 = never) ends with `bye idle`.

## Controller channel

viewer → Mac on `pointer` (unordered): `{t:"pad", n, b, s: [lx, ly, rx, ry], r?}`. `n` is a sequence number
(0–65535, wrapping; older ones are dropped), `b` the buttons (bit 0 A, 1 B, 2 X, 3 Y, 4 L, 5 R, 6 ZL, 7 ZR, 8 −, 9 +,
10 Home, 11 Capture, 12 left stick press, 13 right stick press, 14–17 D-pad up, down, left, right), sticks
−32767..32767 with up and right positive. The viewer sends a state at once on every change and every 50 ms while
anything is held; `r: true` on `input` (reliable) lets go of everything (page hidden, controller gone, leaving). The
host forwards states to the Pad (`docs/PAD-PROTOCOL.md`), repeats the last one every 100 ms, and lets go of
everything when the viewer has been quiet for 400 ms or leaves. Only the signed-in owner's states are forwarded.

## App ⇄ host process (IPC)

The Swift app starts the Node host as a child process and talks to it over the child's stdin (app → host) and
stdout (host → app). stderr is the host's log. Every frame is `[u32 big-endian length of the rest][u8 type][payload]`.

| Type | Direction | Payload |
|---|---|---|
| `0x01` HELLO | app → host | JSON `{app, version, ipc: 1, macos, synthetic, permissions: {camera, microphone}, devices: {video, audio}, loginItem}` (`devices`: `[{id, name, card}]`, `card` when it looks like a capture card) |
| `0x02` VIDEO | app → host | `u8 flags` (bit 0 keyframe) · `u64 BE pts µs` · H.264 Annex-B access unit (SPS/PPS before every keyframe) |
| `0x03` AUDIO | app → host | `u64 BE pts µs` · one Opus packet (20 ms, 48 kHz stereo) |
| `0x04` EVENT | app → host | JSON event (below) |
| `0x10` COMMAND | host → app | JSON command (below) |

Events (`e`): `permissions {camera, microphone}`, `devices {video, audio}` (a capture card was plugged in or out),
`capture-started {width, height, fps, profile, device}`, `capture-stopped {reason}`, `capture-error {code, message}`
(`no-camera-permission | no-capture-card | capture-failed`), `login-item {on, status, error?}`, `menu {action}`
(`pause | resume | disconnect | backup-on | backup-off | keep-awake-on | keep-awake-off | login-item-on |
login-item-off | check-updates | update | restart | quit`), `permission-reset {which, ok, error?}`,
`relaunch {ok, error}` (only when it couldn't), `log {level, message}`.

Commands (`c`): `capture {on, device?, audioDevice?, maxEdge, fps, kbps, audio, profile?, maxQp?, volume?}`
(`device`: the capture card's id, else the one that looks like a capture card; never the Mac's own camera by itself),
`volume {volume}`, `devices {}` (asks for a `devices` event), `keyframe {}`, `bitrate {kbps}`,
`session {active, viewer?, route?}` (menu light, notification, keeps the Mac awake while active),
`status {state, text, macName, setupUrl, settings, update?, restart?}` (menu bar contents), `notify {title, body}`,
`permissions {}` (asks for a `permissions` event), `request-permission {which}` (`camera | microphone`: macOS's prompt
the first time, else System Settings), `reset-permission {which}` (`tccutil reset`, then asks again), `relaunch {}`
(neither of these three runs in test runs), `open-url {url}`, `login-item {on}`, `keep-awake {on}`, `uninstall {}`,
`quit {}`.

`state` is one of `starting | ready | needs-setup | offline | paused | connected | error`.

## Setup page (local only)

The host serves Setup on `http://127.0.0.1:<random port>/` and only answers requests that carry its random key
(`?k=` on the first load, then the `X-Farplay-Key` header), whose `Host` is `127.0.0.1:<port>` or `localhost:<port>`,
and — for POSTs — whose `Origin` matches. The app's "Open Setup…" menu item opens that URL. The API is under `/api/`;
see `host/node/src/setup-server.mjs`.

**Updates.** The host asks GitHub for the latest release a minute after starting, then daily (every six hours with
the `autoUpdate` setting on). Installing runs `site/install.sh --update`, which quits Farplay (`pgrep`/`pkill -a`: the
script runs from inside Farplay, and without `-a` they skip their own ancestors), replaces the app only once it has
exited, and opens it again. Every half minute the host also reads the version of the Farplay.app on disk: a different
one from the version running means an update that couldn't restart Farplay, so Setup and the menu bar offer "Restart
to finish updating", and once nobody has been connected, signing in, pairing or holding a guest link for two minutes
the host restarts Farplay itself, only into a copy signed like the running one (it keeps Camera and
Microphone). With `autoUpdate` on, a new release is installed the same way, while idle. Neither is tried again
for the same version for 30 minutes (restart) or 6 hours (update).

Pairing links look like `https://faarisaahmed.github.io/farplay/connect.html#pair=<b64url(hostId ‖ sigKey ‖ pairId ‖ pairSecret ‖ pin)>`
(the pin is missing from links made by Farplay 0.1) and expire after 10 minutes.

## Test mode

With `FARPLAY_TEST=1` the host also honours `FARPLAY_HOME`, `FARPLAY_SECRETS=file`, `FARPLAY_BROKERS` (comma list),
`FARPLAY_TEST_ORIGIN` (an extra accepted origin such as `http://localhost:8765`), `FARPLAY_RP_ID`, `FARPLAY_SITE` (base for
pairing links), `FARPLAY_SETUP_PORT`, `FARPLAY_SETUP_KEY` and `FARPLAY_ICE` (`none` = host candidates only), and exposes
`GET /api/test/state` and `GET /api/test/pad-echo` (the controller states sent to the Pad), and with
`FARPLAY_TEST_PAD_PORT` sends them to a stand-in Pad on 127.0.0.1. The website accepts `?brokers=` and `?test=1` only when served
from `localhost` or `127.0.0.1`. The app accepts `--synthetic` (moving test pattern and a test tone instead of the
capture card), `--devices` (list the inputs and exit), `--no-ui` (no menu bar item),
`--node <path>` and `--host <path>` (development).
