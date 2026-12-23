# Other people's code in Farplay

Farplay is Apache 2.0. These pieces come from elsewhere and stay under their own licences.

## Shipped with Farplay

| What | Used for | In Farplay | Licence |
|---|---|---|---|
| [werift](https://github.com/shinyoshiaki/werift-webrtc) 0.25.0 | WebRTC on the Mac | npm dependency of `host/node`, built into the app's host bundle | MIT |
| [@simplewebauthn/server](https://github.com/MasterKale/SimpleWebAuthn) 14.0.3 | Checking passkeys | npm dependency of `host/node`, built into the app's host bundle | MIT |
| [@serenity-kit/opaque](https://github.com/serenity-kit/opaque) 1.1.0 | The backup password (OPAQUE, as WebAssembly) | npm dependency of `host/node`; a copy for the website in `site/js/vendor/opaque/` | MIT (`site/js/vendor/opaque/LICENSE`) |
| [qrcode-generator](https://github.com/kazuhikoarase/qrcode-generator) by Kazuhiko Arase | QR codes on the Setup page | copied into `host/node/setup/vendor/qrcode.js` | MIT (see the top of the file) |
| [Node.js](https://nodejs.org) 24 (official build) | Runs the host inside the app | `Farplay.app/Contents/Helpers/node` | MIT, plus the licences in Node's own LICENSE file |

The npm packages above bring their own dependencies with them; `host/node/package-lock.json` lists every one.

## Fetched when you install

| What | Used for | Where | Licence |
|---|---|---|---|
| [NXBT](https://github.com/Brikwerk/nxbt) 0.1.4 | Farplay Pad: being a Pro Controller over Bluetooth | downloaded from PyPI by `pad/install.sh` into `/opt/farplay-pad` on the Raspberry Pi | MIT |
| BlueZ, Python 3, python3-dbus, python3-cryptography, alsa-utils | Bluetooth, Python, encryption and sound on the Pi | installed by `pad/install.sh` from Raspberry Pi OS's own packages | their own (BlueZ and alsa-utils are GPL 2.0) |
| [ws](https://github.com/websockets/ws) 8.18.3 | WebSockets in the Node.js relay | npm dependency of `relay/node`, only if you run it | MIT |
| [Wrangler](https://github.com/cloudflare/workers-sdk) | Deploying the relay Worker | dev dependency of `relay/`, only if you deploy it | MIT or Apache 2.0 |

## Where Farplay started

Farplay's connection and sign-in engine began as a fork of [Perch](https://github.com/Just-Rice/perch) by Just-Rice
(Apache 2.0), as the copyright line in `LICENSE` says.
