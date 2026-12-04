# Farplay relay

Some Wi-Fi (schools, offices, hotels) won't let your phone and your Mac connect directly. The relay gets around that.
It is a small Cloudflare Worker that you put on your own free Cloudflare account, and it does three jobs:

- carries the game, sound and buttons between the Mac and the player as encrypted WebSocket traffic;
- acts as a meeting point, so the two ends can find each other when the public brokers are blocked;
- serves its own copy of the Farplay website at `https://farplay.<your-subdomain>.workers.dev/`, for networks where
  `*.workers.dev` is about the only thing that gets through.

Farplay encrypts everything end to end before it reaches the relay, so neither the Worker nor Cloudflare can see the
game or what you press. The details are in [PROTOCOL.md, Worker relay](../docs/PROTOCOL.md#worker-relay) and
[SECURITY.md](../SECURITY.md).

## Putting it online

You need Node.js and a Cloudflare account (the free plan is enough). From a copy of this repository:

```
cd relay
npm ci
npx wrangler login
npx wrangler deploy
```

When it finishes, wrangler shows the relay's address. On the Mac, open Setup, go to **Worker relay**, paste the
address and press **Check and save**. The relay belongs to whichever Mac saves it first; from then on no other Mac
can run connections through it.

Changed the website? Run `npx wrangler deploy` again so the relay's copy matches.

**Handing it to a different Mac.** Either remove it with `npx wrangler delete` and deploy again, or choose the secret
yourself (a 64-character hex string) and set it with `npx wrangler secret put RELAY_SECRET`.

## Running it on your own computer

`relay/node/` is the same relay written as an ordinary Node.js server, mainly to stand in when the Worker can't. See
[relay/node/README.md](node/README.md).

## Tests

`tests/e2e/relay.test.mjs` starts the relay with `wrangler dev` and runs the real host and website through it.
