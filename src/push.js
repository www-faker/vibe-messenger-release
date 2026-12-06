// Push notifications to the Android app through Firebase Cloud Messaging (FCM HTTP v1).
// Needs a Firebase service account file: FIREBASE_SERVICE_ACCOUNT=/path/to/service-account.json in .env.
// No extra packages: the Google login token is made with Node's own crypto.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { q } from './db.js';
import { getState, updateState } from './user-state.js';
import { ROOT } from './config.js';

const MAX_TOKENS_PER_USER = 5;
const TOKEN_RE = /^[\w:.-]{20,4096}$/;

let account = null;
const file = (process.env.FIREBASE_SERVICE_ACCOUNT || '').trim().replace(/^~(?=\/)/, process.env.HOME || '~');
if (file) {
  try {
    const json = JSON.parse(fs.readFileSync(path.resolve(ROOT, file), 'utf8'));
    if (json.client_email && json.private_key && json.project_id) account = json;
    else console.error('[push] FIREBASE_SERVICE_ACCOUNT is not a Firebase service account file');
  } catch (err) {
    console.error(`[push] Couldn't read FIREBASE_SERVICE_ACCOUNT (${err.code || err.message})`);
  }
}
export const PUSH_READY = Boolean(account);
export const pushProject = account?.project_id || null;

/* -------------------------- Google access token -------------------------- */
let cached = { token: null, exp: 0 };
async function accessToken() {
  if (cached.token && cached.exp > Date.now() + 60_000) return cached.token;
  const now = Math.floor(Date.now() / 1000);
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const unsigned = `${b64({ alg: 'RS256', typ: 'JWT' })}.${b64({
    iss: account.client_email,
    scope: 'https://www.googleapis.com/auth/firebase.messaging',
    aud: account.token_uri || 'https://oauth2.googleapis.com/token',
    iat: now,
    exp: now + 3600,
  })}`;
  const signature = crypto.createSign('RSA-SHA256').update(unsigned).sign(account.private_key, 'base64url');
  const res = await fetch(account.token_uri || 'https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: `${unsigned}.${signature}` }),
    signal: AbortSignal.timeout(10_000),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.access_token) throw new Error(`Google login failed (${res.status} ${data.error || ''})`);
  cached = { token: data.access_token, exp: Date.now() + (data.expires_in || 3600) * 1000 };
  return cached.token;
}

/* ------------------------------ device tokens ------------------------------ */
export function validPushToken(token) {
  return typeof token === 'string' && TOKEN_RE.test(token);
}

// What we know about each phone (shown in the admin center): app version, notifications allowed, last opened.
const keepDevices = (devices, tokens) => Object.fromEntries(Object.entries(devices || {}).filter(([t]) => tokens.includes(t)));

/** Links this phone to the user (and unlinks it from anyone who used it before). `info` comes from the app. */
export async function addPushToken(userId, token, info = null) {
  for (const { id } of q('SELECT id FROM users WHERE id != ?').all(userId)) {
    if (getState(id).pushTokens?.includes(token)) await removePushToken(id, token);
  }
  await updateState(userId, (st) => {
    const pushTokens = [...(st.pushTokens || []).filter((t) => t !== token), token].slice(-MAX_TOKENS_PER_USER);
    const devices = keepDevices(st.appDevices, pushTokens);
    const now = Date.now();
    devices[token] = { ...devices[token], ...(info || {}), firstSeenAt: devices[token]?.firstSeenAt || now, lastSeenAt: now };
    return { pushTokens, appDevices: devices };
  });
}

export async function removePushToken(userId, token) {
  await updateState(userId, (st) => {
    const pushTokens = (st.pushTokens || []).filter((t) => t !== token);
    return { pushTokens, appDevices: keepDevices(st.appDevices, pushTokens) };
  });
}

/** The user's phones with the app (newest use first). */
export function appDevicesOf(userId) {
  const st = getState(userId);
  return (st.pushTokens || [])
    .map((t) => ({ id: t.slice(-8), ...(st.appDevices?.[t] || {}) }))
    .sort((a, b) => (b.lastSeenAt || 0) - (a.lastSeenAt || 0));
}

/* --------------------------------- sending --------------------------------- */
function sendOne(token, data) {
  return sendRaw({ token, data, android: { priority: 'HIGH', ttl: '86400s' } });
}
async function sendRaw(message) {
  const res = await fetch(`https://fcm.googleapis.com/v1/projects/${account.project_id}/messages:send`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${await accessToken()}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ message }),
    signal: AbortSignal.timeout(10_000),
  });
  if (res.ok) return 'ok';
  const err = await res.json().catch(() => ({}));
  const code = err.error?.details?.find((d) => d.errorCode)?.errorCode || err.error?.status;
  // The app was uninstalled or the token is old: forget it.
  if (res.status === 404 || code === 'UNREGISTERED' || (res.status === 400 && code === 'INVALID_ARGUMENT')) return 'gone';
  throw new Error(`FCM ${res.status} ${code || ''}`);
}

/** Admin announcement: a plain notification on every phone of these users (also works in older apps,
 *  because Android shows `notification` messages by itself while the app is closed). */
export async function sendNotice(userIds, title, body) {
  const result = { users: 0, phones: 0, sent: 0, failed: 0 };
  if (!PUSH_READY) return result;
  for (const userId of userIds) {
    const st = getState(userId);
    if (!st.pushTokens?.length || st.banned) continue;
    result.users++;
    for (const token of st.pushTokens) {
      result.phones++;
      try {
        const r = await sendRaw({
          token,
          notification: { title, body },
          data: { type: 'notice', title, body },
          android: { priority: 'HIGH', ttl: '86400s', notification: { channel_id: 'messages', icon: 'ic_notification', color: '#13306e' } },
        });
        if (r === 'gone') {
          await removePushToken(userId, token);
          result.failed++;
        } else result.sent++;
      } catch (err) {
        result.failed++;
        console.error(`[push] ${err.message}`);
      }
    }
  }
  return result;
}

/** Sends `data` (string values) to every phone of these users. Never throws. */
export async function pushToUsers(userIds, data) {
  if (!PUSH_READY) return;
  for (const userId of userIds) {
    const st = getState(userId);
    if (!st.pushTokens?.length || st.banned || !st.emailVerified) continue;
    for (const token of st.pushTokens) {
      try {
        if ((await sendOne(token, data)) === 'gone') await removePushToken(userId, token);
      } catch (err) {
        console.error(`[push] ${err.message}`);
      }
    }
  }
}

/** "alex: hey!" to everyone else in the chat. */
export function pushNewMessage(message, memberIds) {
  if (!PUSH_READY) return;
  const chat = q('SELECT name, is_group FROM chats WHERE id = ?').get(message.chatId);
  if (!chat) return;
  const body = message.content?.trim()
    ? message.content.trim()
    : { video: '🎥 Video', image: '📷 Photo', voice: '🎤 Voice message', document: `📄 ${message.media?.name || 'Document'}` }[message.media?.kind] || 'New message';
  const data = {
    type: 'message',
    chatId: String(message.chatId),
    messageId: String(message.id),
    title: chat.is_group ? `${message.sender} · ${chat.name}` : message.sender,
    body: body.length > 300 ? `${body.slice(0, 300)}…` : body,
    chatName: chat.is_group ? chat.name : message.sender,
  };
  // Archived chats are quiet: no phone notification.
  const to = memberIds.filter((id) => id !== message.senderId && !getState(id).archivedChats?.includes(message.chatId));
  pushToUsers(to, data).catch(() => {});
}
