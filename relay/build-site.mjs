// The website, served from this relay's own address too (where only *.workers.dev gets through, the website does as
// well, and it finds the Mac through this relay's broker: site/js/ui/app.js, ownRelayBroker). Wrangler runs this
// before `wrangler dev` and `wrangler deploy` (wrangler.toml, [build]); the result, .site/, isn't kept in git.
import { execFileSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
execFileSync(process.execPath, [join(here, '..', 'scripts', 'build-site.mjs'), join(here, '.site')], { stdio: 'inherit' });
