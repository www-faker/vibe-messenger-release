// Vibe Messenger — Cloudflare Worker backend
// REST API (auth, friends, chats, messages, media, notes, settings) + WebSocket hub.
//
// Storage:
//   DB    (D1)             users, friends, chats, messages   (schema unchanged)
//   FILES (KV)             photos, videos, avatars
//   HUB   (Durable Object) live WebSockets + private notes

import { DurableObject } from 'cloudflare:workers';

const ACCESS_TTL_SEC = 15 * 60; // JWT access token: 15 minutes
const REFRESH_TTL_MS = 30 * 24 * 60 * 60 * 1000; // refresh token: 30 days (rotated on use)
const REFRESH_GRACE_MS = 30_000; // tolerate two tabs refreshing at the same moment
const RESET_TTL_SEC = 30 * 60; // password reset link: 30 minutes
const JWT_ISSUER = 'vibe-messenger';
const RESET_AUDIENCE = 'vibe-messenger-reset';
const MAX_MESSAGE_LENGTH = 2000;
const MAX_BODY_BYTES = 16 * 1024;
const MAX_GROUP_NAME = 50;
const MAX_GROUP_MEMBERS = 100;
const PAGE_SIZE = 50;
const PBKDF2_ITERATIONS = 100_000; // max allowed by Workers WebCrypto
const USERNAME_RE = /^[a-zA-Z0-9_]{3,20}$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

// Media is stored in KV and referenced from a normal message row, so the DB schema stays unchanged.
const MEDIA_MARK = '[[vm-media]]';
const MAX_IMAGE_BYTES = 10 * 1024 * 1024; // 10 MB
const MAX_VIDEO_BYTES = 25 * 1024 * 1024; // 25 MB (KV's per-file limit)
const AVATAR_SIZE = 125; // avatars are always 125 x 125 px
const MAX_AVATAR_BYTES = 200 * 1024;

const MAX_NOTES = 500;
const MAX_NOTE_TITLE = 100;
const MAX_NOTE_BODY = 20_000;

// Rate limits: [max events, window in ms]
const LIMITS = {
  loginPerAccount: [5, 15 * 60 * 1000], // 5 failed logins per account / 15 min
  loginPerIp: [30, 15 * 60 * 1000], // 30 failed logins per IP / 15 min
  registerPerIp: [5, 60 * 60 * 1000], // 5 sign-ups per IP / hour
  passwordCheck: [5, 15 * 60 * 1000], // 5 wrong passwords in settings / 15 min
  forgotPerIp: [5, 60 * 60 * 1000], // 5 reset emails per IP / hour
  forgotPerEmail: [3, 60 * 60 * 1000], // 3 reset emails per address / hour
  friendRequests: [30, 60 * 60 * 1000], // 30 friend requests per user / hour
  messages: [20, 10 * 1000], // 20 messages per user / 10 seconds
  uploads: [60, 60 * 60 * 1000], // 60 photos/videos per user / hour
  avatars: [20, 60 * 60 * 1000], // 20 avatar changes per user / hour
};
const MSG_COLS =
  'm.id, m.chat_id, m.sender_id, u.username AS sender, m.content, m.created_at, m.edited_at, m.deleted';
const AVATAR_COLORS = ['#13306e', '#1d4290', '#2a5bb8', '#3b4a6b', '#24427f', '#41598f', '#1f3a5f', '#4a5f8a'];

/* ------------------------------------------------------------------ */
/* Durable Object: live WebSockets + private notes storage             */
/* ------------------------------------------------------------------ */

export class ChatHub extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    // Answer keep-alive pings without waking the object up.
    this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
  }

  async fetch(request) {
    const userId = request.headers.get('X-User-Id');
    if (!userId) return new Response('Missing user', { status: 400 });
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    // Hibernation API: tag each socket with its user so we can find it later.
    this.ctx.acceptWebSocket(server, [`user:${userId}`]);
    return new Response(null, { status: 101, webSocket: client });
  }

  // ---- RPC: real-time ----
  async broadcast(userIds, event) {
    const payload = JSON.stringify(event);
    for (const id of new Set(userIds)) {
      for (const ws of this.ctx.getWebSockets(`user:${id}`)) {
        try {
          ws.send(payload);
        } catch {
          /* socket already gone */
        }
      }
    }
  }

  async disconnectUser(userId) {
    for (const ws of this.ctx.getWebSockets(`user:${userId}`)) {
      try {
        ws.close(4001, 'Account deleted');
      } catch {
        /* already closed */
      }
    }
  }

  // ---- RPC: private notes (only ever addressed by the logged-in user's own id) ----
  async listNotes(userId) {
    const map = await this.ctx.storage.list({ prefix: `note:${userId}:` });
    return [...map.values()];
  }
  async getNote(userId, id) {
    return (await this.ctx.storage.get(`note:${userId}:${id}`)) || null;
  }
  async putNote(userId, note) {
    await this.ctx.storage.put(`note:${userId}:${note.id}`, note);
  }
  async deleteNote(userId, id) {
    return this.ctx.storage.delete(`note:${userId}:${id}`);
  }
  async deleteAllNotes(userId) {
    const keys = [...(await this.ctx.storage.list({ prefix: `note:${userId}:` })).keys()];
    for (let i = 0; i < keys.length; i += 128) await this.ctx.storage.delete(keys.slice(i, i + 128));
  }

  async webSocketMessage() {
    /* clients only send pings, handled by auto-response */
  }

  async webSocketClose(ws, code) {
    try {
      ws.close(code, 'closing');
    } catch {
      /* already closed */
    }
  }

  async webSocketError(ws) {
    try {
      ws.close(1011, 'error');
    } catch {
      /* already closed */
    }
  }
}

const hub = (env) => env.HUB.get(env.HUB.idFromName('global'));

async function notify(env, userIds, event) {
  if (!userIds.length) return;
  try {
    await hub(env).broadcast(userIds, event);
  } catch (err) {
    console.error('broadcast failed', err);
  }
}

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const json = (data, status = 200, headers = {}) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers },
  });

const now = () => Date.now();

const toB64 = (bytes) => btoa(String.fromCharCode(...bytes));
const fromB64 = (str) => Uint8Array.from(atob(str), (c) => c.charCodeAt(0));
const toHex = (bytes) => [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
const str = (v) => (typeof v === 'string' ? v : '');

function toId(value) {
  const n = Number(value);
  if (!Number.isInteger(n) || n <= 0) throw new HttpError(400, 'Invalid id');
  return n;
}

async function readBody(request, maxBytes = MAX_BODY_BYTES) {
  const declared = Number(request.headers.get('Content-Length') || 0);
  if (declared > maxBytes) throw new HttpError(413, 'Request too large');
  const text = await request.text();
  if (text.length > maxBytes) throw new HttpError(413, 'Request too large');
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    body = null;
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new HttpError(400, 'Invalid request body');
  return body;
}

async function readRaw(request, maxBytes) {
  const declared = Number(request.headers.get('Content-Length') || 0);
  if (declared > maxBytes) throw new HttpError(413, 'File is too big');
  const buf = new Uint8Array(await request.arrayBuffer());
  if (buf.byteLength > maxBytes) throw new HttpError(413, 'File is too big');
  return buf;
}

const clientIp = (request) => request.headers.get('CF-Connecting-IP') || 'local';

/* --------------------------- rate limiting ------------------------ */

async function countRecent(env, key, windowMs) {
  const row = await env.DB.prepare('SELECT COUNT(*) AS n FROM rate_events WHERE key = ? AND created_at > ?')
    .bind(key, now() - windowMs)
    .first();
  return row.n;
}

async function recordEvent(env, key) {
  const stmts = [env.DB.prepare('INSERT INTO rate_events (key, created_at) VALUES (?, ?)').bind(key, now())];
  if (Math.random() < 0.05) {
    // occasional cleanup of old rows
    stmts.push(env.DB.prepare('DELETE FROM rate_events WHERE created_at < ?').bind(now() - 24 * 60 * 60 * 1000));
  }
  await env.DB.batch(stmts);
}

async function enforceLimit(env, key, [max, windowMs], message) {
  if ((await countRecent(env, key, windowMs)) >= max) throw new HttpError(429, message);
}

/* ------------------------- message content ------------------------ */
// A media message is stored as:  [[vm-media]]{"text":"caption","media":{...}}
// Users can never type that prefix themselves (cleanText rejects it).

function parseContent(raw) {
  if (typeof raw === 'string' && raw.startsWith(MEDIA_MARK)) {
    try {
      const o = JSON.parse(raw.slice(MEDIA_MARK.length));
      return { text: str(o.text), media: o.media && UUID_RE.test(o.media.id) ? o.media : null };
    } catch {
      /* fall through */
    }
  }
  return { text: raw, media: null };
}

const packContent = (text, media) => (media ? MEDIA_MARK + JSON.stringify({ text, media }) : text);
const mediaKey = (chatId, mediaId) => `media:${chatId}:${mediaId}`;

function cleanText(content, { allowEmpty = false } = {}) {
  if (content == null && allowEmpty) return '';
  if (typeof content !== 'string') throw new HttpError(400, 'Message must be text');
  const text = content.trim();
  if (!text && !allowEmpty) throw new HttpError(400, 'Message cannot be empty');
  if (text.length > MAX_MESSAGE_LENGTH)
    throw new HttpError(400, `Message is too long (max ${MAX_MESSAGE_LENGTH} characters)`);
  if (text.startsWith(MEDIA_MARK)) throw new HttpError(400, 'Invalid message');
  return text;
}

function shapeMessage(r) {
  const { text, media } = r.deleted ? { text: '', media: null } : parseContent(r.content);
  return {
    id: r.id,
    chatId: r.chat_id,
    senderId: r.sender_id,
    sender: r.sender,
    content: text,
    media: media ? { ...media, url: `/api/media/${r.chat_id}/${media.id}` } : null,
    createdAt: r.created_at,
    editedAt: r.edited_at,
    deleted: !!r.deleted,
  };
}

function shapeChat(c, members, last) {
  return {
    id: c.id,
    name: c.name,
    isGroup: !!c.is_group,
    isSelf: typeof c.dm_key === 'string' && c.dm_key.startsWith('self:'),
    createdBy: c.created_by,
    createdAt: c.created_at,
    members,
    lastMessage: last ? shapeMessage(last) : null,
  };
}

// Delete the stored files behind a list of message rows ({chat_id, content}).
async function deleteMediaFiles(env, rows) {
  const keys = [];
  for (const r of rows) {
    const { media } = parseContent(r.content);
    if (media) keys.push(mediaKey(r.chat_id, media.id));
  }
  await Promise.all(keys.map((k) => env.FILES.delete(k).catch((e) => console.error('media delete failed', k, e))));
}

/* --------------------------- file sniffing ------------------------ */
// Trust the file's actual bytes, never the name or the browser's claimed type.

function sniffType(b) {
  const at = (i, ...xs) => b.length >= i + xs.length && xs.every((x, j) => b[i + j] === x);
  if (at(0, 0xff, 0xd8, 0xff)) return 'image/jpeg';
  if (at(0, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return 'image/png';
  if (at(0, 0x47, 0x49, 0x46, 0x38)) return 'image/gif';
  if (at(0, 0x52, 0x49, 0x46, 0x46) && at(8, 0x57, 0x45, 0x42, 0x50)) return 'image/webp';
  if (at(0, 0x1a, 0x45, 0xdf, 0xa3)) return 'video/webm';
  if (at(4, 0x66, 0x74, 0x79, 0x70)) {
    const brand = String.fromCharCode(...b.slice(8, 12));
    if (/^(heic|heix|hevc|mif1|msf1|avif)/.test(brand)) return null; // HEIC/AVIF images: not supported
    return 'video/mp4'; // mp4 / m4v / mov (served as mp4 so every browser tries to play it)
  }
  return null;
}

function jpegSize(b) {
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

/* ---------------------------- passwords --------------------------- */

async function pbkdf2(password, salt) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, [
    'deriveBits',
  ]);
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', hash: 'SHA-256', salt, iterations: PBKDF2_ITERATIONS },
    key,
    256,
  );
  return new Uint8Array(bits);
}

async function hashPassword(password) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  return { hash: toB64(await pbkdf2(password, salt)), salt: toB64(salt) };
}

async function verifyPassword(password, hashB64, saltB64) {
  const actual = await pbkdf2(password, fromB64(saltB64));
  const expected = fromB64(hashB64);
  if (actual.length !== expected.length) return false;
  return crypto.subtle.timingSafeEqual(actual, expected);
}

function validatePassword(password, username, email) {
  if (password.length < 8 || password.length > 128) throw new HttpError(400, 'Password must be 8-128 characters');
  if (!/[a-zA-Z]/.test(password) || !/[0-9]/.test(password))
    throw new HttpError(400, 'Password must contain at least one letter and one number');
  const lower = password.toLowerCase();
  if (lower === username.toLowerCase() || lower === email.toLowerCase())
    throw new HttpError(400, "Password can't be the same as your username or email");
}

// Re-check the password of a logged-in user (settings actions). Rate-limited.
async function checkPassword(env, userId, password) {
  await enforceLimit(env, `pw-check:${userId}`, LIMITS.passwordCheck, 'Too many wrong passwords. Wait 15 minutes.');
  const row = await env.DB.prepare('SELECT id, username, email, password_hash, salt FROM users WHERE id = ?')
    .bind(userId)
    .first();
  const pw = str(password);
  const ok = row && pw && pw.length <= 128 && (await verifyPassword(pw, row.password_hash, row.salt));
  if (!ok) {
    await recordEvent(env, `pw-check:${userId}`);
    throw new HttpError(403, 'Wrong password');
  }
  return row;
}

/* ------------------------------ JWT ------------------------------- */
// HS256 JSON Web Tokens, signed with JWT_SECRET (set with `wrangler secret put JWT_SECRET`).

const enc = (s) => new TextEncoder().encode(s);
const dec = (b) => new TextDecoder().decode(b);
const b64url = (bytes) => toB64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const b64urlJson = (obj) => b64url(enc(JSON.stringify(obj)));
function fromB64url(s) {
  let t = s.replace(/-/g, '+').replace(/_/g, '/');
  while (t.length % 4) t += '=';
  return fromB64(t);
}

let cachedKey = null;
let cachedSecret = null;
async function jwtKey(env) {
  const secret = env.JWT_SECRET;
  if (!secret || secret.length < 32) throw new Error('JWT_SECRET is missing or shorter than 32 characters');
  if (secret !== cachedSecret) {
    cachedKey = await crypto.subtle.importKey('raw', enc(secret), { name: 'HMAC', hash: 'SHA-256' }, false, [
      'sign',
      'verify',
    ]);
    cachedSecret = secret;
  }
  return cachedKey;
}

async function signToken(env, claims, ttlSec, audience) {
  const iat = Math.floor(now() / 1000);
  const payload = { ...claims, iss: JWT_ISSUER, aud: audience, iat, exp: iat + ttlSec };
  const data = `${b64urlJson({ alg: 'HS256', typ: 'JWT' })}.${b64urlJson(payload)}`;
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', await jwtKey(env), enc(data)));
  return `${data}.${b64url(sig)}`;
}

// Returns the payload, or null if the token is forged, expired or meant for something else.
async function verifyToken(env, token, audience) {
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  try {
    const header = JSON.parse(dec(fromB64url(parts[0])));
    if (header.alg !== 'HS256' || header.typ !== 'JWT') return null; // blocks "alg: none" tricks
    const valid = await crypto.subtle.verify('HMAC', await jwtKey(env), fromB64url(parts[2]), enc(`${parts[0]}.${parts[1]}`));
    if (!valid) return null;
    const p = JSON.parse(dec(fromB64url(parts[1])));
    if (p.iss !== JWT_ISSUER || p.aud !== audience) return null;
    if (typeof p.exp !== 'number' || p.exp <= Math.floor(now() / 1000)) return null;
    const id = Number(p.sub);
    if (!Number.isInteger(id) || id <= 0) return null;
    return { ...p, id };
  } catch (err) {
    if (String(err.message).includes('JWT_SECRET')) throw err;
    return null;
  }
}

/* ----------------------------- cookies ---------------------------- */
// Access JWT  -> HttpOnly cookie on "/"          (sent to the API and the WebSocket)
// Refresh tok -> HttpOnly cookie on "/api/auth"   (only sent when refreshing / logging out)
// On HTTPS the names get the __Host- / __Secure- prefixes, which browsers lock down further.

const isHttps = (request) => new URL(request.url).protocol === 'https:';
const accessCookieName = (request) => (isHttps(request) ? '__Host-at' : 'at');
const refreshCookieName = (request) => (isHttps(request) ? '__Secure-rt' : 'rt');

function getCookie(request, name) {
  const header = request.headers.get('Cookie') || '';
  for (const part of header.split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === name) return v.join('=');
  }
  return null;
}

function cookie(request, name, value, path, maxAgeSec) {
  const secure = isHttps(request) ? '; Secure' : '';
  return `${name}=${value}; HttpOnly; SameSite=Strict; Path=${path}; Max-Age=${maxAgeSec}${secure}`;
}

function clearAuthCookies(request, response) {
  response.headers.append('Set-Cookie', cookie(request, accessCookieName(request), '', '/', 0));
  response.headers.append('Set-Cookie', cookie(request, refreshCookieName(request), '', '/api/auth', 0));
  return response;
}

/* ----------------------------- sessions --------------------------- */

async function sha256Hex(text) {
  const digest = await crypto.subtle.digest('SHA-256', enc(text));
  return toHex(new Uint8Array(digest));
}

// Issue a fresh access JWT + rotated refresh token and set both cookies.
async function issueTokens(request, env, user, familyId = crypto.randomUUID()) {
  const access = await signToken(env, { sub: String(user.id), name: user.username }, ACCESS_TTL_SEC, JWT_ISSUER);
  const refresh = toHex(crypto.getRandomValues(new Uint8Array(32)));
  await env.DB.batch([
    env.DB.prepare('DELETE FROM refresh_tokens WHERE user_id = ? AND expires_at < ?').bind(user.id, now()),
    env.DB.prepare(
      'INSERT INTO refresh_tokens (token_hash, user_id, family_id, expires_at, created_at) VALUES (?, ?, ?, ?, ?)',
    ).bind(await sha256Hex(refresh), user.id, familyId, now() + REFRESH_TTL_MS, now()),
  ]);
  const res = json({ user: { id: user.id, username: user.username, email: user.email } });
  res.headers.append('Set-Cookie', cookie(request, accessCookieName(request), access, '/', ACCESS_TTL_SEC));
  res.headers.append('Set-Cookie', cookie(request, refreshCookieName(request), refresh, '/api/auth', REFRESH_TTL_MS / 1000));
  return res;
}

// Stateless check: the signed JWT is the proof of identity, no database lookup needed.
async function getUser(request, env) {
  const token = getCookie(request, accessCookieName(request));
  if (!token || token.length > 2048) return null;
  const p = await verifyToken(env, token, JWT_ISSUER);
  return p ? { id: p.id, username: p.name } : null;
}

/* ------------------------------------------------------------------ */
/* Auth routes                                                         */
/* ------------------------------------------------------------------ */

async function register(request, env) {
  const ip = clientIp(request);
  await enforceLimit(env, `register:${ip}`, LIMITS.registerPerIp, 'Too many sign-ups from your network. Try again later.');

  const body = await readBody(request);
  const username = str(body.username).trim();
  const email = str(body.email).trim().toLowerCase();
  const password = str(body.password);
  if (!USERNAME_RE.test(username))
    throw new HttpError(400, 'Username must be 3-20 characters: letters, numbers or _');
  if (email.length > 254 || !EMAIL_RE.test(email)) throw new HttpError(400, 'Enter a valid email address');
  validatePassword(password, username, email);

  const taken = await env.DB.prepare('SELECT username = ?1 AS sameName FROM users WHERE username = ?1 OR email = ?2')
    .bind(username, email)
    .first();
  if (taken) throw new HttpError(409, taken.sameName ? 'That username is taken' : 'That email is already registered');

  const { hash, salt } = await hashPassword(password);
  let user;
  try {
    user = await env.DB.prepare(
      'INSERT INTO users (username, email, password_hash, salt, created_at) VALUES (?, ?, ?, ?, ?) RETURNING id, username, email',
    )
      .bind(username, email, hash, salt, now())
      .first();
  } catch (err) {
    if (String(err.message).includes('UNIQUE')) throw new HttpError(409, 'That username or email is taken');
    throw err;
  }
  await recordEvent(env, `register:${ip}`);
  return issueTokens(request, env, user);
}

async function login(request, env) {
  const body = await readBody(request);
  const identifier = str(body.identifier).trim().toLowerCase();
  const password = str(body.password);
  if (!identifier || !password) throw new HttpError(400, 'Enter your username or email and password');
  if (identifier.length > 254 || password.length > 128) throw new HttpError(401, 'Wrong login details');

  const ip = clientIp(request);
  const tooMany = 'Too many failed attempts. Please wait 15 minutes and try again.';
  await enforceLimit(env, `login-ip:${ip}`, LIMITS.loginPerIp, tooMany);
  await enforceLimit(env, `login-id:${identifier}`, LIMITS.loginPerAccount, tooMany);

  const column = identifier.includes('@') ? 'email' : 'username';
  const row = await env.DB.prepare(`SELECT id, username, email, password_hash, salt FROM users WHERE ${column} = ?`)
    .bind(identifier)
    .first();

  let ok = false;
  if (row) ok = await verifyPassword(password, row.password_hash, row.salt);
  else await pbkdf2(password, new Uint8Array(16)); // same timing whether or not the user exists

  if (!ok) {
    await Promise.all([recordEvent(env, `login-ip:${ip}`), recordEvent(env, `login-id:${identifier}`)]);
    throw new HttpError(401, 'Wrong login details');
  }
  await env.DB.prepare('DELETE FROM rate_events WHERE key = ?').bind(`login-id:${identifier}`).run();
  return issueTokens(request, env, row);
}

// Exchange a refresh token for a new access JWT + new refresh token (rotation).
// Re-using an old refresh token (a sign it was stolen) revokes the whole login session.
async function refreshSession(request, env) {
  const token = getCookie(request, refreshCookieName(request));
  if (!token || !/^[a-f0-9]{64}$/.test(token)) throw new HttpError(401, 'Not logged in');
  const hash = await sha256Hex(token);
  const row = await env.DB.prepare(
    'SELECT user_id, family_id, expires_at, revoked_at FROM refresh_tokens WHERE token_hash = ?',
  )
    .bind(hash)
    .first();
  if (!row || row.expires_at < now()) throw new HttpError(401, 'Session expired, please log in again');

  if (row.revoked_at) {
    if (now() - row.revoked_at < REFRESH_GRACE_MS) return json({ ok: true }); // parallel refresh from another tab
    // Old token replayed after it was rotated: assume theft and kill the whole session chain.
    await env.DB.prepare('DELETE FROM refresh_tokens WHERE family_id = ?').bind(row.family_id).run();
    console.warn('refresh token reuse detected; session revoked', { userId: row.user_id });
    throw new HttpError(401, 'Session expired, please log in again');
  }

  const res = await env.DB.prepare('UPDATE refresh_tokens SET revoked_at = ? WHERE token_hash = ? AND revoked_at IS NULL')
    .bind(now(), hash)
    .run();
  if (!res.meta.changes) return json({ ok: true }); // lost a race with another tab

  const user = await env.DB.prepare('SELECT id, username, email FROM users WHERE id = ?').bind(row.user_id).first();
  if (!user) throw new HttpError(401, 'Not logged in');
  return issueTokens(request, env, user, row.family_id);
}

async function logout(request, env) {
  const token = getCookie(request, refreshCookieName(request));
  if (token && /^[a-f0-9]{64}$/.test(token)) {
    const row = await env.DB.prepare('SELECT family_id FROM refresh_tokens WHERE token_hash = ?')
      .bind(await sha256Hex(token))
      .first();
    if (row) await env.DB.prepare('DELETE FROM refresh_tokens WHERE family_id = ?').bind(row.family_id).run();
  }
  return clearAuthCookies(request, json({ ok: true }));
}

/* ------------------------ forgot / reset password ----------------- */
// The reset link carries a signed token with a fingerprint of the current password hash.
// As soon as the password changes the fingerprint no longer matches, so each link works once.

const passwordFingerprint = async (passwordHash) => (await sha256Hex(passwordHash)).slice(0, 32);
const isLocalHost = (url) => ['localhost', '127.0.0.1'].includes(url.hostname);

async function sendResetEmail(env, user, link) {
  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      from: env.RESEND_FROM || 'Vibe Messenger <onboarding@resend.dev>',
      to: [user.email],
      subject: 'Reset your Vibe Messenger password',
      text: `Hi ${user.username},\n\nSomeone (hopefully you) asked to reset your Vibe Messenger password.\nOpen this link within 30 minutes to choose a new one:\n\n${link}\n\nIf it wasn't you, just ignore this email. Your password stays the same.`,
      html: `<div style="font-family:system-ui,sans-serif;max-width:480px;margin:auto;color:#0b1f4b">
        <h2 style="color:#13306e">Reset your password</h2>
        <p>Hi <b>${user.username}</b>,</p>
        <p>Someone (hopefully you) asked to reset your Vibe Messenger password. This link works for 30 minutes and only once.</p>
        <p><a href="${link}" style="display:inline-block;background:#13306e;color:#fff;padding:12px 20px;border-radius:10px;text-decoration:none;font-weight:600">Choose a new password</a></p>
        <p style="color:#5d6c8c;font-size:13px">If it wasn't you, just ignore this email. Your password stays the same.</p></div>`,
    }),
  });
  if (!res.ok) console.error('Resend email failed', res.status, await res.text());
}

async function forgotPassword(request, env, url, ctx) {
  const body = await readBody(request);
  const email = str(body.email).trim().toLowerCase();
  if (email.length > 254 || !EMAIL_RE.test(email)) throw new HttpError(400, 'Enter a valid email address');
  if (!env.RESEND_API_KEY && !isLocalHost(url))
    throw new HttpError(503, "Password reset by email isn't set up on this server yet");

  const ip = clientIp(request);
  const tooMany = 'Too many reset requests. Please try again later.';
  await enforceLimit(env, `forgot-ip:${ip}`, LIMITS.forgotPerIp, tooMany);
  await enforceLimit(env, `forgot-email:${email}`, LIMITS.forgotPerEmail, tooMany);
  await Promise.all([recordEvent(env, `forgot-ip:${ip}`), recordEvent(env, `forgot-email:${email}`)]);

  // Same answer whether or not the account exists, so nobody can probe which emails are registered.
  const answer = json({ ok: true, message: 'If an account uses that email, a reset link is on its way. Check your inbox and spam folder.' });

  const user = await env.DB.prepare('SELECT id, username, email, password_hash FROM users WHERE email = ?').bind(email).first();
  if (!user) return answer;

  const token = await signToken(
    env,
    { sub: String(user.id), fp: await passwordFingerprint(user.password_hash) },
    RESET_TTL_SEC,
    RESET_AUDIENCE,
  );
  const link = `${url.origin}/#reset=${token}`;
  if (!env.RESEND_API_KEY) {
    console.log(`[dev] No RESEND_API_KEY set. Password reset link for ${user.username}: ${link}`);
    return answer;
  }
  ctx.waitUntil(sendResetEmail(env, user, link)); // sent in the background: response time reveals nothing
  return answer;
}

async function resetPassword(request, env) {
  const body = await readBody(request);
  const token = str(body.token);
  const invalid = 'This reset link is invalid, expired or was already used. Request a new one.';
  const p = token && token.length < 2048 ? await verifyToken(env, token, RESET_AUDIENCE) : null;
  if (!p) throw new HttpError(400, invalid);

  const user = await env.DB.prepare('SELECT id, username, email, password_hash FROM users WHERE id = ?').bind(p.id).first();
  if (!user || p.fp !== (await passwordFingerprint(user.password_hash))) throw new HttpError(400, invalid);

  const password = str(body.password);
  validatePassword(password, user.username, user.email);
  const { hash, salt } = await hashPassword(password);
  await env.DB.batch([
    env.DB.prepare('UPDATE users SET password_hash = ?, salt = ? WHERE id = ?').bind(hash, salt, user.id),
    env.DB.prepare('DELETE FROM refresh_tokens WHERE user_id = ?').bind(user.id), // log out everywhere
    env.DB.prepare('DELETE FROM rate_events WHERE key IN (?, ?)').bind(
      `login-id:${user.username.toLowerCase()}`,
      `login-id:${user.email}`,
    ),
  ]);
  return issueTokens(request, env, user);
}

/* ------------------------------------------------------------------ */
/* Account settings                                                    */
/* ------------------------------------------------------------------ */

async function changePassword(request, env, me) {
  const body = await readBody(request);
  const row = await checkPassword(env, me.id, body.currentPassword);
  const password = str(body.newPassword);
  validatePassword(password, row.username, row.email);
  if (await verifyPassword(password, row.password_hash, row.salt))
    throw new HttpError(400, 'Your new password must be different from the old one');
  const { hash, salt } = await hashPassword(password);
  await env.DB.batch([
    env.DB.prepare('UPDATE users SET password_hash = ?, salt = ? WHERE id = ?').bind(hash, salt, me.id),
    env.DB.prepare('DELETE FROM refresh_tokens WHERE user_id = ?').bind(me.id), // log out other devices
  ]);
  return issueTokens(request, env, row); // keep this device logged in
}

// Everyone who can see this user (friends + people sharing a chat).
async function relatedUserIds(env, userId) {
  const { results } = await env.DB.prepare(
    `SELECT user_id AS id FROM chat_members WHERE chat_id IN (SELECT chat_id FROM chat_members WHERE user_id = ?1)
     UNION
     SELECT CASE WHEN requester_id = ?1 THEN addressee_id ELSE requester_id END FROM friendships
     WHERE requester_id = ?1 OR addressee_id = ?1`,
  )
    .bind(userId)
    .all();
  return results.map((r) => r.id);
}

async function deleteAccount(request, env, me) {
  const body = await readBody(request);
  await checkPassword(env, me.id, body.password);
  const id = me.id;

  // Work out what happens to each chat before deleting anything.
  const { results: myChats } = await env.DB.prepare(
    'SELECT c.id, c.is_group FROM chats c JOIN chat_members cm ON cm.chat_id = c.id WHERE cm.user_id = ?',
  )
    .bind(id)
    .all();
  const dropChats = []; // direct chats, private chat, and groups where I'm the last member
  const removedFrom = new Map(); // chatId -> other members to notify
  const groupsLeft = new Map();
  for (const c of myChats) {
    const others = (await memberIds(env, c.id)).filter((u) => u !== id);
    if (!c.is_group || !others.length) {
      dropChats.push(c.id);
      if (others.length) removedFrom.set(c.id, others);
    } else groupsLeft.set(c.id, others);
  }
  const friends = [...(await friendIdSet(env, id, true))];

  const dropJson = JSON.stringify(dropChats);
  const markLen = MEDIA_MARK.length;
  const { results: mediaRows } = await env.DB.prepare(
    `SELECT chat_id, content FROM messages
     WHERE (chat_id IN (SELECT value FROM json_each(?1)) OR sender_id = ?2) AND substr(content, 1, ${markLen}) = ?3`,
  )
    .bind(dropJson, id, MEDIA_MARK)
    .all();

  // One transaction: either everything is deleted or nothing is.
  await env.DB.batch([
    env.DB.prepare('DELETE FROM messages WHERE chat_id IN (SELECT value FROM json_each(?))').bind(dropJson),
    env.DB.prepare('DELETE FROM chat_members WHERE chat_id IN (SELECT value FROM json_each(?))').bind(dropJson),
    env.DB.prepare('DELETE FROM chats WHERE id IN (SELECT value FROM json_each(?))').bind(dropJson),
    env.DB.prepare('DELETE FROM messages WHERE sender_id = ?').bind(id),
    env.DB.prepare('DELETE FROM chat_members WHERE user_id = ?').bind(id),
    // Groups I created live on: hand them to the longest-standing remaining member.
    env.DB.prepare(
      `UPDATE chats SET created_by = (SELECT user_id FROM chat_members WHERE chat_id = chats.id ORDER BY joined_at LIMIT 1)
       WHERE created_by = ?`,
    ).bind(id),
    env.DB.prepare('DELETE FROM friendships WHERE requester_id = ?1 OR addressee_id = ?1').bind(id),
    env.DB.prepare('DELETE FROM refresh_tokens WHERE user_id = ?').bind(id),
    env.DB.prepare('DELETE FROM users WHERE id = ?').bind(id),
  ]);

  // Files and notes live outside the database.
  await Promise.all([
    deleteMediaFiles(env, mediaRows),
    env.FILES.delete(`avatar:${id}`),
    hub(env).deleteAllNotes(id),
  ]);

  // Tell everyone affected.
  for (const [chatId, others] of removedFrom) await notify(env, others, { type: 'chat:remove', chatId });
  for (const [chatId, others] of groupsLeft) {
    const chat = await loadChat(env, chatId);
    if (chat) await notify(env, others, { type: 'chat:upsert', chat });
  }
  await notify(env, friends, { type: 'friends:update' });
  await hub(env).disconnectUser(id);

  return clearAuthCookies(request, json({ ok: true }));
}

/* ------------------------------ avatars --------------------------- */

async function uploadAvatar(request, env, me) {
  await enforceLimit(env, `avatar:${me.id}`, LIMITS.avatars, 'Too many avatar changes. Try again later.');
  const bytes = await readRaw(request, MAX_AVATAR_BYTES);
  if (sniffType(bytes) !== 'image/jpeg') throw new HttpError(415, 'Avatar must be a JPEG image');
  const size = jpegSize(bytes);
  if (!size || size.w !== AVATAR_SIZE || size.h !== AVATAR_SIZE)
    throw new HttpError(400, `Avatar must be exactly ${AVATAR_SIZE}x${AVATAR_SIZE} pixels`);
  const v = now();
  await env.FILES.put(`avatar:${me.id}`, bytes, { metadata: { v } });
  await recordEvent(env, `avatar:${me.id}`);
  await notify(env, [me.id, ...(await relatedUserIds(env, me.id))], { type: 'avatar:update', userId: me.id, v });
  return json({ v });
}

async function removeAvatar(env, me) {
  await env.FILES.delete(`avatar:${me.id}`);
  const v = now();
  await notify(env, [me.id, ...(await relatedUserIds(env, me.id))], { type: 'avatar:update', userId: me.id, v });
  return json({ v });
}

// Serves the uploaded picture, or a generated initial-letter picture if there is none.
async function getAvatar(request, env, userId) {
  const { value, metadata } = await env.FILES.getWithMetadata(`avatar:${userId}`, { type: 'arrayBuffer' });
  const headers = { 'Cache-Control': 'private, max-age=300', 'X-Content-Type-Options': 'nosniff' };
  if (value) {
    const etag = `"a${metadata?.v || 0}"`;
    if (request.headers.get('If-None-Match') === etag) return new Response(null, { status: 304, headers: { ...headers, ETag: etag } });
    return new Response(value, { headers: { ...headers, ETag: etag, 'Content-Type': 'image/jpeg' } });
  }
  const user = await env.DB.prepare('SELECT username FROM users WHERE id = ?').bind(userId).first();
  const name = user?.username || '?';
  let h = 0;
  for (const ch of name) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  const letter = name[0].toUpperCase().replace(/[^A-Z0-9?]/g, '?');
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${AVATAR_SIZE}" height="${AVATAR_SIZE}" viewBox="0 0 100 100"><rect width="100" height="100" fill="${AVATAR_COLORS[h % AVATAR_COLORS.length]}"/><text x="50" y="50" dy=".35em" text-anchor="middle" font-family="system-ui,sans-serif" font-size="46" font-weight="700" fill="#fff">${letter}</text></svg>`;
  return new Response(svg, { headers: { ...headers, 'Content-Type': 'image/svg+xml' } });
}

/* ------------------------------------------------------------------ */
/* Friends                                                             */
/* ------------------------------------------------------------------ */

async function friendIdSet(env, userId, includePending = false) {
  const { results } = await env.DB.prepare(
    `SELECT CASE WHEN requester_id = ?1 THEN addressee_id ELSE requester_id END AS fid
     FROM friendships WHERE (status = 'accepted' OR ?2) AND (requester_id = ?1 OR addressee_id = ?1)`,
  )
    .bind(userId, includePending ? 1 : 0)
    .all();
  return new Set(results.map((r) => r.fid));
}

async function areFriends(env, a, b) {
  const row = await env.DB.prepare(
    `SELECT 1 FROM friendships WHERE status = 'accepted'
     AND ((requester_id = ?1 AND addressee_id = ?2) OR (requester_id = ?2 AND addressee_id = ?1))`,
  )
    .bind(a, b)
    .first();
  return !!row;
}

async function listFriends(env, me) {
  const { results } = await env.DB.prepare(
    `SELECT f.requester_id, f.status, u.id, u.username
     FROM friendships f
     JOIN users u ON u.id = CASE WHEN f.requester_id = ?1 THEN f.addressee_id ELSE f.requester_id END
     WHERE f.requester_id = ?1 OR f.addressee_id = ?1
     ORDER BY u.username COLLATE NOCASE`,
  )
    .bind(me.id)
    .all();
  const out = { friends: [], incoming: [], outgoing: [] };
  for (const r of results) {
    const user = { id: r.id, username: r.username };
    if (r.status === 'accepted') out.friends.push(user);
    else if (r.requester_id === me.id) out.outgoing.push(user);
    else out.incoming.push(user);
  }
  return json(out);
}

async function sendFriendRequest(request, env, me) {
  const body = await readBody(request);
  const username = str(body.username).trim().replace(/^@/, '');
  if (!username) throw new HttpError(400, 'Enter a username');
  const target = await env.DB.prepare('SELECT id, username FROM users WHERE username = ?').bind(username).first();
  if (!target) throw new HttpError(404, `No user called "${username}"`);
  if (target.id === me.id) throw new HttpError(400, "You can't add yourself");
  await enforceLimit(env, `friend-req:${me.id}`, LIMITS.friendRequests, 'Too many friend requests. Try again later.');
  await recordEvent(env, `friend-req:${me.id}`);

  const rel = await env.DB.prepare(
    `SELECT requester_id, status FROM friendships
     WHERE (requester_id = ?1 AND addressee_id = ?2) OR (requester_id = ?2 AND addressee_id = ?1)`,
  )
    .bind(me.id, target.id)
    .first();

  if (rel) {
    if (rel.status === 'accepted') throw new HttpError(409, `You're already friends with ${target.username}`);
    if (rel.requester_id === me.id) throw new HttpError(409, 'Friend request already sent');
    // They already asked us — accept it.
    await env.DB.prepare(`UPDATE friendships SET status = 'accepted' WHERE requester_id = ? AND addressee_id = ?`)
      .bind(target.id, me.id)
      .run();
    await notify(env, [me.id, target.id], { type: 'friends:update' });
    return json({ status: 'accepted', user: target });
  }

  await env.DB.prepare(
    `INSERT INTO friendships (requester_id, addressee_id, status, created_at) VALUES (?, ?, 'pending', ?)`,
  )
    .bind(me.id, target.id, now())
    .run();
  await notify(env, [me.id, target.id], { type: 'friends:update' });
  return json({ status: 'pending', user: target });
}

async function acceptFriend(env, me, otherId) {
  const res = await env.DB.prepare(
    `UPDATE friendships SET status = 'accepted'
     WHERE requester_id = ? AND addressee_id = ? AND status = 'pending'`,
  )
    .bind(otherId, me.id)
    .run();
  if (!res.meta.changes) throw new HttpError(404, 'Friend request not found');
  await notify(env, [me.id, otherId], { type: 'friends:update' });
  return json({ ok: true });
}

// Decline a request, cancel a sent request, or unfriend.
async function removeFriend(env, me, otherId) {
  await env.DB.prepare(
    `DELETE FROM friendships
     WHERE (requester_id = ?1 AND addressee_id = ?2) OR (requester_id = ?2 AND addressee_id = ?1)`,
  )
    .bind(me.id, otherId)
    .run();
  await notify(env, [me.id, otherId], { type: 'friends:update' });
  return json({ ok: true });
}

/* ------------------------------------------------------------------ */
/* Chats                                                               */
/* ------------------------------------------------------------------ */

async function memberIds(env, chatId) {
  const { results } = await env.DB.prepare('SELECT user_id FROM chat_members WHERE chat_id = ?').bind(chatId).all();
  return results.map((r) => r.user_id);
}

async function requireMember(env, chatId, userId) {
  const row = await env.DB.prepare(
    `SELECT c.id, c.is_group, c.dm_key FROM chats c JOIN chat_members cm ON cm.chat_id = c.id
     WHERE c.id = ? AND cm.user_id = ?`,
  )
    .bind(chatId, userId)
    .first();
  if (!row) throw new HttpError(404, 'Chat not found');
  return row;
}

async function loadChat(env, chatId) {
  const [chatRes, membersRes, lastRes] = await env.DB.batch([
    env.DB.prepare('SELECT id, name, is_group, dm_key, created_by, created_at FROM chats WHERE id = ?').bind(chatId),
    env.DB.prepare(
      `SELECT u.id, u.username FROM chat_members cm JOIN users u ON u.id = cm.user_id
       WHERE cm.chat_id = ? ORDER BY u.username COLLATE NOCASE`,
    ).bind(chatId),
    env.DB.prepare(
      `SELECT ${MSG_COLS} FROM messages m JOIN users u ON u.id = m.sender_id
       WHERE m.chat_id = ? ORDER BY m.id DESC LIMIT 1`,
    ).bind(chatId),
  ]);
  const chat = chatRes.results[0];
  if (!chat) return null;
  return shapeChat(chat, membersRes.results, lastRes.results[0]);
}

async function listChats(env, me) {
  const [chatsRes, membersRes, lastRes] = await env.DB.batch([
    env.DB.prepare(
      `SELECT c.id, c.name, c.is_group, c.dm_key, c.created_by, c.created_at
       FROM chats c JOIN chat_members cm ON cm.chat_id = c.id WHERE cm.user_id = ?`,
    ).bind(me.id),
    env.DB.prepare(
      `SELECT cm.chat_id, u.id, u.username FROM chat_members cm JOIN users u ON u.id = cm.user_id
       WHERE cm.chat_id IN (SELECT chat_id FROM chat_members WHERE user_id = ?)
       ORDER BY u.username COLLATE NOCASE`,
    ).bind(me.id),
    env.DB.prepare(
      `SELECT ${MSG_COLS} FROM messages m JOIN users u ON u.id = m.sender_id
       WHERE m.id IN (
         SELECT MAX(id) FROM messages
         WHERE chat_id IN (SELECT chat_id FROM chat_members WHERE user_id = ?)
         GROUP BY chat_id
       )`,
    ).bind(me.id),
  ]);

  const members = new Map();
  for (const r of membersRes.results) {
    if (!members.has(r.chat_id)) members.set(r.chat_id, []);
    members.get(r.chat_id).push({ id: r.id, username: r.username });
  }
  const lasts = new Map(lastRes.results.map((r) => [r.chat_id, r]));
  const chats = chatsRes.results.map((c) => shapeChat(c, members.get(c.id) || [], lasts.get(c.id)));
  chats.sort((a, b) => (b.lastMessage?.createdAt ?? b.createdAt) - (a.lastMessage?.createdAt ?? a.createdAt));
  return json({ chats });
}

// Get or create a chat by its unique dm_key ("a:b" for two friends, "self:id" for the private chat).
async function getOrCreateKeyedChat(env, me, dmKey, userIds) {
  let row = await env.DB.prepare('SELECT id FROM chats WHERE dm_key = ?').bind(dmKey).first();
  if (row) return { chat: await loadChat(env, row.id), created: false };
  try {
    row = await env.DB.prepare(
      `INSERT INTO chats (name, is_group, dm_key, created_by, created_at) VALUES (NULL, 0, ?, ?, ?) RETURNING id`,
    )
      .bind(dmKey, me.id, now())
      .first();
  } catch (err) {
    row = await env.DB.prepare('SELECT id FROM chats WHERE dm_key = ?').bind(dmKey).first();
    if (!row) throw err;
    return { chat: await loadChat(env, row.id), created: false };
  }
  const t = now();
  const insert = env.DB.prepare('INSERT INTO chat_members (chat_id, user_id, joined_at) VALUES (?, ?, ?)');
  await env.DB.batch(userIds.map((uid) => insert.bind(row.id, uid, t)));
  return { chat: await loadChat(env, row.id), created: true };
}

async function openDirectChat(request, env, me) {
  const otherId = toId((await readBody(request)).userId);
  if (otherId === me.id) throw new HttpError(400, 'Use your private chat to message yourself');
  if (!(await areFriends(env, me.id, otherId))) throw new HttpError(403, 'You can only message your friends');
  const dmKey = `${Math.min(me.id, otherId)}:${Math.max(me.id, otherId)}`;
  const { chat, created } = await getOrCreateKeyedChat(env, me, dmKey, [me.id, otherId]);
  if (created) await notify(env, [me.id, otherId], { type: 'chat:upsert', chat });
  return json({ chat });
}

// Private chat: a chat with only yourself in it (like "Saved messages").
async function openSelfChat(env, me) {
  const { chat } = await getOrCreateKeyedChat(env, me, `self:${me.id}`, [me.id]);
  return json({ chat });
}

async function createGroup(request, env, me) {
  const body = await readBody(request);
  const name = str(body.name).trim();
  if (!name) throw new HttpError(400, 'Give your group a name');
  if (name.length > MAX_GROUP_NAME) throw new HttpError(400, `Group name is too long (max ${MAX_GROUP_NAME})`);
  if (!Array.isArray(body.memberIds)) throw new HttpError(400, 'Pick at least one friend');

  const ids = [...new Set(body.memberIds.map(toId))].filter((id) => id !== me.id);
  if (!ids.length) throw new HttpError(400, 'Pick at least one friend');
  if (ids.length + 1 > MAX_GROUP_MEMBERS) throw new HttpError(400, `Groups can have at most ${MAX_GROUP_MEMBERS} members`);
  const friends = await friendIdSet(env, me.id);
  if (ids.some((id) => !friends.has(id))) throw new HttpError(403, 'You can only add your friends');

  const t = now();
  const row = await env.DB.prepare('INSERT INTO chats (name, is_group, created_by, created_at) VALUES (?, 1, ?, ?) RETURNING id')
    .bind(name, me.id, t)
    .first();
  const insert = env.DB.prepare('INSERT INTO chat_members (chat_id, user_id, joined_at) VALUES (?, ?, ?)');
  await env.DB.batch([me.id, ...ids].map((uid) => insert.bind(row.id, uid, t)));

  const chat = await loadChat(env, row.id);
  await notify(env, [me.id, ...ids], { type: 'chat:upsert', chat });
  return json({ chat });
}

async function addMember(request, env, me, chatId) {
  const chatRow = await requireMember(env, chatId, me.id);
  if (!chatRow.is_group) throw new HttpError(400, 'You can only add people to group chats');
  const userId = toId((await readBody(request)).userId);
  if (!(await areFriends(env, me.id, userId))) throw new HttpError(403, 'You can only add your friends');
  const current = await memberIds(env, chatId);
  if (current.includes(userId)) throw new HttpError(409, 'Already in this group');
  if (current.length >= MAX_GROUP_MEMBERS) throw new HttpError(400, 'This group is full');

  await env.DB.prepare('INSERT INTO chat_members (chat_id, user_id, joined_at) VALUES (?, ?, ?)')
    .bind(chatId, userId, now())
    .run();
  const chat = await loadChat(env, chatId);
  await notify(env, [...current, userId], { type: 'chat:upsert', chat });
  return json({ chat });
}

async function leaveGroup(env, me, chatId) {
  const chatRow = await requireMember(env, chatId, me.id);
  if (!chatRow.is_group) throw new HttpError(400, "You can't leave this chat");
  await env.DB.prepare('DELETE FROM chat_members WHERE chat_id = ? AND user_id = ?').bind(chatId, me.id).run();

  const remaining = await memberIds(env, chatId);
  if (!remaining.length) {
    const { results } = await env.DB.prepare('SELECT chat_id, content FROM messages WHERE chat_id = ?').bind(chatId).all();
    await env.DB.batch([
      env.DB.prepare('DELETE FROM messages WHERE chat_id = ?').bind(chatId),
      env.DB.prepare('DELETE FROM chats WHERE id = ?').bind(chatId),
    ]);
    await deleteMediaFiles(env, results);
  } else {
    await env.DB.prepare(
      `UPDATE chats SET created_by = (SELECT user_id FROM chat_members WHERE chat_id = ?1 ORDER BY joined_at LIMIT 1)
       WHERE id = ?1 AND created_by = ?2`,
    )
      .bind(chatId, me.id)
      .run();
    await notify(env, remaining, { type: 'chat:upsert', chat: await loadChat(env, chatId) });
  }
  await notify(env, [me.id], { type: 'chat:remove', chatId });
  return json({ ok: true });
}

/* ------------------------------------------------------------------ */
/* Messages                                                            */
/* ------------------------------------------------------------------ */

async function loadMessage(env, id) {
  const row = await env.DB.prepare(`SELECT ${MSG_COLS} FROM messages m JOIN users u ON u.id = m.sender_id WHERE m.id = ?`)
    .bind(id)
    .first();
  return row ? shapeMessage(row) : null;
}

async function listMessages(env, me, chatId, url) {
  await requireMember(env, chatId, me.id);
  const before = Number(url.searchParams.get('before')) || Number.MAX_SAFE_INTEGER;
  const { results } = await env.DB.prepare(
    `SELECT ${MSG_COLS} FROM messages m JOIN users u ON u.id = m.sender_id
     WHERE m.chat_id = ? AND m.id < ? ORDER BY m.id DESC LIMIT ?`,
  )
    .bind(chatId, before, PAGE_SIZE + 1)
    .all();
  return json({
    messages: results.slice(0, PAGE_SIZE).reverse().map(shapeMessage),
    hasMore: results.length > PAGE_SIZE,
  });
}

// Checks shared by text and media messages. Returns the chat's member ids.
async function prepareSend(env, me, chatId) {
  const chatRow = await requireMember(env, chatId, me.id);
  const [max, windowMs] = LIMITS.messages;
  const recent = await env.DB.prepare('SELECT COUNT(*) AS n FROM messages WHERE sender_id = ? AND created_at > ?')
    .bind(me.id, now() - windowMs)
    .first();
  if (recent.n >= max) throw new HttpError(429, "You're sending messages too fast. Slow down a little.");
  const members = await memberIds(env, chatId);
  if (!chatRow.is_group) {
    const otherId = members.find((id) => id !== me.id);
    if (otherId && !(await areFriends(env, me.id, otherId)))
      throw new HttpError(403, 'You are no longer friends with this person');
  }
  return members;
}

async function insertMessage(env, me, chatId, content, members) {
  const row = await env.DB.prepare(
    `INSERT INTO messages (chat_id, sender_id, content, created_at) VALUES (?, ?, ?, ?)
     RETURNING id, chat_id, sender_id, content, created_at, edited_at, deleted`,
  )
    .bind(chatId, me.id, content, now())
    .first();
  const message = shapeMessage({ ...row, sender: me.username });
  await notify(env, members, { type: 'message:new', message });
  return json({ message });
}

async function sendMessage(request, env, me, chatId) {
  const content = cleanText((await readBody(request)).content);
  const members = await prepareSend(env, me, chatId);
  return insertMessage(env, me, chatId, content, members);
}

async function uploadMedia(request, env, me, chatId) {
  if (Number(request.headers.get('Content-Length') || 0) > MAX_VIDEO_BYTES + 64 * 1024)
    throw new HttpError(413, 'File is too big (max 25 MB for videos, 10 MB for photos)');
  const members = await prepareSend(env, me, chatId);
  await enforceLimit(env, `upload:${me.id}`, LIMITS.uploads, 'Upload limit reached (60 per hour). Try again later.');

  let form;
  try {
    form = await request.formData();
  } catch {
    throw new HttpError(400, 'Invalid upload');
  }
  const file = form.get('file');
  if (!file || typeof file === 'string') throw new HttpError(400, 'No file attached');
  const caption = cleanText(form.get('caption'), { allowEmpty: true });

  const bytes = new Uint8Array(await file.arrayBuffer());
  const type = sniffType(bytes);
  if (!type) throw new HttpError(415, 'Only photos (JPG, PNG, GIF, WebP) and videos (MP4, MOV, WebM) are supported');
  const kind = type.startsWith('image/') ? 'image' : 'video';
  if (kind === 'image' && bytes.length > MAX_IMAGE_BYTES) throw new HttpError(413, 'Photos can be at most 10 MB');
  if (kind === 'video' && bytes.length > MAX_VIDEO_BYTES) throw new HttpError(413, 'Videos can be at most 25 MB');

  const id = crypto.randomUUID();
  const name = (str(file.name).replace(/[^\w.\- ]+/g, '_').slice(0, 80) || kind).trim() || kind;
  await env.FILES.put(mediaKey(chatId, id), bytes, { metadata: { type, name, size: bytes.length, ownerId: me.id } });
  await recordEvent(env, `upload:${me.id}`);

  const media = { id, kind, type, name, size: bytes.length };
  return insertMessage(env, me, chatId, packContent(caption, media), members);
}

// Streams a photo/video to chat members. Supports byte ranges so videos can seek.
async function getMedia(request, env, me, chatId, mediaId) {
  await requireMember(env, chatId, me.id);
  if (!UUID_RE.test(mediaId)) throw new HttpError(404, 'Not found');
  const { value, metadata } = await env.FILES.getWithMetadata(mediaKey(chatId, mediaId), { type: 'arrayBuffer' });
  if (!value || !metadata) throw new HttpError(404, 'File not found');

  const total = value.byteLength;
  const headers = new Headers({
    'Content-Type': metadata.type,
    'Cache-Control': 'private, max-age=31536000, immutable',
    'Accept-Ranges': 'bytes',
    'Content-Disposition': `inline; filename="${metadata.name}"`,
    'X-Content-Type-Options': 'nosniff',
  });
  const m = /^bytes=(\d*)-(\d*)$/.exec(request.headers.get('Range') || '');
  if (m && (m[1] || m[2])) {
    let start;
    let end;
    if (m[1] === '') {
      start = Math.max(0, total - Number(m[2]));
      end = total - 1;
    } else {
      start = Number(m[1]);
      end = m[2] ? Math.min(Number(m[2]), total - 1) : total - 1;
    }
    if (start > end || start >= total) return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${total}` } });
    headers.set('Content-Range', `bytes ${start}-${end}/${total}`);
    headers.set('Content-Length', String(end - start + 1));
    return new Response(value.slice(start, end + 1), { status: 206, headers });
  }
  headers.set('Content-Length', String(total));
  return new Response(value, { headers });
}

async function ownMessage(env, me, id) {
  const row = await env.DB.prepare('SELECT chat_id, sender_id, content, deleted FROM messages WHERE id = ?').bind(id).first();
  if (!row) throw new HttpError(404, 'Message not found');
  await requireMember(env, row.chat_id, me.id);
  if (row.sender_id !== me.id) throw new HttpError(403, 'You can only change your own messages');
  if (row.deleted) throw new HttpError(400, 'This message was deleted');
  return row;
}

async function editMessage(request, env, me, id) {
  const row = await ownMessage(env, me, id);
  const { media } = parseContent(row.content);
  const text = cleanText((await readBody(request)).content, { allowEmpty: !!media }); // a photo can have no caption
  await env.DB.prepare('UPDATE messages SET content = ?, edited_at = ? WHERE id = ?')
    .bind(packContent(text, media), now(), id)
    .run();
  const message = await loadMessage(env, id);
  await notify(env, await memberIds(env, row.chat_id), { type: 'message:edit', message });
  return json({ message });
}

async function deleteMessage(env, me, id) {
  const row = await ownMessage(env, me, id);
  await env.DB.prepare("UPDATE messages SET deleted = 1, content = '' WHERE id = ?").bind(id).run();
  await deleteMediaFiles(env, [row]);
  const message = await loadMessage(env, id);
  await notify(env, await memberIds(env, row.chat_id), { type: 'message:delete', message });
  return json({ message });
}

/* ------------------------------------------------------------------ */
/* Private notes (stored in the Durable Object, never shared)          */
/* ------------------------------------------------------------------ */

function cleanNote(body) {
  const title = str(body.title).trim();
  const text = str(body.body);
  if (title.length > MAX_NOTE_TITLE) throw new HttpError(400, `Title is too long (max ${MAX_NOTE_TITLE})`);
  if (text.length > MAX_NOTE_BODY) throw new HttpError(400, `Note is too long (max ${MAX_NOTE_BODY} characters)`);
  return { title, body: text };
}

async function listNotes(env, me) {
  const notes = await hub(env).listNotes(me.id);
  notes.sort((a, b) => b.updatedAt - a.updatedAt);
  return json({ notes });
}

async function createNote(request, env, me) {
  const data = cleanNote(await readBody(request, 128 * 1024));
  const h = hub(env);
  if ((await h.listNotes(me.id)).length >= MAX_NOTES) throw new HttpError(400, `You can have at most ${MAX_NOTES} notes`);
  const t = now();
  const note = { id: crypto.randomUUID(), ...data, createdAt: t, updatedAt: t };
  await h.putNote(me.id, note);
  return json({ note });
}

async function updateNote(request, env, me, id) {
  if (!UUID_RE.test(id)) throw new HttpError(404, 'Note not found');
  const data = cleanNote(await readBody(request, 128 * 1024));
  const h = hub(env);
  const existing = await h.getNote(me.id, id);
  if (!existing) throw new HttpError(404, 'Note not found');
  const note = { ...existing, ...data, updatedAt: now() };
  await h.putNote(me.id, note);
  return json({ note });
}

async function deleteNote(env, me, id) {
  if (!UUID_RE.test(id)) throw new HttpError(404, 'Note not found');
  await hub(env).deleteNote(me.id, id);
  return json({ ok: true });
}

/* ------------------------------------------------------------------ */
/* Router                                                              */
/* ------------------------------------------------------------------ */

const ALLOWED_BODY_TYPES = ['application/json', 'multipart/form-data', 'image/jpeg'];

async function handleApi(request, env, url, ctx) {
  const { pathname } = url;
  const method = request.method;

  // CSRF protection: state-changing requests must come from our own site.
  if (method !== 'GET' && method !== 'HEAD') {
    const origin = request.headers.get('Origin');
    if (origin && origin !== url.origin) throw new HttpError(403, 'Bad origin');
    if (request.headers.get('Sec-Fetch-Site') === 'cross-site') throw new HttpError(403, 'Bad origin');
    const type = request.headers.get('Content-Type') || '';
    if (request.headers.get('Content-Length') !== '0' && type && !ALLOWED_BODY_TYPES.some((t) => type.startsWith(t)))
      throw new HttpError(415, 'Unsupported content type');
  }

  if (method === 'POST' && pathname === '/api/auth/register') return register(request, env);
  if (method === 'POST' && pathname === '/api/auth/login') return login(request, env);
  if (method === 'POST' && pathname === '/api/auth/refresh') return refreshSession(request, env);
  if (method === 'POST' && pathname === '/api/auth/logout') return logout(request, env);
  if (method === 'POST' && pathname === '/api/auth/forgot') return forgotPassword(request, env, url, ctx);
  if (method === 'POST' && pathname === '/api/auth/reset') return resetPassword(request, env);

  const me = await getUser(request, env);
  if (!me) throw new HttpError(401, 'Not logged in');

  if (method === 'GET' && pathname === '/api/me') {
    const user = await env.DB.prepare('SELECT id, username, email FROM users WHERE id = ?').bind(me.id).first();
    if (!user) throw new HttpError(401, 'Not logged in');
    return json({ user });
  }
  if (method === 'POST' && pathname === '/api/me/password') return changePassword(request, env, me);
  if (method === 'POST' && pathname === '/api/me/delete') return deleteAccount(request, env, me);
  if (method === 'PUT' && pathname === '/api/me/avatar') return uploadAvatar(request, env, me);
  if (method === 'DELETE' && pathname === '/api/me/avatar') return removeAvatar(env, me);

  if (method === 'GET' && pathname === '/api/friends') return listFriends(env, me);
  if (method === 'POST' && pathname === '/api/friends/request') return sendFriendRequest(request, env, me);

  if (method === 'GET' && pathname === '/api/chats') return listChats(env, me);
  if (method === 'POST' && pathname === '/api/chats/direct') return openDirectChat(request, env, me);
  if (method === 'POST' && pathname === '/api/chats/self') return openSelfChat(env, me);
  if (method === 'POST' && pathname === '/api/chats/group') return createGroup(request, env, me);

  if (method === 'GET' && pathname === '/api/notes') return listNotes(env, me);
  if (method === 'POST' && pathname === '/api/notes') return createNote(request, env, me);

  let m;
  if ((m = pathname.match(/^\/api\/avatars\/(\d+)$/)) && method === 'GET') return getAvatar(request, env, toId(m[1]));
  if ((m = pathname.match(/^\/api\/media\/(\d+)\/([0-9a-f-]+)$/)) && method === 'GET')
    return getMedia(request, env, me, toId(m[1]), m[2]);

  if ((m = pathname.match(/^\/api\/friends\/(\d+)\/accept$/)) && method === 'POST') return acceptFriend(env, me, toId(m[1]));
  if ((m = pathname.match(/^\/api\/friends\/(\d+)$/)) && method === 'DELETE') return removeFriend(env, me, toId(m[1]));

  if ((m = pathname.match(/^\/api\/chats\/(\d+)\/messages$/))) {
    if (method === 'GET') return listMessages(env, me, toId(m[1]), url);
    if (method === 'POST') return sendMessage(request, env, me, toId(m[1]));
  }
  if ((m = pathname.match(/^\/api\/chats\/(\d+)\/media$/)) && method === 'POST') return uploadMedia(request, env, me, toId(m[1]));
  if ((m = pathname.match(/^\/api\/chats\/(\d+)\/members$/)) && method === 'POST') return addMember(request, env, me, toId(m[1]));
  if ((m = pathname.match(/^\/api\/chats\/(\d+)\/leave$/)) && method === 'POST') return leaveGroup(env, me, toId(m[1]));

  if ((m = pathname.match(/^\/api\/messages\/(\d+)$/))) {
    if (method === 'PATCH') return editMessage(request, env, me, toId(m[1]));
    if (method === 'DELETE') return deleteMessage(env, me, toId(m[1]));
  }

  if ((m = pathname.match(/^\/api\/notes\/([0-9a-f-]+)$/))) {
    if (method === 'PUT') return updateNote(request, env, me, m[1]);
    if (method === 'DELETE') return deleteNote(env, me, m[1]);
  }

  throw new HttpError(404, 'Not found');
}

async function handleWebSocket(request, env, url) {
  if (request.headers.get('Upgrade') !== 'websocket') return new Response('Expected a WebSocket', { status: 426 });
  // Browsers always send Origin on WebSockets; refuse anything not from our own page.
  if (request.headers.get('Origin') !== url.origin) return new Response('Bad origin', { status: 403 });
  const me = await getUser(request, env);
  if (!me) return new Response('Not logged in', { status: 401 });

  const headers = new Headers(request.headers);
  headers.set('X-User-Id', String(me.id));
  return hub(env).fetch(new Request(request, { headers }));
}

/* --------------------------- security headers --------------------- */

function withSecurityHeaders(response, url) {
  if (response.status === 101) return response; // WebSocket upgrade: leave untouched
  const res = new Response(response.body, response);
  const https = url.protocol === 'https:';
  const wsOrigin = `${https ? 'wss' : 'ws'}://${url.host}`;
  res.headers.set(
    'Content-Security-Policy',
    [
      "default-src 'self'",
      "script-src 'self'",
      "style-src 'self'",
      "img-src 'self' data: blob:",
      "media-src 'self' blob:",
      `connect-src 'self' ${wsOrigin}`,
      "object-src 'none'",
      "base-uri 'none'",
      "form-action 'self'",
      "frame-ancestors 'none'",
    ].join('; '),
  );
  res.headers.set('X-Content-Type-Options', 'nosniff');
  res.headers.set('X-Frame-Options', 'DENY');
  res.headers.set('Referrer-Policy', 'no-referrer');
  res.headers.set('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=()');
  res.headers.set('Cross-Origin-Opener-Policy', 'same-origin');
  res.headers.set('Cross-Origin-Resource-Policy', 'same-origin');
  if (https) res.headers.set('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  return res;
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    let response;

    if (url.pathname === '/ws') {
      response = await handleWebSocket(request, env, url);
    } else if (url.pathname.startsWith('/api/')) {
      try {
        response = await handleApi(request, env, url, ctx);
      } catch (err) {
        if (err instanceof HttpError) response = json({ error: err.message }, err.status);
        else {
          console.error(err);
          response = json({ error: 'Something went wrong' }, 500);
        }
      }
    } else {
      response = await env.ASSETS.fetch(request);
    }

    return withSecurityHeaders(response, url);
  },
};
