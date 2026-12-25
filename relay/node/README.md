# Farplay relay on Node.js

`server.mjs` speaks exactly the same protocol as the Cloudflare Worker in `../src/index.js`, and serves the website
too, but as a plain Node.js program. Your Mac is a fine place for it: Farplay needs the Mac switched on anyway.

Its main job is to be a **standby** for the Worker. Cloudflare's free plan has a daily limit, and once a day's use runs
out the Worker stops answering. If the Mac knows about a standby relay holding the same secret, it names the standby in
new offers whenever the Worker is down.

## Reaching it through zrok (the address stays the same)

```sh
cd relay/node
npm ci
RELAY_SECRET=<your Worker relay's secret> PORT=8788 node server.mjs
zrok2 share public http://127.0.0.1:8788 --headless -n public:<your name>
```

[zrok](https://zrok.io) gives the relay a public `https://…zrok.io` address. Setup has no button for this yet: call
the Setup API's `workerRelayBackupSet` with that address. The Mac checks the standby knows the secret, adds it as a
meeting point, and adds its address to the sites devices can sign in from.

## Reaching it through a Quick Tunnel (no account)

```sh
RELAY_SECRET=<your Worker relay's secret> QUICK_TUNNEL=1 node server.mjs
```

This needs `cloudflared` installed. The relay launches it, and Cloudflare hands out a free address of the form
`https://<random words>.trycloudflare.com` that changes whenever the tunnel restarts; `GET /v1/public` returns the
current one. Because of that, you give the Mac the relay's **local** address instead, by calling
`workerRelayTunnelSet` with `http://127.0.0.1:8788`; the Mac then asks it for the public address each time an offer
needs the standby. A changing address can't hold passkeys or serve as a meeting point, so devices keep signing in
where they always do (the main relay's site) while just the game's traffic takes the tunnel. Cloudflare only promises
Quick Tunnels for trying things out; for a standby you can count on, use zrok.

## Settings

All from the environment:

| Variable | Default | Meaning |
|---|---|---|
| `PORT` | `8788` | Port to listen on |
| `HOST` | `127.0.0.1` | Address to listen on |
| `RELAY_SECRET` | none | The secret, as 64 hex characters. If unset, ownership goes to whichever Mac claims the relay first, and its secret is stored in `RELAY_DATA/secret` |
| `RELAY_DATA` | `~/.farplay-relay` | Where that secret is kept |
| `SITE_DIR` | `../../site` | The website to serve |
| `QUICK_TUNNEL` | off | `1` starts a Cloudflare Quick Tunnel |
| `CLOUDFLARED` | `cloudflared` from the PATH | The cloudflared program to run |

## Tests

`FARPLAY_E2E_RELAY_NODE=1 node --test tests/e2e/relay.test.mjs` (from the top of the repository) runs the relay tests
against this server instead of the Worker.
