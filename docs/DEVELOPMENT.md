# Working on Farplay

## Where things are

| Folder | Holds |
|---|---|
| `site/` | The website published on GitHub Pages. `index.html` is the front page, `connect.html` signs you in and shows the game; `install.sh` and `uninstall.sh` are the Mac installer and remover |
| `site/js/shared/` | Code the website and the host both run: the MQTT client, sealed meeting points, the sign-in binding, and the constants (`proto.js`, `product.js`) |
| `host/app/` | The Mac app, a Swift package: capture card picture and sound, H.264 and Opus, the menu bar |
| `host/node/` | The host the app starts. `src/` has rendezvous, WebRTC, sign-in, the Setup server and the Pad link (`padlink.mjs`); `setup/` is the Setup page; `test/` its tests |
| `host/scripts/` | Building and releasing: `make-app.sh` puts Farplay.app together, `set-version.sh`, `alpha.sh`, and the signing helpers |
| `pad/` | Farplay Pad for the Raspberry Pi: the `farplay_pad/` package, `install.sh`, and `build.sh`, which wraps both into one `pad.sh` |
| `relay/` | The relay Worker; `relay/node/` is the same relay as a plain Node.js server |
| `scripts/build-site.mjs` | Makes the publishable website in `dist-site/`: `site/` plus `pad.sh` |
| `tests/site/`, `tests/e2e/` | Website tests, and end-to-end tests that join the website, the host, the app and the relay |
| `docs/` | `PROTOCOL.md` and `PAD-PROTOCOL.md`. When the wire format changes, update these first |

Commands below are run from the top of the repository unless they `cd` somewhere.

## Running it yourself

Build the app, then point it at the host source and at whatever Node.js you have (22 or newer):

```
swift build -c release --package-path host/app
host/app/.build/release/Farplay --node "$(command -v node)" --host host/node/src/main.mjs
```

Handy switches:

- `--synthetic`: a moving test pattern and a tone instead of a capture card, so no card and no permissions are needed.
- `--devices`: print the video and sound inputs the app can see (is the card there?) and quit.
- `--no-ui`: hides the menu bar item and skips notifications.
- `--selftest`: run the app's built-in checks and quit.

`Farplay --help` prints the full list. Started from Terminal, the app runs under Terminal's Camera and Microphone
permissions; started with `open`, Farplay.app needs its own.

To try the website against a local host, serve `site/` and open `http://localhost:8765/connect.html`:

```
python3 -m http.server 8765 --bind 127.0.0.1 --directory site
```

On `localhost` and `127.0.0.1` only, the website reads a few switches from the address: `?test=1`,
`?brokers=ws://127.0.0.1:<port>/mqtt` (a local broker instead of the public ones), `?transport=relay` (with `?test=1`:
go straight to the Worker relay) and `?demo=1` (the game viewer with a test picture, no Mac needed). The host has
matching test settings (`FARPLAY_HOME`, `FARPLAY_BROKERS`, `FARPLAY_TEST_ORIGIN`, `FARPLAY_RP_ID` and others; see "Test
mode" in [PROTOCOL.md](PROTOCOL.md#test-mode)), and ignores all of them unless `FARPLAY_TEST=1` is set too.

## Tests

The tests stay off the internet and need no real passkey, card or Switch. `tests/e2e/broker.mjs` is a local MQTT
broker, `tests/e2e/cdp.mjs` gives every Chrome tab a virtual authenticator, the app runs with `--synthetic`, and a
stand-in Pad listens on 127.0.0.1.

| What | Command |
|---|---|
| Host | `(cd host/node && node --test --test-concurrency=1 'test/*.test.mjs')` |
| Website | `node --test --test-concurrency=1 'tests/site/*.test.mjs'` |
| Farplay Pad | `python3 -m unittest discover -s pad/test` |
| Website + host, all sign-in routes | `node --test --test-concurrency=1 tests/e2e/full.test.mjs` |
| The same with the real app | `swift build -c release --package-path host/app && node --test tests/e2e/app.test.mjs` |
| The relay (needs `npm ci` in `relay/`) | `node --test --test-concurrency=1 tests/e2e/relay.test.mjs` |
| A capture card on the Pi, with the real app (needs Python's `cryptography`) | `node --test tests/e2e/picard.test.mjs` |
| The app on its own: self-test, IPC, real capture, the bundle | `host/app/test/run.sh` |

Set `FARPLAY_E2E_APP=/path/to/Farplay.app` to run `tests/e2e/app.test.mjs` against a built app with its own Node and
host, and `FARPLAY_E2E_RELAY_NODE=1` to run the relay tests against `relay/node` instead of the Worker. Browser tests
take a while; `caffeinate -i` in front keeps the Mac awake.

## Releasing

1. Set the version with `host/scripts/set-version.sh 0.2.0`, which updates Info.plist, the version built into the
   app, and the host's `package.json`.
2. Commit that change, then tag and push it: `git tag v0.2.0 && git push origin main v0.2.0`.
3. The tag starts `.github/workflows/release.yml` on a GitHub Mac. It builds Farplay.app for Apple silicon and Intel,
   signs the app using Farplay's own certificate (kept in the `FARPLAY_SIGNING_P12` and
   `FARPLAY_SIGNING_P12_PASSWORD` secrets), then puts `Farplay-0.2.0.zip` and its `.sha256` file on the release.
   Both the installer and the update check inside the app find it from there.

### Test builds

`host/scripts/alpha.sh` turns what is committed into a test build of the next version: it tags `v0.3.4-alpha.1` (the
next one gets `.2`, and so on), waits while the release workflow builds and signs it and puts it up as a pre-release,
then updates this Mac to it as soon as nobody is playing. `--now` installs without waiting; `--no-install` only
publishes.

Because a test build is signed with the real certificate, the Mac keeps Farplay's permissions, which is not true of
something built locally with `make-app.sh`. The update check skips pre-releases; to install one, name its exact
version in the install command, as in `curl -fsSL …/install.sh | FARPLAY_VERSION=0.3.4-alpha.1 bash`. When 0.3.4
proper comes out, Macs running its test builds get the normal update offer. A test build doesn't publish website
changes; those go live when `main` is pushed.

### The signing certificate

`host/scripts/signing-cert.sh` makes Farplay's self-signed code-signing certificate, and it is meant to last forever.
macOS remembers Farplay's Camera and Microphone permissions against it; a new certificate would make every user allow
them again. Store the `.p12` file and its password somewhere safe with a backup, and keep both out of git.
