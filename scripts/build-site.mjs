// Puts the website together for publishing (Cloudflare Pages, and the relay Worker's own copy): everything in site/,
// plus pad.sh, the Raspberry Pi installer built from pad/ (pad/build.sh embeds the Farplay Pad package in it).
//   node scripts/build-site.mjs [out]      (default: dist-site/)
import { cpSync, rmSync, mkdirSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const out = resolve(process.argv[2] ?? join(root, 'dist-site'));
rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
cpSync(join(root, 'site'), out, { recursive: true });
execFileSync('bash', [join(root, 'pad', 'build.sh'), join(out, 'pad.sh')], { stdio: ['ignore', 'ignore', 'inherit'] });
console.log(`site built in ${out}`);
