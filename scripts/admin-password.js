// npm run admin-password: sets the admin center login in .env.
// Only a salted hash of the password is stored (ADMIN_PASSWORD_HASH / ADMIN_PASSWORD_SALT), never the password itself.
// Usage: npm run admin-password            (asks for username and password)
//        ADMIN_NEW_USERNAME=... ADMIN_NEW_PASSWORD=... npm run admin-password   (no questions)
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import crypto from 'node:crypto';
import { promisify } from 'node:util';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const ENV_FILE = path.join(ROOT, '.env');
const ITERATIONS = 600_000; // same as user passwords

let username = process.env.ADMIN_NEW_USERNAME;
let password = process.env.ADMIN_NEW_PASSWORD;
if (!username || !password) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  username = (await rl.question('Admin username: ')).trim();
  password = await rl.question('Admin password (at least 8 characters): ');
  rl.close();
}
if (!/^[A-Za-z0-9_.-]{3,40}$/.test(username || '')) throw new Error('Username: 3-40 letters, numbers, _ . -');
if (!password || password.length < 8) throw new Error('Password: at least 8 characters');

const salt = crypto.randomBytes(16);
const hash = await promisify(crypto.pbkdf2)(password, salt, ITERATIONS, 32, 'sha256');

let env = fs.existsSync(ENV_FILE) ? fs.readFileSync(ENV_FILE, 'utf8') : '';
const set = (key, value) => {
  const re = new RegExp(`^#?\\s*${key}=.*$`, 'm');
  env = re.test(env) ? env.replace(re, `${key}=${value}`) : `${env.replace(/\n*$/, '\n')}${key}=${value}\n`;
};
if (!/ADMIN_USERNAME=/.test(env)) env = `${env.replace(/\n*$/, '\n')}\n# Admin center login (http://localhost:8788, only on this PC). Change with: npm run admin-password\n`;
set('ADMIN_USERNAME', username);
set('ADMIN_PASSWORD_SALT', `i${ITERATIONS}$${salt.toString('base64')}`);
set('ADMIN_PASSWORD_HASH', hash.toString('base64'));
fs.writeFileSync(ENV_FILE, env, { mode: 0o600 });
fs.chmodSync(ENV_FILE, 0o600);
console.log(`✓ Admin login saved in .env for "${username}" (password stored as a hash). Restart the server to use it.`);
