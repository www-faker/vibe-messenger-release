// npm run online   → starts the messenger + a Cloudflare quick tunnel, and points your permanent link at it.
// npm run online:dev → the same, but the server restarts by itself when you edit the code.
//
// What it does:
//  1. starts `cloudflared tunnel --url http://localhost:PORT` and waits for its new *.trycloudflare.com address
//  2. starts the server (PUBLIC_URL = your permanent link, so emailed links keep working after restarts)
//  3. tells your permanent-link Worker (LINK_URL in .env) the new address
//  4. if the tunnel drops, it starts a new one and updates the link again
//  5. on Ctrl+C it marks the link as "offline" and stops everything
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.PORT) || 8787;
const METRICS = `127.0.0.1:${Number(process.env.TUNNEL_METRICS_PORT) || 20241}`;
const LINK_URL = (process.env.LINK_URL || '').trim().replace(/\/+$/, '');
const LINK_SECRET = (process.env.LINK_SECRET || '').trim();
const DEV = process.argv.includes('--dev');

const say = (msg) => console.log(`\x1b[36m[online]\x1b[0m ${msg}`);
const warn = (msg) => console.log(`\x1b[33m[online] ⚠ ${msg}\x1b[0m`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let stopping = false;
let tunnel = null;
let server = null;
let tunnelUrl = null;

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
    const proc = spawn('cloudflared', ['tunnel', '--no-autoupdate', '--metrics', METRICS, '--url', `http://localhost:${PORT}`], {
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    tunnel = proc;
    let log = '';
    proc.stderr.on('data', (d) => (log = (log + d).slice(-4000)));
    proc.on('error', (err) => {
      if (err.code === 'ENOENT') {
        warn('cloudflared is not installed. Install it with: sudo pacman -S cloudflared');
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
    const linked = await updateLink(url);
    printAddresses(linked);

    // Wait until the tunnel stops; if it wasn't us, start a new one.
    await new Promise((r) => proc.once('exit', r));
    if (stopping) return;
    warn('The tunnel stopped. Starting a new one in 3 seconds…');
    if (LINK_URL) await updateLink(null);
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
  if (LINK_URL && tunnelUrl) {
    await updateLink(null); // the permanent link now shows "offline" instead of a dead page
    say('Permanent link set to "offline".');
  }
  tunnel?.kill();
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
