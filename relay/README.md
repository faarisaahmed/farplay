# Farplay's Worker relay

For networks that block direct connections (some school, office and hotel Wi-Fi), Farplay can go through a relay on
your own free Cloudflare account. It passes encrypted bytes between your Mac and your browser, helps them find each
other, and serves the website from its own address (`https://farplay-relay.<you>.workers.dev/`), which helps where
only `*.workers.dev` gets through. Everything it carries is end-to-end encrypted by Farplay: the relay can't see your
game or your controls.

## Deploy

```
cd relay
npm ci
npx wrangler login
npx wrangler deploy
```

Then in Farplay's **Setup** on your Mac, open **Relay without a card**, paste the address wrangler printed and choose
**Check and save**. The first Mac to save a relay owns it; only that Mac can use it.

To give a relay a new owner, delete it (`npx wrangler delete`) and deploy it again, or set your own secret with
`npx wrangler secret put RELAY_SECRET` (64 hex characters).

After website changes, deploy again so the relay's copy of the site is current.

## On your own computer instead

`relay/node/server.mjs` is the same relay as a plain Node.js server (with an optional Cloudflare Quick Tunnel); see
`relay/node/README.md`.

## Tests

`tests/e2e/relay.test.mjs` runs the real relay under `wrangler dev` with the real host and website.
