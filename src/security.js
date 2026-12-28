// Passwords, JWT, cookies, origin checks, rate limits and file-type sniffing.
import crypto from 'node:crypto';
import { getState } from './user-state.js';
import { promisify } from 'node:util';
import { q } from './db.js';
import {
  JWT_SECRET, JWT_ISSUER, ACCESS_TTL_SEC, REFRESH_TTL_MS, PUBLIC_URL, LIMITS,
} from './config.js';

export class HttpError extends Error {
  constructor(status, message, code) {
    super(message);
    this.status = status;
    if (code) this.code = code; // machine-readable reason for the browser, e.g. 'verify_email' or 'banned'
  }
}

export const now = () => Date.now();
export const str = (v) => (typeof v === 'string' ? v : '');
export function toId(value) {
  const n = Number(value);
  if (!Number.isInteger(n) || n <= 0) throw new HttpError(400, 'Invalid id');
  return n;
}
export const sha256Hex = (text) => crypto.createHash('sha256').update(text).digest('hex');

/* ---------------------------- passwords --------------------------- */
// PBKDF2-SHA256. New passwords use 600k iterations (salt stored as "i600000$<salt>").
// Older accounts (100k, plain salt) still work and are upgraded on their next login.

const pbkdf2 = promisify(crypto.pbkdf2);
const NEW_ITERATIONS = 600_000;
const LEGACY_ITERATIONS = 100_000;

export async function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const hash = await pbkdf2(password, salt, NEW_ITERATIONS, 32, 'sha256');
  return { hash: hash.toString('base64'), salt: `i${NEW_ITERATIONS}$${salt.toString('base64')}` };
}

export const isLegacyHash = (saltField) => !/^i\d+\$/.test(saltField);

export async function verifyPassword(password, hashB64, saltField) {
  let iterations = LEGACY_ITERATIONS;
  let saltB64 = saltField;
  const m = /^i(\d+)\$(.+)$/.exec(saltField);
  if (m) {
    iterations = Number(m[1]);
    saltB64 = m[2];
  }
  const actual = await pbkdf2(password, Buffer.from(saltB64, 'base64'), iterations, 32, 'sha256');
  const expected = Buffer.from(hashB64, 'base64');
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}

// Same work as a real check, so "user doesn't exist" can't be told apart by timing.
export const fakePasswordCheck = (password) => pbkdf2(password, Buffer.alloc(16), NEW_ITERATIONS, 32, 'sha256');

// Explains exactly what is wrong with a username (the same wording is used in the browser).
export function usernameProblem(name) {
  if (!name) return 'Choose a username';
  if (/\s/.test(name)) return "Usernames can't have spaces. Use _ instead, for example: john_smith";
  const bad = [...new Set(name.match(/[^a-zA-Z0-9_]/gu) || [])];
  if (bad.length)
    return `Usernames can't contain ${bad.slice(0, 5).map((c) => `"${c}"`).join(' ')}. Use only English letters (a-z), numbers (0-9) and _`;
  if (name.length < 3) return `Usernames need at least 3 characters (yours has ${name.length})`;
  if (name.length > 20) return `Usernames can have at most 20 characters (yours has ${name.length})`;
  return '';
}

export function validatePassword(password, username, email) {
  if (password.length > 128) throw new HttpError(400, 'Passwords can have at most 128 characters');
  const missing = [];
  if (password.length < 8) missing.push('at least 8 characters');
  if (!/[a-zA-Z]/.test(password)) missing.push('a letter');
  if (!/[0-9]/.test(password)) missing.push('a number');
  if (missing.length) throw new HttpError(400, `Your password still needs ${missing.join(', ')}. Spaces and symbols are allowed`);
  const lower = password.toLowerCase();
  if (lower === username.toLowerCase() || lower === email.toLowerCase())
    throw new HttpError(400, "Password can't be the same as your username or email");
}

// Re-check a logged-in user's password (settings actions). Rate-limited.
export async function checkPassword(userId, password) {
  enforceLimit(`pw-check:${userId}`, LIMITS.passwordCheck, 'Too many wrong passwords. Wait 15 minutes.');
  const row = q('SELECT id, username, email, password_hash, salt FROM users WHERE id = ?').get(userId);
  const pw = str(password);
  const ok = row && pw && pw.length <= 128 && (await verifyPassword(pw, row.password_hash, row.salt));
  if (!ok) {
    recordEvent(`pw-check:${userId}`);
    throw new HttpError(403, 'Wrong password');
  }
  return row;
}

/* ------------------------------ JWT ------------------------------- */

const b64urlJson = (obj) => Buffer.from(JSON.stringify(obj)).toString('base64url');
const hmac = (data) => crypto.createHmac('sha256', JWT_SECRET).update(data).digest('base64url');

export function signToken(claims, ttlSec, audience) {
  const iat = Math.floor(now() / 1000);
  const data = `${b64urlJson({ alg: 'HS256', typ: 'JWT' })}.${b64urlJson({ ...claims, iss: JWT_ISSUER, aud: audience, iat, exp: iat + ttlSec })}`;
  return `${data}.${hmac(data)}`;
}

// Returns the payload (with numeric .id), or null if forged, expired, or meant for something else.
export function verifyToken(token, audience) {
  if (typeof token !== 'string' || token.length > 2048) return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  try {
    const header = JSON.parse(Buffer.from(parts[0], 'base64url'));
    if (header.alg !== 'HS256' || header.typ !== 'JWT') return null; // blocks "alg: none" tricks
    const expected = Buffer.from(hmac(`${parts[0]}.${parts[1]}`));
    const given = Buffer.from(parts[2]);
    if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) return null;
    const p = JSON.parse(Buffer.from(parts[1], 'base64url'));
    if (p.iss !== JWT_ISSUER || p.aud !== audience) return null;
    if (typeof p.exp !== 'number' || p.exp <= Math.floor(now() / 1000)) return null;
    const id = Number(p.sub);
    if (!Number.isInteger(id) || id <= 0) return null;
    return { ...p, id };
  } catch {
    return null;
  }
}

/* ------------------------ origin & client IP ---------------------- */

const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
// Requests arriving from this computer itself, e.g. through Cloudflare Tunnel (cloudflared).
export const fromLoopback = (req) => LOOPBACK.has(req.socket.remoteAddress);

// "https://chat.example.com" as the browser sees it (works for Express requests and WebSocket upgrades).
export function originOf(req) {
  const forwarded = fromLoopback(req) ? String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() : '';
  const proto = forwarded || (req.socket.encrypted ? 'https' : 'http');
  return `${proto}://${req.headers.host}`;
}
export const originAllowed = (req, origin) => origin === originOf(req) || (PUBLIC_URL !== '' && origin === PUBLIC_URL);
export const isHttps = (req) => originOf(req).startsWith('https:');

export function clientIp(req) {
  const cf = req.headers['cf-connecting-ip'];
  if (cf && fromLoopback(req)) return String(cf); // real visitor IP, only trusted from the local tunnel
  return req.socket.remoteAddress || 'unknown';
}

/* ----------------------------- cookies ---------------------------- */
// Access JWT  -> HttpOnly cookie on "/"          (sent to the API and the WebSocket)
// Refresh tok -> HttpOnly cookie on "/api/auth"   (only sent when refreshing / logging out)

export function cookieNames(req) {
  const https = isHttps(req);
  return { access: https ? '__Host-at' : 'at', refresh: https ? '__Secure-rt' : 'rt' };
}

export function parseCookies(header = '') {
  const out = {};
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return out;
}

function cookie(req, name, value, path, maxAgeSec) {
  const secure = isHttps(req) ? '; Secure' : '';
  return `${name}=${value}; HttpOnly; SameSite=Strict; Path=${path}; Max-Age=${maxAgeSec}${secure}`;
}

export function clearAuthCookies(req, res) {
  const names = cookieNames(req);
  res.append('Set-Cookie', cookie(req, names.access, '', '/', 0));
  res.append('Set-Cookie', cookie(req, names.refresh, '', '/api/auth', 0));
}

// Log the user in on this device: new access JWT + new (rotated) refresh token.
export function issueTokens(req, res, user, familyId = crypto.randomUUID()) {
  const access = signToken({ sub: String(user.id), name: user.username, g: getState(user.id).tokenGen || 0 }, ACCESS_TTL_SEC, JWT_ISSUER);
  const refresh = crypto.randomBytes(32).toString('hex');
  q('DELETE FROM refresh_tokens WHERE user_id = ? AND expires_at < ?').run(user.id, now());
  q('INSERT INTO refresh_tokens (token_hash, user_id, family_id, expires_at, created_at) VALUES (?, ?, ?, ?, ?)').run(
    sha256Hex(refresh), user.id, familyId, now() + REFRESH_TTL_MS, now(),
  );
  const names = cookieNames(req);
  res.append('Set-Cookie', cookie(req, names.access, access, '/', ACCESS_TTL_SEC));
  res.append('Set-Cookie', cookie(req, names.refresh, refresh, '/api/auth', REFRESH_TTL_MS / 1000));
  const st = getState(user.id);
  res.json({ user: { id: user.id, username: user.username, email: user.email, emailVerified: st.emailVerified, pendingEmail: st.pendingEmail } });
}

// Identity check from the access JWT. `g` is raised when the password changes, so older logins stop working at once.
export function userFromRequest(req) {
  const token = parseCookies(req.headers.cookie)[cookieNames(req).access];
  const p = token ? verifyToken(token, JWT_ISSUER) : null;
  return p && (p.g || 0) === (getState(p.id).tokenGen || 0) ? { id: p.id, username: p.name } : null;
}

export function requireUser(req, res, next) {
  req.user = userFromRequest(req);
  if (!req.user) throw new HttpError(401, 'Not logged in');
  next();
}

export const bannedMessage = (ban) => `This account was banned${ban.reason ? `: ${ban.reason}` : ''}.`;

// Banned users can do nothing. Users who haven't confirmed their email yet can only see who they are,
// resend the verification email, fix a mistyped email, log out or delete the account.
const ALLOWED_UNVERIFIED = new Set(['GET /me', 'POST /me/verify/resend', 'POST /me/email', 'DELETE /me/email/pending', 'POST /me/delete']);
export function requireActive(req, res, next) {
  const st = getState(req.user.id);
  if (st.banned) throw new HttpError(403, bannedMessage(st.banned), 'banned');
  if (!st.emailVerified && !ALLOWED_UNVERIFIED.has(`${req.method} ${req.path}`))
    throw new HttpError(403, 'Please confirm your email first. Check your inbox for the link.', 'verify_email');
  next();
}

/* --------------------------- rate limiting ------------------------ */

export function enforceLimit(key, [max, windowMs], message) {
  const { n } = q('SELECT COUNT(*) AS n FROM rate_events WHERE key = ? AND created_at > ?').get(key, now() - windowMs);
  if (n >= max) throw new HttpError(429, message);
}

export function recordEvent(key) {
  q('INSERT INTO rate_events (key, created_at) VALUES (?, ?)').run(key, now());
  if (Math.random() < 0.05) q('DELETE FROM rate_events WHERE created_at < ?').run(now() - 24 * 60 * 60 * 1000);
}

/* --------------------------- file sniffing ------------------------ */
// Trust the file's actual bytes, never its name or the browser's claimed type.

export function sniffType(b) {
  const at = (i, ...xs) => b.length >= i + xs.length && xs.every((x, j) => b[i + j] === x);
  if (at(0, 0xff, 0xd8, 0xff)) return 'image/jpeg';
  if (at(0, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return 'image/png';
  if (at(0, 0x47, 0x49, 0x46, 0x38)) return 'image/gif';
  if (at(0, 0x52, 0x49, 0x46, 0x46) && at(8, 0x57, 0x45, 0x42, 0x50)) return 'image/webp';
  if (at(0, 0x1a, 0x45, 0xdf, 0xa3)) return 'video/webm';
  if (at(4, 0x66, 0x74, 0x79, 0x70)) {
    const brand = String.fromCharCode(...b.subarray(8, 12));
    if (/^(heic|heix|hevc|mif1|msf1|avif)/.test(brand)) return null; // HEIC/AVIF images: not supported
    return 'video/mp4'; // mp4 / m4v / mov
  }
  return null;
}

export function jpegSize(b) {
  let i = 2;
  while (i + 9 < b.length) {
    if (b[i] !== 0xff) return null;
    const marker = b[i + 1];
    if (marker === 0xff) {
      i++;
      continue;
    }
    const len = (b[i + 2] << 8) | b[i + 3];
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker))
      return { h: (b[i + 5] << 8) | b[i + 6], w: (b[i + 7] << 8) | b[i + 8] };
    i += 2 + len;
  }
  return null;
}
