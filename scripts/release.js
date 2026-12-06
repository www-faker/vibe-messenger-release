// npm run release → publishes the current code as the new released version and updates the Raspberry Pi.
//   1. checks everything is committed
//   2. tags it release-YYYY-MM-DD-HHMM and pushes it straight to the Pi over SSH (git remote "release" =
//      vibepi:vibe-messenger.git, a bare repo on the Pi). Also updates the stage repo on GitHub (CODE_REPO).
//      The Pi then puts the released code + its link on the release repo by itself.
//   3. runs scripts/pi-update.sh on the Pi (host "vibepi" in ~/.ssh/config, or PI_HOST): update + restart
// npm run release -- --no-pi   only pushes, without touching the Pi.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { publishCode, getBlock, putBlock } from './code-repo-link.js';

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

// The version and its "What's new" text come from changelog.json (newest first); package.json has the same version.
const changelog = JSON.parse(fs.readFileSync(path.join(ROOT, 'changelog.json'), 'utf8'));
const top = changelog[0];
const pkgVersion = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;
const fail = (m) => {
  console.error(`✗ ${m}`);
  process.exit(1);
};
if (!top?.version || !top.changes?.length) fail('changelog.json needs a top entry with a version and its changes.');
if (top.version !== pkgVersion) fail(`changelog.json says ${top.version} but package.json says ${pkgVersion}. Make them the same.`);
if (run('git', ['tag', '--list', `v${top.version}`], { capture: true }).trim())
  fail(`v${top.version} was already released. Add a new version at the top of changelog.json (and in package.json).`);
const builtApp = (() => {
  try {
    return JSON.parse(fs.readFileSync(path.join(ROOT, 'dist', 'app-version.json'), 'utf8')).versionName || '';
  } catch {
    return '';
  }
})();
if (!process.argv.includes('--no-pi') && !builtApp.startsWith(`${top.version}-`))
  fail(`The Android app in dist/ is ${builtApp || 'missing'}, not ${top.version}. Build it first: npm run apk`);
// Stamp the release date in the update log.
if (!top.date) {
  top.date = `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}`;
  fs.writeFileSync(path.join(ROOT, 'changelog.json'), `${JSON.stringify(changelog, null, 2)}\n`);
  run('git', ['commit', '-q', '-m', `Release v${top.version}`, '--', 'changelog.json']);
}
say(`Releasing v${top.version}…`);
const tag = `release-${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}-${p2(d.getHours())}${p2(d.getMinutes())}`;

// The stage repo (CODE_REPO in this PC's .env) gets the new code too, keeping its current test link.
const STAGE_REPO = (process.env.CODE_REPO || '').trim();
if (STAGE_REPO) {
  say(`Updating ${STAGE_REPO}…`);
  await publishCode({
    root: ROOT, repo: STAGE_REPO, message: 'Code update (link kept)',
    rewrite: (ours, onGithub) => {
      const block = (process.env.LINK_BLOCK || 'STAGE').toUpperCase();
      const current = getBlock(onGithub, block);
      return current ? putBlock(ours, block, current) : ours;
    },
  }).catch((err) => console.log(`  (couldn't update ${STAGE_REPO}: ${err.message.split('\n')[0]})`));
}
say('Sending the release to the Pi…');
run('git', ['tag', tag]);
run('git', ['tag', `v${top.version}`]);
run('git', ['push', '-q', 'release', 'main']);
run('git', ['push', '-q', 'release', tag, `v${top.version}`]);
say(`Released v${top.version} (${tag})`);

// The Android app (dist/VibeMessenger.apk, from `npm run apk`) is offered for download by the Pi's server.
const APK = path.join(ROOT, 'dist', 'VibeMessenger.apk');
if (!process.argv.includes('--no-pi') && fs.existsSync(APK)) {
  say('Copying the Android app to the Pi…');
  const [c, a] = IN_FLATPAK ? ['flatpak-spawn', ['--host', 'ssh']] : ['ssh', []];
  execFileSync(c, [...a, PI_HOST, `mkdir -p ~/${PI_DIR}/dist && cat > ~/${PI_DIR}/dist/.apk.tmp && mv ~/${PI_DIR}/dist/.apk.tmp ~/${PI_DIR}/dist/VibeMessenger.apk`], {
    input: fs.readFileSync(APK), stdio: ['pipe', 'inherit', 'inherit'],
  });
  // Copied after the APK: phones are only told to update once the new app can be downloaded.
  const VERSION = path.join(ROOT, 'dist', 'app-version.json');
  if (fs.existsSync(VERSION))
    execFileSync(c, [...a, PI_HOST, `cat > ~/${PI_DIR}/dist/.version.tmp && mv ~/${PI_DIR}/dist/.version.tmp ~/${PI_DIR}/dist/app-version.json`], {
      input: fs.readFileSync(VERSION), stdio: ['pipe', 'inherit', 'inherit'],
    });
}

if (!process.argv.includes('--no-pi')) {
  say(`Updating the Raspberry Pi (${PI_HOST})…`);
  run('ssh', [PI_HOST, `sh ~/${PI_DIR}/scripts/pi-update.sh`]);
}
say('Done ✓');
