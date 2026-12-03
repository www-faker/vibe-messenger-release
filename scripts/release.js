// npm run release → publishes the current code as the new released version and updates the Raspberry Pi.
//   1. checks everything is committed
//   2. pushes to the stage repo (origin) and the release repo (release), and tags it release-YYYY-MM-DD-HHMM
//   3. connects to the Pi over SSH (host "vibepi" in ~/.ssh/config, or PI_HOST) and runs scripts/pi-update.sh
// npm run release -- --no-pi   only pushes, without touching the Pi.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const PI_HOST = process.env.PI_HOST || 'vibepi';
const PI_DIR = process.env.PI_DIR || 'vibe-messenger';
const IN_FLATPAK = Boolean(process.env.FLATPAK_ID) || fs.existsSync('/.flatpak-info');

function run(cmd, args, { capture = false } = {}) {
  const [c, a] = IN_FLATPAK && cmd === 'ssh' ? ['flatpak-spawn', ['--host', cmd, ...args]] : [cmd, args];
  return execFileSync(c, a, { cwd: ROOT, encoding: 'utf8', stdio: capture ? ['ignore', 'pipe', 'inherit'] : 'inherit' });
}
const say = (m) => console.log(`\x1b[36m[release]\x1b[0m ${m}`);

if (run('git', ['status', '--porcelain'], { capture: true }).trim()) {
  console.error('✗ You have changes that are not committed yet. Commit them first (they are tested on stage), then release.');
  process.exit(1);
}
const branch = run('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { capture: true }).trim();
if (branch !== 'main') {
  console.error(`✗ You are on branch "${branch}". Switch to main to release.`);
  process.exit(1);
}
const d = new Date();
const p2 = (n) => String(n).padStart(2, '0');
const tag = `release-${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}-${p2(d.getHours())}${p2(d.getMinutes())}`;

say('Pushing to stage…');
run('git', ['push', '-q', 'origin', 'main']);
say('Publishing to the release repo…');
run('git', ['tag', tag]);
run('git', ['push', '-q', 'release', 'main']);
run('git', ['push', '-q', 'release', tag]);
say(`Released as ${tag}`);

if (!process.argv.includes('--no-pi')) {
  say(`Updating the Raspberry Pi (${PI_HOST})…`);
  run('ssh', [PI_HOST, `sh ~/${PI_DIR}/scripts/pi-update.sh`]);
}
say('Done ✓');
