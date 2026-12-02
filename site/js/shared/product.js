// Farplay's own settings for the shared protocol (core/protocol): where Farplay's website lives (passkeys are made for
// RP_ID, and Macs accept sign-ins from APP_ORIGIN) and Farplay's own meeting points, so a Farplay viewer and a Roost PC
// never find each other by accident. The only file in this folder that is Farplay's: the rest is copied from
// core/protocol by core/sync.mjs, and must be changed there.
export const APP_ORIGIN = 'https://faarisaahmed.github.io';
export const RP_ID = 'faarisaahmed.github.io';
export const SITE_URL = 'https://faarisaahmed.github.io/farplay/';
export const CONNECT_URL = 'https://faarisaahmed.github.io/farplay/connect.html';
export const TOPIC_PREFIX = 'farplay/v1/';
export const CLIENT_PREFIX = 'farplay-';
