// npm run setup-link: one-time setup of your permanent link (a free Cloudflare Worker on *.workers.dev).
// Safe to run again: it reuses what already exists.
// Needs: `npx wrangler login` done once (opens your browser to log in to Cloudflare).
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const WORKER_DIR = path.join(ROOT, 'redirect-worker');
const CONFIG = path.join(WORKER_DIR, 'wrangler.jsonc');
// SETUP_LINK_ENV_FILE: write the settings to another file (e.g. to copy them to the Raspberry Pi).
const ENV_FILE = process.env.SETUP_LINK_ENV_FILE ? path.resolve(process.env.SETUP_LINK_ENV_FILE) : path.join(ROOT, '.env');
const KV_TITLE = 'vibe-messenger-links';

const step = (msg) => console.log(`\n\x1b[36m▶ ${msg}\x1b[0m`);
const fail = (msg) => {
  console.error(`\n\x1b[31m✗ ${msg}\x1b[0m`);
  process.exit(1);
};

function wrangler(args, { input, cwd = WORKER_DIR } = {}) {
  const res = spawnSync('npx', ['--yes', 'wrangler@4', ...args], {
    cwd, input, encoding: 'utf8', env: { ...process.env, WRANGLER_SEND_METRICS: 'false' },
  });
  return { ok: res.status === 0, out: `${res.stdout || ''}\n${res.stderr || ''}` };
}

// --- .env helpers (keeps every other line exactly as it is) ---
function readEnv() {
  return fs.existsSync(ENV_FILE) ? fs.readFileSync(ENV_FILE, 'utf8') : '';
}
function envValue(text, key) {
  const m = text.match(new RegExp(`^${key}=(.*)$`, 'm'));
  return m ? m[1].trim() : '';
}
function setEnv(text, key, value) {
  const line = `${key}=${value}`;
  const re = new RegExp(`^#?\\s*${key}=.*$`, 'm');
  return re.test(text) ? text.replace(re, line) : `${text.replace(/\n*$/, '\n')}${line}\n`;
}

// 1. Logged in?
step('Checking your Cloudflare login…');
const who = wrangler(['whoami']);
if (!who.ok || /not authenticated|You are not logged in/i.test(who.out))
  fail('You are not logged in to Cloudflare yet. Run this first:\n    npx wrangler login\n  then run: npm run setup-link');
console.log('  Logged in ✓');

// 2. KV storage for the current address
step('Setting up storage for the current address…');
const findNamespace = () => {
  const list = wrangler(['kv', 'namespace', 'list']);
  const json = list.out.slice(list.out.indexOf('['), list.out.lastIndexOf(']') + 1);
  try {
    return JSON.parse(json).find((ns) => ns.title === KV_TITLE || ns.title.endsWith(KV_TITLE));
  } catch {
    return null;
  }
};
let ns = findNamespace();
if (!ns) {
  const created = wrangler(['kv', 'namespace', 'create', KV_TITLE]);
  if (!created.ok) fail(`Couldn't create the storage:\n${created.out}`);
  ns = findNamespace();
  const id = ns?.id || created.out.match(/"?id"?\s*[:=]\s*"([0-9a-f]{32})"/)?.[1];
  if (!id) fail(`Created the storage but couldn't read its id:\n${created.out}`);
  ns = { id };
}
fs.writeFileSync(CONFIG, fs.readFileSync(CONFIG, 'utf8').replace(/"id": "[^"]*"/, `"id": "${ns.id}"`));
console.log('  Storage ready ✓');

// 3. Deploy the Worker
step('Publishing the permanent link Worker…');
const deploy = wrangler(['deploy']);
if (!deploy.ok) {
  if (/workers\.dev subdomain|register a workers\.dev/i.test(deploy.out))
    fail('Your Cloudflare account has no workers.dev address yet. Open https://dash.cloudflare.com → Workers & Pages once (it asks you to pick a name), then run: npm run setup-link');
  fail(`Publishing failed:\n${deploy.out}`);
}
const linkUrl = deploy.out.match(/https:\/\/[a-z0-9.-]+\.workers\.dev/i)?.[0];
if (!linkUrl) fail(`Published, but couldn't find the link in the output:\n${deploy.out}`);
console.log(`  Published at ${linkUrl} ✓`);

// 4. Secret so only your PC can change where the link points
step('Setting the secret that lets only your PC update the link…');
let env = readEnv();
const secret = envValue(env, 'LINK_SECRET') || crypto.randomBytes(32).toString('hex');
const put = wrangler(['secret', 'put', 'LINK_SECRET'], { input: secret });
if (!put.ok) fail(`Couldn't set the secret:\n${put.out}`);
console.log('  Secret set ✓');

// 5. Save everything in .env
env = setEnv(env, 'LINK_URL', linkUrl);
env = setEnv(env, 'LINK_SECRET', secret);
env = setEnv(env, 'PUBLIC_URL', linkUrl);
fs.writeFileSync(ENV_FILE, env, { mode: 0o600 });
fs.chmodSync(ENV_FILE, 0o600);
console.log('  Saved LINK_URL, LINK_SECRET and PUBLIC_URL in .env ✓');

console.log(`\n\x1b[32m✓ Done! Your permanent link is: ${linkUrl}\x1b[0m`);
console.log('  From now on start everything with:  npm run online   (or npm run online:dev while you edit code)');
