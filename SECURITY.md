# Security

Signing in to Farplay means seeing your game and holding the controller of your Switch. That is worth protecting, so
here is how Farplay does it, the weak spots we know about, and how to tell us about a new one.

## Found a problem?

Tell us privately: in this repository on GitHub, go to **Security**, then **Report a vulnerability**. Please keep it
out of public issues until it's fixed. Farplay is made in spare time, so a reply can take a few days.

## What keeps strangers out

**Every check is on your Mac.** The website only collects what you type and what your passkey signs; Farplay itself,
running at home, makes every decision. Until a player has passed, the Mac sends no picture or sound and ignores every
button.

**Passkey, then code.** First comes a passkey: your phone's face or fingerprint unlock, Touch ID, or a hardware key.
Then, unless you say otherwise, six digits from an authenticator app. Setup's **Where codes are needed** lets you drop
the code for passkeys, the backup password or pairing; with the code on, it can't be skipped. Passkeys are made for
`faarisaahmed.github.io`, so the browser won't use them on a look-alike site.

**A sign-in only counts on the connection it was made on.** Right after connecting, the Mac sends a fresh random
number. Every sign-in proof covers that number and both sides' connection descriptions (SDPs), which name the
certificates that encrypt the connection. If someone in the middle swapped a certificate to listen in, the two sides
would disagree and the proof would fail. The full story is under Binding in [PROTOCOL.md](docs/PROTOCOL.md#binding).

**New devices need you at the Mac.** Pairing a phone or laptop starts from a link that Setup shows on the Mac. It is
good for one device and ten minutes, and the 6-digit code comes after it.

**Guessing gets slow fast.** After five wrong codes, that way in (passkey, pairing or backup password) is shut for a
minute, then two, four and so on up to an hour. Each code works only once. The three ways in are counted separately,
so someone hammering the backup password or holding an old pairing link can't shut your own passkeys out.

**Nothing readable passes through anyone else.** To meet, Farplay and the website leave notes for each other on free
public MQTT brokers, and every note is sealed with AES-GCM first. The game, sound and buttons then go straight between
Mac and browser, encrypted by WebRTC (DTLS-SRTP).

**You'll know.** A game starting lights up Farplay's menu bar icon and puts a notification on the Mac.
Only one person plays at a time; a new sign-in pushes the old one off. To cut someone off right away, use Setup or
the menu bar.

**Your secrets live in your Keychain.** That's where the Mac keeps the authenticator secret, the meeting-point key and
the backup password's server key. For each paired device it stores only the passkey's public key. The backup password
itself is kept nowhere and never leaves the browser; OPAQUE is how the browser proves it was typed correctly.

**The controller link is signed too.** The Mac and Farplay Pad share a random 32-byte key, set when you install the
Pad. Every message between them carries an HMAC and a timestamp, and anything that fails the check, or is old or
repeated, is dropped ([PAD-PROTOCOL.md](docs/PAD-PROTOCOL.md)).

## What Farplay can't fully protect against

**Other sites on `faarisaahmed.github.io`.** Browsers treat everything under that address as one site. A bad page
published there could dress up as Farplay. To get anywhere it would still need you to approve your passkey and type
your code, so be suspicious of prompts you didn't expect.

**Knowing it's really your Mac.** Since Farplay 0.2, a fingerprint of the Mac's certificate travels inside every passkey
and pairing link, and the website hangs up on any Mac whose certificate doesn't match it. Devices paired with
0.1 lack this; pairing them again adds it. The backup password route doesn't have it either; there, the password check
itself (OPAQUE) is what a fake Mac can't get through.

**Spectator links.** A spectator link lets whoever has it see and hear your game until the time you
picked (a day at most) is up or you end it. Up to three people can watch at once. They can never press a button, and the
link reveals nothing about how else to reach your Mac. Anyone it gets forwarded to can watch too.

**Extra sign-in addresses.** Setup's **Sign-in addresses** lets you add a site of your own, for hosting the Farplay
website yourself. Whoever runs one of those sites can read your typing on it and take over the game while you're
signed in. Only add a site if you would hand its owner your controller, and keep web proxies and "unblockers" off the list:
everything you do on the page passes through them.

**Lost devices and leaked pairing links.** Once you remove a device, its passkey is useless, though the device still
remembers where your Mac is. It can't sign in and can't lock you out; it can only keep knocking. If that bothers you,
**Start over** in Setup resets the Mac's identity, and everything old stops working.

**werift skips one DTLS check.** werift, which handles WebRTC on the Mac, makes sure the browser's certificate is the
one named in the session's SDP. It skips one thing: the handshake signature, which would show that the browser
really owns the private key behind it. Farplay doesn't depend on it: the browser fully checks the Mac's certificate (and, from
0.2, its pin); each proof signs a random number that the Mac sent through one particular encrypted session, and is
only accepted back through that session; and nothing private leaves the Mac until sign-in is done. Binding in
[PROTOCOL.md](docs/PROTOCOL.md#binding) explains more.

**The Worker relay, if you deploy one.** Some networks block WebRTC. For those, a relay Worker deployed on your
Cloudflare account can tunnel the whole session through a WebSocket. Farplay encrypts everything end to end inside it:
a fresh ECDH key pair for each connection, AES-GCM, and a counter on every message so nothing can be repeated, lost or
shuffled without the other end noticing. The Mac's key is signed by its pinned certificate, and sign-in proofs cover
the relay offer and relay answer just as they cover WebRTC's SDPs. What Cloudflare and the Worker can see: encrypted
bytes, how many and when, and the IP addresses at both ends. Only the Mac that claimed the relay can open connections
on it, so nobody else can spend your free allowance. Someone who learns a room name could at most join it in the
viewer's seat, where they can neither decrypt nor forge a thing. The relay doubles as a meeting point and as a spare
address for the website. As a meeting point it is no different from the public brokers: sealed notes only, though any
Farplay user may post to it, up to its limits. Its website is whatever was in the folder you deployed from, so use a clean checkout
of Farplay. Signing in with one tap needs WebRTC, so it isn't available this way. The details are in the Worker relay section of
[PROTOCOL.md](docs/PROTOCOL.md#worker-relay).

**The backup password.** It's the weakest way in: unlike a passkey, a password can be typed into a fake site or seen
over your shoulder. So it's off until you turn it on, a 6-digit code has to follow it (unless you switch that
off), and the Mac sends a notification every time it's used. An `about:blank` tab hides the real address, so use
only a passkey in one of those.

**A Mac name you picked yourself.** Farplay makes up a name like `harbor-3907-kazoo`, picked from some 590 million. Setup
lets you choose your own instead and warns against it, because a name like `sams-macbook` is easy to guess. The name
doubles as the backup password's username, and the backup route's meeting point is derived from it, so a guessed name
lets someone start trying passwords. Each guess still needs a 6-digit code (if you left it on), failures lock that
route, and you get a notification. Passkeys don't use the name, and while the backup password is off, the Mac isn't listening
under that name at all.

**What the brokers see.** A public broker can tell when someone contacts a Mac, the rough size of each sealed message,
and the IP addresses at both ends. The free STUN servers that tell each end its own public address see those
addresses too.

**No Apple Developer ID.** Farplay signs itself with a certificate we made, and Apple doesn't vouch for it, so macOS
can't tell you who it's from. Get it only through the install command in the README or this repository's releases,
and read what you run.

**Camera and Microphone permission.** macOS treats the capture card as a camera and its sound as a microphone, so
Farplay asks for both. It opens only the capture card and the sound input picked in Setup (the card's own by
default), and whoever is signed in sees and hears exactly what those carry.

**A capture card on the Raspberry Pi.** Its picture and sound cross your home network to the Mac, encrypted
(ChaCha20-Poly1305) with keys made for each connection from the pad key, after both ends have proved they hold it. The
service that reads the card doesn't run as root, opens the card only while your Mac is connected, and sends to nobody
without the key. A webcam plugged into the Pi is never used unless you pick it in Setup.

**Nobody genuine asks for your pairing link.** Never pair a device for someone else, and never read out your code.
