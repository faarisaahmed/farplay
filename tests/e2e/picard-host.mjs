// A tiny stand-in for the host process, for tests/e2e/picard.test.mjs: Farplay (the real app) starts it, it asks for
// the capture card on the "Pi", collects what comes back for a few seconds, and writes a report.
import { writeFileSync } from 'node:fs';
import { FrameReader, encodeJson, T } from '../../host/node/src/ipc.mjs';

const { pi, out, seconds } = JSON.parse(process.env.FARPLAY_PICARD_TEST);
const reader = new FrameReader();
const report = { hello: null, events: [], video: [], audio: 0, firstAudio: null, lastAudio: null };
const pictures = [];
const command = (c, extra = {}) => process.stdout.write(encodeJson(T.COMMAND, { c, ...extra }));

function finish() {
  writeFileSync(`${out}.h264`, Buffer.concat(pictures));
  writeFileSync(out, JSON.stringify(report));
  command('quit');
  setTimeout(() => process.exit(0), 3000);
}

process.stdin.on('data', (chunk) => {
  for (const { type, payload } of reader.push(chunk)) {
    if (type === T.HELLO) {
      report.hello = JSON.parse(payload.toString('utf8'));
      command('capture', { on: true, pi, maxEdge: 1280, fps: 60, kbps: 6000, audio: true });
      setTimeout(finish, seconds * 1000);
    } else if (type === T.EVENT) {
      report.events.push({ at: Date.now(), ...JSON.parse(payload.toString('utf8')) });
    } else if (type === T.VIDEO) {
      report.video.push({ at: Date.now(), key: (payload[0] & 1) === 1, pts: Number(payload.readBigUInt64BE(1)) });
      pictures.push(Buffer.from(payload.subarray(9)));
    } else if (type === T.AUDIO) {
      const pts = Number(payload.readBigUInt64BE(0));
      report.audio++;
      report.firstAudio ??= pts;
      report.lastAudio = pts;
    }
  }
});
process.stdin.on('end', () => process.exit(0));
