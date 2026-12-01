// The host's settings that come from its environment rather than from config.json.
//
// In normal use none of these can be changed: the host only accepts sign-ins from the real website, makes passkeys
// for the real RP ID and uses the public brokers. Test overrides are honoured ONLY when FARPLAY_TEST=1, so a stray
// environment variable can never point a real Mac at some other website or broker. See docs/PROTOCOL.md, "Test mode".
import { parseNetem } from './netem.mjs';
import { randomBytes } from 'node:crypto';
import { APP_ORIGIN, RP_ID, CONNECT_URL, BROKERS, ICE_SERVERS } from '../../../site/js/shared/proto.js';
import { toB64url } from '../../../site/js/shared/bytes.js';
import { defaultHome } from './store.mjs';
import pkg from '../package.json' with { type: 'json' };

export const HOST_VERSION = pkg.version;

function originOf(value, name) {
  let u;
  try { u = new URL(value); } catch { throw new Error(`${name} is not a URL: ${value}`); }
  if (!/^https?:$/.test(u.protocol)) throw new Error(`${name} must be http(s): ${value}`);
  return u.origin;
}

function brokerList(value) {
  const list = value.split(',').map(s => s.trim()).filter(Boolean);
  for (const b of list) {
    if (!/^wss?:\/\//.test(b)) throw new Error(`FARPLAY_BROKERS entries must be ws:// or wss:// URLs: ${b}`);
  }
  if (!list.length) throw new Error('FARPLAY_BROKERS is empty');
  return list;
}

export function loadConfig(env = process.env) {
  const test = env.FARPLAY_TEST === '1';
  // Reads a test-only variable; always undefined outside test mode.
  const t = name => (test && env[name] !== undefined && env[name] !== '') ? env[name] : undefined;

  const setupPort = t('FARPLAY_SETUP_PORT') !== undefined ? Number(t('FARPLAY_SETUP_PORT')) : 0;
  if (!Number.isInteger(setupPort) || setupPort < 0 || setupPort > 65535) throw new Error('FARPLAY_SETUP_PORT must be a port number');

  const iceNone = t('FARPLAY_ICE') === 'none';
  // The app tells us its version so viewers see it before the app's HELLO arrives. Only a plain version is taken.
  const appVersion = /^[0-9]{1,4}\.[0-9]{1,4}\.[0-9]{1,6}([-+][0-9A-Za-z.-]{1,40})?$/.test(env.FARPLAY_APP_VERSION ?? '')
    ? env.FARPLAY_APP_VERSION : null;
  return Object.freeze({
    test,
    version: HOST_VERSION,
    appVersion,
    home: t('FARPLAY_HOME') ?? defaultHome(),
    secrets: t('FARPLAY_SECRETS') === 'file' ? 'file' : 'keychain',
    brokers: t('FARPLAY_BROKERS') ? brokerList(t('FARPLAY_BROKERS')) : [...BROKERS],
    // Sign-ins are accepted from these origins only.
    origins: [APP_ORIGIN, ...(t('FARPLAY_TEST_ORIGIN') ? [originOf(t('FARPLAY_TEST_ORIGIN'), 'FARPLAY_TEST_ORIGIN')] : [])],
    rpId: t('FARPLAY_RP_ID') ?? RP_ID,
    // Pairing links are `${site}#pair=...`.
    site: t('FARPLAY_SITE') ?? CONNECT_URL,
    setupPort,
    setupKey: t('FARPLAY_SETUP_KEY') ?? toB64url(randomBytes(24)),
    // FARPLAY_ICE=none: host candidates only, plus loopback so tests work on a Mac with no network.
    iceServers: iceNone ? [] : ICE_SERVERS,
    iceLoopback: iceNone,
    // FARPLAY_TEST_NETEM: a pretend slow, jittery or lossy link for what the Mac sends (src/netem.mjs).
    netem: parseNetem(t('FARPLAY_TEST_NETEM')),
    // FARPLAY_TEST_PAD_PORT: a stand-in Farplay Pad on 127.0.0.1 at this port (tests/e2e).
    padPort: /^\d{2,5}$/.test(t('FARPLAY_TEST_PAD_PORT') ?? '') ? Number(t('FARPLAY_TEST_PAD_PORT')) : null,
    logLevel: ['debug', 'info', 'warn', 'error'].includes(env.FARPLAY_LOG) ? env.FARPLAY_LOG : (test ? 'debug' : 'info'),
    // Host tests drive the controller over this extra file descriptor (src/test-rpc.mjs).
    testRpcFd: testRpcFd(t('FARPLAY_TEST_RPC_FD')),
  });
}

function testRpcFd(value) {
  if (value === undefined) return null;
  const fd = Number(value);
  if (!Number.isInteger(fd) || fd < 3 || fd > 255) throw new Error('FARPLAY_TEST_RPC_FD must be a file descriptor number from 3 up');
  return fd;
}
