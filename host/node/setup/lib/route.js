// How the connection of the session now running goes, in words. The Setup page can't load the website's shared code,
// so this is a copy of ROUTE_WORDS in site/js/shared/route.js; a test keeps them the same.
export const ROUTE_WORDS = Object.freeze({
  lan: 'Straight across your home network',
  internet: 'Straight over the internet',
  turn: 'Via the Cloudflare TURN relay',
  worker: 'Via your Worker relay',
});
