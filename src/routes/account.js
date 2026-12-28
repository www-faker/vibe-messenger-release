// /api/me (profile, password, delete account, avatar) and /api/avatars/:id. Login required.
import fs from 'node:fs';
import express from 'express';
import { q, tx } from '../db.js';
import {
  HttpError, str, now, toId, enforceLimit, recordEvent, checkPassword, hashPassword, verifyPassword,
  validatePassword, issueTokens, clearAuthCookies, sniffType, jpegSize, originOf, usernameProblem,
} from '../security.js';
import { LIMITS, AVATAR_SIZE, MAX_AVATAR_BYTES, MEDIA_MARK, MAX_ABOUT, MAX_PINNED, MAX_BACKGROUND_BYTES, USERNAME_CHANGE_DAYS } from '../config.js';
import { memberIds, friendIdSet, loadChat, relatedUserIds, parseContent, areFriends, requireMember } from '../chat-data.js';
import { avatarPath, backgroundPath, removeQuietly, writeFileAtomic } from '../files.js';
import { getState, updateState } from '../user-state.js';
import { deleteAccount, requestEmailChange, sendVerification, endSessions } from '../account-actions.js';
import { validPushToken, addPushToken, removePushToken } from '../push.js';
import { reviewLink, reviewOf } from '../reviews.js';
import { CHANGELOG } from '../version.js';
import { notify, disconnectUser } from '../realtime.js';

const router = express.Router();
const json = express.json({ limit: '16kb' });
const body = (req) => (req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {});

router.get('/me', async (req, res) => {
  const user = q('SELECT id, username, email FROM users WHERE id = ?').get(req.user.id);
  if (!user) throw new HttpError(401, 'Not logged in');
  const st = getState(user.id);
  res.json({
    user: {
      ...user, about: st.about, emailVerified: st.emailVerified, pendingEmail: st.pendingEmail, emailOptOut: st.emailOptOut,
      hasAvatar: fs.existsSync(avatarPath(user.id)), // a photo they uploaded (not the generated initial)
      pinnedChats: st.pinnedChats || [],
      archivedChats: st.archivedChats || [],
      seenVersion: st.seenVersion || null,
      chatBackground: st.chatBackground || 'default',
      usernameChangedAt: st.usernameChangedAt || null,
    },
  });
});

/* ------------------------------ About me ------------------------------ */
router.put('/me/about', json, async (req, res) => {
  const about = str(body(req).about)
    .replace(/\r\n?/g, '\n')
    .replace(/[^\S\n]+$/gm, '') // trailing spaces
    .replace(/\n{3,}/g, '\n\n') // at most one empty line in a row
    .trim();
  if ([...about].length > MAX_ABOUT) throw new HttpError(400, `"About me" can be at most ${MAX_ABOUT} characters`);
  if (about.split('\n').length > 10) throw new HttpError(400, '"About me" can have at most 10 lines');
  enforceLimit(`about:${req.user.id}`, [30, 60 * 60 * 1000], 'Too many changes. Try again later.');
  recordEvent(`about:${req.user.id}`);
  await updateState(req.user.id, { about });
  notify([req.user.id, ...relatedUserIds(req.user.id)], { type: 'profile:update', userId: req.user.id });
  res.json({ about });
});

// Someone's profile card. You can see people you share a chat with or have a friend request with.
router.get('/users/:id/profile', async (req, res) => {
  const me = req.user.id;
  const id = toId(req.params.id);
  if (id !== me && !relatedUserIds(me).includes(id)) throw new HttpError(404, 'User not found');
  const user = q('SELECT id, username, created_at FROM users WHERE id = ?').get(id);
  if (!user) throw new HttpError(404, 'User not found');
  const sharedGroups = id === me ? [] : q(
    `SELECT c.name FROM chats c
     JOIN chat_members a ON a.chat_id = c.id AND a.user_id = ?
     JOIN chat_members b ON b.chat_id = c.id AND b.user_id = ?
     WHERE c.is_group = 1 ORDER BY c.name COLLATE NOCASE LIMIT 20`,
  ).all(me, id).map((r) => r.name);
  res.json({
    profile: {
      id: user.id,
      username: user.username,
      about: getState(id).about,
      memberSince: user.created_at,
      isMe: id === me,
      isFriend: id !== me && areFriends(me, id),
      sharedGroups,
    },
  });
});

router.post('/me/password', json, async (req, res) => {
  const b = body(req);
  const row = await checkPassword(req.user.id, b.currentPassword);
  const password = str(b.newPassword);
  validatePassword(password, row.username, row.email);
  if (await verifyPassword(password, row.password_hash, row.salt))
    throw new HttpError(400, 'Your new password must be different from the old one');
  const { hash, salt } = await hashPassword(password);
  tx(() => {
    q('UPDATE users SET password_hash = ?, salt = ? WHERE id = ?').run(hash, salt, row.id);
  });
  // Log out every other device right away (4004 = "log in again"), then give this one fresh tokens.
  await endSessions(row.id, 4004, 'Password changed');
  issueTokens(req, res, row);
});

router.post('/me/delete', json, async (req, res) => {
  await checkPassword(req.user.id, body(req).password);
  await deleteAccount(req.user.id);
  clearAuthCookies(req, res);
  res.json({ ok: true });
});

/* ----------------------- email: verify / change ----------------------- */
const localBase = (req) => (['localhost', '127.0.0.1'].includes(new URL(originOf(req)).hostname) ? originOf(req) : undefined);

router.post('/me/verify/resend', async (req, res) => {
  const user = q('SELECT id, username, email FROM users WHERE id = ?').get(req.user.id);
  if (getState(user.id).emailVerified) return res.json({ ok: true, alreadyVerified: true });
  enforceLimit(`verify-resend:${user.id}`, [5, 60 * 60 * 1000], 'You asked for many emails already. Wait a bit and check your spam folder.');
  recordEvent(`verify-resend:${user.id}`);
  await sendVerification(user, localBase(req));
  res.json({ ok: true, email: user.email });
});

// Change email: needs the current password; the new address gets a confirmation link.
// (Also used to fix a mistyped email before the account is verified.)
router.post('/me/email', json, async (req, res) => {
  const b = body(req);
  const user = await checkPassword(req.user.id, b.password);
  enforceLimit(`email-change:${user.id}`, [5, 60 * 60 * 1000], 'Too many email changes. Try again later.');
  recordEvent(`email-change:${user.id}`);
  await requestEmailChange(user, str(b.email), localBase(req));
  res.json({ ok: true, pendingEmail: getState(user.id).pendingEmail });
});

router.delete('/me/email/pending', async (req, res) => {
  await updateState(req.user.id, { pendingEmail: null });
  res.json({ ok: true });
});

// Android app: this phone's notification token (Firebase). Sent by the app after every start.
// The app sends this on every start (and when it comes back to the screen): its token + what the admin center shows.
router.post('/me/push', json, async (req, res) => {
  const b = body(req);
  if (!validPushToken(b.token)) throw new HttpError(400, 'Invalid push token');
  const ua = String(req.get('user-agent') || '').match(/VibeMessengerAndroid\/(\S{1,60})(?:.*VibeMessengerCode\/(\d{1,9}))?/);
  const model = String(req.get('user-agent') || '').match(/Android [\d.]+; ([^;)]{1,60})/);
  const info = {
    version: ua?.[1] || null,
    code: ua?.[2] ? Number(ua[2]) : null,
    android: String(req.get('user-agent') || '').match(/Android ([\d.]{1,10})/)?.[1] || null,
    model: model?.[1]?.replace(/ Build\/.*$/, '').trim() || null,
    notifications: typeof b.notifications === 'boolean' ? b.notifications : null,
  };
  await addPushToken(req.user.id, b.token, info);
  res.json({ ok: true });
});
router.delete('/me/push', json, async (req, res) => {
  const token = body(req).token;
  if (validPushToken(token)) await removePushToken(req.user.id, token);
  res.json({ ok: true });
});

/* --------------------------- change username --------------------------- */
// Once every USERNAME_CHANGE_DAYS days, with your password. Chats and friends keep working (they use your account id).
const DAY_MS = 24 * 60 * 60 * 1000;
router.post('/me/username', json, async (req, res) => {
  const b = body(req);
  const username = str(b.username).trim();
  const problem = usernameProblem(username);
  if (problem) throw new HttpError(400, problem);
  const me = q('SELECT id, username, email FROM users WHERE id = ?').get(req.user.id);
  if (username === me.username) throw new HttpError(400, "That's already your username");
  const st = getState(me.id);
  const nextAllowed = (st.usernameChangedAt || 0) + USERNAME_CHANGE_DAYS * DAY_MS;
  if (Date.now() < nextAllowed)
    throw new HttpError(429, `You can change your username once every ${USERNAME_CHANGE_DAYS} days. Next change possible on ${new Date(nextAllowed).toDateString()}.`);
  await checkPassword(me.id, b.password);
  // Taken by someone else? ("Maks" also blocks "maks", but you may change your own capitals.)
  if (q('SELECT id FROM users WHERE username = ? AND id != ?').get(username, me.id)) throw new HttpError(409, 'That username is taken');
  try {
    q('UPDATE users SET username = ? WHERE id = ?').run(username, me.id);
  } catch (err) {
    if (/UNIQUE/i.test(err.message)) throw new HttpError(409, 'That username is taken');
    throw err;
  }
  await updateState(me.id, { usernameChangedAt: Date.now() });
  notify([me.id, ...relatedUserIds(me.id)], { type: 'user:renamed', userId: me.id, username });
  issueTokens(req, res, { ...me, username }); // a fresh login with the new name (answers with the user)
});

/* ---------------------------- chat background ---------------------------- */
export const BACKGROUNDS = ['default', 'dots', 'sunset', 'ocean', 'mint', 'bubbles', 'grid', 'night', 'lavender', 'custom'];
router.put('/me/background', json, async (req, res) => {
  const bg = str(body(req).background);
  if (!BACKGROUNDS.includes(bg)) throw new HttpError(400, 'Unknown background');
  if (bg === 'custom' && !fs.existsSync(backgroundPath(req.user.id))) throw new HttpError(400, 'Upload a photo first');
  await updateState(req.user.id, { chatBackground: bg });
  notify([req.user.id], { type: 'background:update', background: bg, v: now() }); // your other devices
  res.json({ background: bg });
});
// Your own photo (made smaller in the browser first, JPEG).
router.put('/me/background/photo', express.raw({ type: 'image/jpeg', limit: MAX_BACKGROUND_BYTES }), async (req, res) => {
  const me = req.user;
  enforceLimit(`avatar:${me.id}`, LIMITS.avatars, 'Too many photo changes. Try again later.');
  const bytes = req.body;
  if (!Buffer.isBuffer(bytes) || sniffType(bytes) !== 'image/jpeg') throw new HttpError(415, 'The background must be a JPEG image');
  const size = jpegSize(bytes);
  if (!size || size.w > 2400 || size.h > 2400) throw new HttpError(400, 'The background photo is too big');
  await writeFileAtomic(backgroundPath(me.id), bytes);
  recordEvent(`avatar:${me.id}`);
  await updateState(me.id, { chatBackground: 'custom' });
  const v = now();
  notify([me.id], { type: 'background:update', background: 'custom', v });
  res.json({ background: 'custom', v });
});
router.get('/me/background/photo', (req, res) => {
  const file = backgroundPath(req.user.id);
  if (!fs.existsSync(file)) throw new HttpError(404, 'No background photo');
  res.sendFile(file, { cacheControl: false, headers: { 'Content-Type': 'image/jpeg', 'Cache-Control': 'private, max-age=31536000, immutable' } });
});

// Pin / unpin a chat for yourself (only you see your pins). The newest pin goes to the top.
router.put('/me/pins/:chatId', json, async (req, res) => {
  const chatId = toId(req.params.chatId);
  const pinned = body(req).pinned === true;
  const me = req.user.id;
  if (pinned) {
    const chat = requireMember(chatId, me);
    if (typeof chat.dm_key === 'string' && chat.dm_key.startsWith('self:')) throw new HttpError(400, 'Your private chat is always at the top');
  }
  const st = await updateState(me, (cur) => {
    // Forget pins of chats you're no longer in.
    const mine = new Set(q('SELECT chat_id FROM chat_members WHERE user_id = ?').all(me).map((r) => r.chat_id));
    const list = (cur.pinnedChats || []).filter((id) => id !== chatId && mine.has(id));
    if (pinned && list.length >= MAX_PINNED) throw new HttpError(400, `You can pin up to ${MAX_PINNED} chats. Unpin one first.`);
    // Pinning takes a chat out of the archive.
    const archived = (cur.archivedChats || []).filter((id) => mine.has(id) && !(pinned && id === chatId));
    return { pinnedChats: pinned ? [chatId, ...list] : list, archivedChats: archived };
  });
  notify([me], { type: 'pins:update', pinnedChats: st.pinnedChats, archivedChats: st.archivedChats }); // your other devices
  res.json({ pinnedChats: st.pinnedChats, archivedChats: st.archivedChats });
});

// Archive / unarchive a chat for yourself. Archived chats sit in "Archived" and stay there when new messages come,
// without phone notifications (like WhatsApp). Archiving also unpins.
router.put('/me/archive/:chatId', json, async (req, res) => {
  const chatId = toId(req.params.chatId);
  const archived = body(req).archived === true;
  const me = req.user.id;
  if (archived) {
    const chat = requireMember(chatId, me);
    if (typeof chat.dm_key === 'string' && chat.dm_key.startsWith('self:')) throw new HttpError(400, "Your private chat can't be archived");
  }
  const st = await updateState(me, (cur) => {
    const mine = new Set(q('SELECT chat_id FROM chat_members WHERE user_id = ?').all(me).map((r) => r.chat_id));
    const list = (cur.archivedChats || []).filter((id) => id !== chatId && mine.has(id));
    return {
      archivedChats: archived ? [chatId, ...list] : list,
      pinnedChats: (cur.pinnedChats || []).filter((id) => mine.has(id) && !(archived && id === chatId)),
    };
  });
  notify([me], { type: 'pins:update', pinnedChats: st.pinnedChats, archivedChats: st.archivedChats });
  res.json({ pinnedChats: st.pinnedChats, archivedChats: st.archivedChats });
});

// You closed the "What's new" pop-up for this version (so it doesn't show again, on any device).
router.put('/me/seen-version', json, async (req, res) => {
  const version = String(body(req).version || '');
  if (!CHANGELOG.some((e) => e.version === version)) throw new HttpError(400, 'Unknown version');
  await updateState(req.user.id, { seenVersion: version });
  res.json({ ok: true });
});

// Settings → "Rate the app": a review link for yourself (same page as the one in the feedback email).
router.get('/me/review-link', (req, res) => {
  const url = new URL(reviewLink(req.user.id, originOf(req)));
  res.json({ url: url.pathname + url.search, reviewed: !!reviewOf(req.user.id) });
});

router.put('/me/email-prefs', json, async (req, res) => {
  const st = await updateState(req.user.id, { emailOptOut: !!body(req).optOut });
  res.json({ emailOptOut: st.emailOptOut });
});

/* ------------------------------ avatars --------------------------- */
// The browser crops and scales to 125x125; the server double-checks the real image size.

router.put('/me/avatar', express.raw({ type: 'image/jpeg', limit: MAX_AVATAR_BYTES }), async (req, res) => {
  const me = req.user;
  enforceLimit(`avatar:${me.id}`, LIMITS.avatars, 'Too many photo changes. Try again later.');
  const bytes = req.body;
  if (!Buffer.isBuffer(bytes) || sniffType(bytes) !== 'image/jpeg') throw new HttpError(415, 'Profile photo must be a JPEG image');
  const size = jpegSize(bytes);
  if (!size || size.w !== AVATAR_SIZE || size.h !== AVATAR_SIZE)
    throw new HttpError(400, `Profile photo must be exactly ${AVATAR_SIZE}x${AVATAR_SIZE} pixels`);
  await writeFileAtomic(avatarPath(me.id), bytes);
  recordEvent(`avatar:${me.id}`);
  const v = now();
  notify([me.id, ...relatedUserIds(me.id)], { type: 'avatar:update', userId: me.id, v });
  res.json({ v });
});

router.delete('/me/avatar', async (req, res) => {
  await removeQuietly(avatarPath(req.user.id));
  const v = now();
  notify([req.user.id, ...relatedUserIds(req.user.id)], { type: 'avatar:update', userId: req.user.id, v });
  res.json({ v });
});

// The uploaded photo, or a generated initial-letter picture.
// "no-cache" = the browser always asks whether the photo changed (cheap thanks to ETag/304),
// so a new photo shows up for everyone right after a page reload too.
router.get('/avatars/:id', (req, res) => {
  const id = toId(req.params.id);
  res.set('Cache-Control', 'private, no-cache');
  const file = avatarPath(id);
  if (fs.existsSync(file)) return res.sendFile(file, { cacheControl: false, headers: { 'Content-Type': 'image/jpeg' } });

  const name = q('SELECT username FROM users WHERE id = ?').get(id)?.username || '?';
  let h = 0;
  for (const ch of name) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  const letter = name[0].toUpperCase().replace(/[^A-Z0-9?]/g, '?');
  res.type('image/svg+xml').send(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${AVATAR_SIZE}" height="${AVATAR_SIZE}" viewBox="0 0 100 100"><rect width="100" height="100" fill="hsl(${h % 360}, 58%, 42%)"/><text x="50" y="50" dy=".35em" text-anchor="middle" font-family="system-ui,sans-serif" font-size="46" font-weight="700" fill="#fff">${letter}</text></svg>`,
  );
});

export default router;
