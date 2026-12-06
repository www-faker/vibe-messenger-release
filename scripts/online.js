// npm run online   → starts the messenger + a Cloudflare quick tunnel, and points your permanent link at it.
// npm run online:dev → the same, but the server restarts by itself when you edit the code.
// npm run stage-online → online:dev with the stage link (STAGE_LINK_URL), for the Vibe Stage app.
//
// What it does:
//  1. starts `cloudflared tunnel --url http://localhost:PORT` and waits for its new *.trycloudflare.com address
//  2. starts the server (PUBLIC_URL = your permanent link, so emailed links keep working after restarts)
//  3. tells your permanent-link Worker (LINK_URL in .env) the new address
//  4. if the tunnel drops, it starts a new one and updates the link again
//  5. writes the current address at the top of README.md on GitHub (and the repo's Website field)
//  6. on Ctrl+C it marks the link as "offline" and stops everything
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { publishCode } from './code-repo-link.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.PORT) || 8787;
const METRICS = `127.0.0.1:${Number(process.env.TUNNEL_METRICS_PORT) || 20241}`;
// --stage (npm run stage-online): use the stage link (STAGE_LINK_URL/STAGE_LINK_SECRET), which the Vibe Stage app opens.
const STAGE_LINK = process.argv.includes('--stage');
const LINK_URL = ((STAGE_LINK ? process.env.STAGE_LINK_URL : process.env.LINK_URL) || '').trim().replace(/\/+$/, '');
const LINK_SECRET = ((STAGE_LINK ? process.env.STAGE_LINK_SECRET : process.env.LINK_SECRET) || '').trim();
const DEV = process.argv.includes('--dev');

const say = (msg) => console.log(`\x1b[36m[online]\x1b[0m ${msg}`);
const warn = (msg) => console.log(`\x1b[33m[online] ⚠ ${msg}\x1b[0m`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let stopping = false;
let tunnel = null;
let server = null;
let tunnelUrl = null;

/* ------------------- programs installed on the PC itself ------------------- */
// VS Code from Flatpak runs its terminal in a sandbox that can't see programs installed on the PC
// (like /usr/bin/cloudflared or gh). There we start them on the PC through `flatpak-spawn --host`.
const IN_FLATPAK = Boolean(process.env.FLATPAK_ID) || fs.existsSync('/.flatpak-info');
function onPath(cmd) {
  return (process.env.PATH || '').split(path.delimiter).some((dir) => {
    try {
      fs.accessSync(path.join(dir, cmd), fs.constants.X_OK);
      return true;
    } catch {
      return false;
    }
  });
}
function hostSpawn(cmd, args, options) {
  if (!onPath(cmd) && IN_FLATPAK) return spawn('flatpak-spawn', ['--host', cmd, ...args], options);
  return spawn(cmd, args, options);
}
function notInstalledHelp(cmd, pkg) {
  if (IN_FLATPAK)
    return `Couldn't start ${cmd} from VS Code's Flatpak sandbox. Run "npm run online" in your normal terminal (Konsole / GNOME Terminal) instead, or install it with: sudo pacman -S ${pkg}`;
  return `${cmd} is not installed. Install it with: sudo pacman -S ${pkg}`;
}

/* ----------------------------- permanent link ----------------------------- */
async function updateLink(url) {
  if (!LINK_URL || !LINK_SECRET) return false;
  for (let attempt = 1; attempt <= 5; attempt++) {
    try {
      const res = await fetch(`${LINK_URL}/__link`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${LINK_SECRET}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ url }),
        signal: AbortSignal.timeout(8000),
      });
      if (res.ok) return true;
      if (res.status === 403) {
        warn('The permanent link refused the update: LINK_SECRET in .env does not match. Run: npm run setup-link');
        return false;
      }
    } catch {
      /* network hiccup: retry */
    }
    await sleep(attempt * 1500);
  }
  warn(`Couldn't reach your permanent link (${LINK_URL}). It may still point to an old address.`);
  return false;
}

/* ------------------------- GitHub README link ------------------------- */
// Changes only the lines between <!-- LINK:START --> and <!-- LINK:END --> (stage: STAGE:START/END) in README.md, directly on
// GitHub (through the `gh` tool you logged in with). Your local code and unpushed work are not touched.
const GITHUB_REPO = (() => {
  if (process.env.GITHUB_LINK === 'off') return '';
  if (process.env.GITHUB_REPO) return process.env.GITHUB_REPO.trim();
  try {
    const remote = execFileSync('git', ['remote', 'get-url', 'origin'], { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    return remote.trim().match(/github\.com[/:]([\w.-]+\/[\w.-]+?)(?:\.git)?$/)?.[1] || '';
  } catch {
    return '';
  }
})();

function gh(args, input) {
  return new Promise((resolve, reject) => {
    const p = hostSpawn('gh', args, { stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => (err += d));
    p.on('error', reject);
    p.on('close', (code) => (code === 0 ? resolve(out) : reject(new Error(err.trim() || `gh exited with ${code}`))));
    p.stdin.end(input || '');
  });
}

// LINK_BLOCK=STAGE (the PC) writes its own section, so the release (Pi) link and the stage link live side by side.
const BLOCK = (process.env.LINK_BLOCK || 'LINK').toUpperCase().replace(/[^A-Z]/g, '') || 'LINK';
const IS_STAGE = BLOCK !== 'LINK';
const START = `<!-- ${BLOCK}:START -->`;
const END = `<!-- ${BLOCK}:END -->`;
function linkBlock(url) {
  const when = new Date().toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short' });
  if (IS_STAGE)
    return url
      ? `🧪 **Test version (stage, newest features, may break):** [${url.replace('https://', '')}](${url})\n\n<sub>Updated automatically ${when}.</sub>`
      : `🧪 Test version (stage) is offline right now.\n\n<sub>Updated automatically ${when}.</sub>`;
  return url
    ? `🟢 **Vibe Messenger is online:** **[${url.replace('https://', '')}](${url})**\n\n<sub>Updated automatically ${when}. The address changes every time the server restarts, so always come here for the latest one.</sub>`
    : `🔴 **Vibe Messenger is offline right now.** Check back later: the new link will appear here as soon as it's back.\n\n<sub>Updated automatically ${when}.</sub>`;
}
const commitMessage = (url) => `${IS_STAGE ? '🧪 Stage' : url ? '🟢 Link' : '🔴 Link'}: ${url || 'offline'}`;

// On a server without the `gh` login (the Raspberry Pi), GITHUB_DEPLOY_KEY points to an SSH key that can
// only write to the link repo. Then the README is updated with plain git in data/link-repo/.
const DEPLOY_KEY = (process.env.GITHUB_DEPLOY_KEY || '').trim().replace(/^~(?=\/)/, process.env.HOME || '~');
function git(args, cwd) {
  return new Promise((resolve, reject) => {
    const p = spawn('git', args, {
      cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, GIT_SSH_COMMAND: `ssh -i "${DEPLOY_KEY}" -o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new`, GIT_TERMINAL_PROMPT: '0' },
    });
    let err = '';
    p.stderr.on('data', (d) => (err += d));
    p.on('error', reject);
    p.on('close', (code) => (code === 0 ? resolve() : reject(new Error(err.trim() || `git exited with ${code}`))));
  });
}
async function updateReadmeWithGit(url) {
  const dir = path.join(process.env.DATA_DIR ? path.resolve(ROOT, process.env.DATA_DIR) : path.join(ROOT, 'data'), 'link-repo');
  if (!fs.existsSync(path.join(dir, '.git'))) {
    fs.rmSync(dir, { recursive: true, force: true });
    await git(['clone', '--depth', '1', `git@github.com:${GITHUB_REPO}.git`, dir], ROOT);
  } else {
    await git(['fetch', '--depth', '1', 'origin'], dir);
    await git(['reset', '--hard', 'origin/HEAD'], dir);
  }
  const file = path.join(dir, 'README.md');
  fs.writeFileSync(file, withLinkBlock(fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '# Vibe Messenger\n', url));
  await git(['add', 'README.md'], dir);
  await git(['-c', 'user.name=Vibe Messenger', '-c', 'user.email=noreply@vibe-messenger.invalid', 'commit', '-q', '--allow-empty', '-m', commitMessage(url)], dir);
  await git(['push', '-q', 'origin', 'HEAD'], dir);
}
function withLinkBlock(text, url) {
  const block = `${START}\n${linkBlock(url)}\n${END}`;
  const i = text.indexOf(START);
  const j = text.indexOf(END);
  if (i >= 0 && j > i) return text.slice(0, i) + block + text.slice(j + END.length);
  // New section: the stage link goes right under the release link, the release link under the title.
  const after = IS_STAGE ? text.indexOf('<!-- LINK:END -->') : -1;
  if (after >= 0) {
    const k = after + '<!-- LINK:END -->'.length;
    return `${text.slice(0, k)}\n\n${block}${text.slice(k)}`;
  }
  return /^# .*\n/.test(text) ? text.replace(/^(# .*\n)/, `$1\n${block}\n`) : `${block}\n\n${text}`;
}

let githubWarned = false;
// The code repo of this server (stage repo on the PC, release repo on the Pi) also shows its own link.
// CODE_REPO=owner/name, CODE_REPO_KEY = deploy key with write access (Pi); the PC uses your git login.
const CODE_REPO = (process.env.CODE_REPO || '').trim();
const CODE_REPO_KEY = (process.env.CODE_REPO_KEY || '').trim().replace(/^~(?=\/)/, process.env.HOME || '~');
let codeWarned = false;
async function updateCodeRepo(url) {
  if (!CODE_REPO || process.env.GITHUB_LINK === 'off') return false;
  try {
    await publishCode({
      root: ROOT, repo: CODE_REPO, sshKey: CODE_REPO_KEY, message: commitMessage(url),
      rewrite: (ours) => withLinkBlock(ours, url),
    });
    return true;
  } catch (err) {
    if (!codeWarned) {
      codeWarned = true;
      warn(`Couldn't update the link in ${CODE_REPO}: ${err.message.split('\n')[0]}`);
    }
    return false;
  }
}

async function updateGithubReadme(url) {
  if (url && LINK_URL) url = LINK_URL; // show the link that never changes (it forwards to the tunnel)
  const [onLinkRepo, onCodeRepo] = await Promise.all([updateLinkRepo(url), updateCodeRepo(url)]);
  if (onCodeRepo) say(`Link updated in https://github.com/${CODE_REPO}`);
  return onLinkRepo;
}

async function updateLinkRepo(url) {
  if (!GITHUB_REPO) return false;
  try {
    if (DEPLOY_KEY) {
      // The PC (stage) may have changed the README at the same moment: then try once more.
      await updateReadmeWithGit(url).catch(async () => {
        await sleep(3000);
        await updateReadmeWithGit(url);
      });
      return true;
    }
    const file = JSON.parse(await gh(['api', `repos/${GITHUB_REPO}/contents/README.md`]));
    const text = Buffer.from(file.content, 'base64').toString('utf8');
    const updated = withLinkBlock(text, url);
    await gh(['api', '-X', 'PUT', `repos/${GITHUB_REPO}/contents/README.md`, '--input', '-'], JSON.stringify({
      message: commitMessage(url),
      content: Buffer.from(updated).toString('base64'),
      sha: file.sha,
    }));
    // The "Website" field in the repo's sidebar (no commit needed).
    if (!IS_STAGE) await gh(['api', '-X', 'PATCH', `repos/${GITHUB_REPO}`, '-f', `homepage=${url || ''}`]).catch(() => {});
    return true;
  } catch (err) {
    if (!githubWarned) {
      githubWarned = true;
      warn(`Couldn't update the link on GitHub (${GITHUB_REPO}): ${err.message.split('\n')[0]}`);
      if (err.code === 'ENOENT' || /ENOENT|No such file|not found/i.test(err.message)) warn(notInstalledHelp('gh', 'github-cli'));
      else if (/auth|login|401/i.test(err.message)) warn('Log in to GitHub once with: gh auth login');
    }
    return false;
  }
}

/* --------------------------------- tunnel --------------------------------- */
async function waitForTunnelUrl(proc) {
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline && proc.exitCode === null) {
    try {
      const { hostname } = await (await fetch(`http://${METRICS}/quicktunnel`)).json();
      const ready = (await fetch(`http://${METRICS}/ready`)).ok;
      if (hostname && ready) return `https://${hostname}`;
    } catch {
      /* not up yet */
    }
    await sleep(700);
  }
  return null;
}

async function startTunnel() {
  while (!stopping) {
    say('Starting the Cloudflare tunnel…');
    const proc = hostSpawn('cloudflared', ['tunnel', '--no-autoupdate', '--metrics', METRICS, '--url', `http://localhost:${PORT}`], {
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    tunnel = proc;
    let log = '';
    proc.stderr.on('data', (d) => (log = (log + d).slice(-4000)));
    proc.on('error', (err) => {
      if (err.code === 'ENOENT') {
        warn(notInstalledHelp('cloudflared', 'cloudflared'));
        process.exit(1);
      }
    });

    const url = await waitForTunnelUrl(proc);
    if (!url) {
      if (stopping) return;
      warn("The tunnel didn't start. Last cloudflared output:\n" + log.split('\n').slice(-8).join('\n'));
      proc.kill();
      await sleep(5000);
      continue;
    }
    tunnelUrl = url;
    // The server learns its public address at start. With a permanent link that never changes;
    // without one, the server (re)starts with the new tunnel address so emailed links are right.
    if (!server || (!LINK_URL && server.publicUrl !== url)) await restartServer(url);
    const [linked, onGithub] = await Promise.all([updateLink(url), updateGithubReadme(url)]);
    printAddresses(linked);
    if (onGithub) say(`Link updated in the README on GitHub: https://github.com/${GITHUB_REPO}`);

    // Wait until the tunnel stops; if it wasn't us, start a new one.
    await new Promise((r) => proc.once('exit', r));
    if (stopping) return;
    warn('The tunnel stopped. Starting a new one in 3 seconds…');
    await Promise.all([LINK_URL ? updateLink(null) : null, updateGithubReadme(null)]);
    await sleep(3000);
  }
}

function printAddresses(linked) {
  console.log('');
  if (LINK_URL && linked) {
    console.log(`  🌍 Share this link (it never changes):  \x1b[1m${LINK_URL}\x1b[0m`);
    console.log(`     It now forwards to:                 ${tunnelUrl}`);
  } else {
    console.log(`  🌍 Online at: \x1b[1m${tunnelUrl}\x1b[0m`);
    if (!LINK_URL) console.log('     (This address changes on every restart. For a link that never changes, run: npm run setup-link)');
  }
  console.log(`  🏠 On this PC: http://localhost:${PORT}\n`);
}

/* --------------------------------- server --------------------------------- */
async function restartServer(tunnelAddress) {
  if (server) {
    const old = server;
    server = null;
    old.kill('SIGTERM');
    await new Promise((r) => (old.exitCode !== null ? r() : old.once('exit', r)));
  }
  const args = [...(DEV ? ['--watch'] : []), '--env-file-if-exists=.env', 'server.js'];
  // Emailed links (password reset) use the permanent link, so they keep working after a restart.
  const publicUrl = LINK_URL || tunnelAddress;
  const proc = spawn(process.execPath, args, { cwd: ROOT, stdio: 'inherit', env: { ...process.env, PUBLIC_URL: publicUrl } });
  proc.publicUrl = tunnelAddress;
  server = proc;
  proc.on('exit', (code) => {
    if (stopping || server !== proc) return;
    warn(`The messenger server stopped (code ${code}).`);
    shutdown(code || 1);
  });
  await sleep(800); // let it print its banner before ours
}

/* -------------------------------- shutdown -------------------------------- */
async function shutdown(code = 0) {
  if (stopping) return;
  stopping = true;
  say('Stopping…');
  if (tunnelUrl) {
    // The permanent link / README now say "offline" instead of pointing at a dead address.
    const [linked, onGithub] = await Promise.all([LINK_URL ? updateLink(null) : false, updateGithubReadme(null)]);
    if (linked) say('Permanent link set to "offline".');
    if (onGithub) say('README on GitHub now says "offline".');
  }
  tunnel?.kill();
  // A tunnel started through flatpak-spawn runs on the PC itself: make sure it stops too.
  if (IN_FLATPAK && !onPath('cloudflared'))
    spawn('flatpak-spawn', ['--host', 'pkill', '-INT', '-f', `cloudflared tunnel --no-autoupdate --metrics ${METRICS}`], { stdio: 'ignore' }).on('error', () => {});
  server?.kill('SIGTERM');
  setTimeout(() => process.exit(code), 1500).unref();
}
process.on('SIGINT', () => shutdown(0));
process.on('SIGTERM', () => shutdown(0));

// Is something already using the port (e.g. `npm run dev` in another terminal)?
try {
  await fetch(`http://127.0.0.1:${PORT}/theme.js`, { signal: AbortSignal.timeout(1500) });
  warn(`Something is already running on port ${PORT} (maybe "npm run dev" in another terminal). Stop it first, then run this again.`);
  process.exit(1);
} catch {
  /* port is free */
}
try {
  const res = await fetch(`http://${METRICS}/ready`, { signal: AbortSignal.timeout(1500) });
  if (res) {
    warn(`Another cloudflared is already running (its metrics are on ${METRICS}). Stop it first (Ctrl+C in its terminal), then run this again.`);
    process.exit(1);
  }
} catch {
  /* no other tunnel */
}

startTunnel();
