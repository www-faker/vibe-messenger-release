// /api/me (profile, password, delete account, avatar) and /api/avatars/:id. Login required.
import fs from 'node:fs';
import express from 'express';
import { q, tx } from '../db.js';
import {
  HttpError, str, now, toId, enforceLimit, recordEvent, checkPassword, hashPassword, verifyPassword,
  validatePassword, issueTokens, clearAuthCookies, sniffType, jpegSize,
} from '../security.js';
import { LIMITS, AVATAR_SIZE, MAX_AVATAR_BYTES, MEDIA_MARK, MAX_ABOUT } from '../config.js';
import { memberIds, friendIdSet, loadChat, relatedUserIds, parseContent, areFriends } from '../chat-data.js';
import {
  avatarPath, chatDir, mediaPath, removeQuietly, writeFileAtomic, deleteNotesFile, readProfile, writeProfile, deleteProfileFile, withLock,
} from '../files.js';
import { notify, disconnectUser } from '../realtime.js';

const router = express.Router();
const json = express.json({ limit: '16kb' });
const body = (req) => (req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {});

router.get('/me', async (req, res) => {
  const user = q('SELECT id, username, email FROM users WHERE id = ?').get(req.user.id);
  if (!user) throw new HttpError(401, 'Not logged in');
  res.json({ user: { ...user, about: (await readProfile(user.id)).about } });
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
  await withLock(`profile:${req.user.id}`, () => writeProfile(req.user.id, { about }));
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
      about: (await readProfile(id)).about,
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
    q('DELETE FROM refresh_tokens WHERE user_id = ?').run(row.id); // log out other devices
  });
  issueTokens(req, res, row); // keep this device logged in
});

router.post('/me/delete', json, async (req, res) => {
  const id = req.user.id;
  await checkPassword(id, body(req).password);

  // Work out what happens to each chat before deleting anything.
  const myChats = q('SELECT c.id, c.is_group FROM chats c JOIN chat_members cm ON cm.chat_id = c.id WHERE cm.user_id = ?').all(id);
  const dropChats = []; // direct chats, private chat, and groups where I'm the last member
  const removedFrom = new Map(); // chatId -> other members to notify
  const groupsLeft = new Map();
  for (const c of myChats) {
    const others = memberIds(c.id).filter((u) => u !== id);
    if (!c.is_group || !others.length) {
      dropChats.push(c.id);
      if (others.length) removedFrom.set(c.id, others);
    } else groupsLeft.set(c.id, others);
  }
  const friends = [...friendIdSet(id, true)];
  const dropJson = JSON.stringify(dropChats);
  // My photos/videos in group chats that live on (files in dropped chats go with their folder).
  const myMedia = q(
    `SELECT chat_id, content FROM messages
     WHERE sender_id = ? AND substr(content, 1, ${MEDIA_MARK.length}) = ? AND chat_id NOT IN (SELECT value FROM json_each(?))`,
  ).all(id, MEDIA_MARK, dropJson);

  // One transaction: either everything is deleted or nothing is.
  tx(() => {
    q('DELETE FROM messages WHERE chat_id IN (SELECT value FROM json_each(?))').run(dropJson);
    q('DELETE FROM chat_members WHERE chat_id IN (SELECT value FROM json_each(?))').run(dropJson);
    q('DELETE FROM chats WHERE id IN (SELECT value FROM json_each(?))').run(dropJson);
    q('DELETE FROM messages WHERE sender_id = ?').run(id);
    q('DELETE FROM chat_members WHERE user_id = ?').run(id);
    // Groups I created live on: hand them to the longest-standing remaining member.
    q(`UPDATE chats SET created_by = (SELECT user_id FROM chat_members WHERE chat_id = chats.id ORDER BY joined_at LIMIT 1)
       WHERE created_by = ?`).run(id);
    q('DELETE FROM friendships WHERE requester_id = $id OR addressee_id = $id').run({ id });
    q('DELETE FROM refresh_tokens WHERE user_id = ?').run(id);
    q('DELETE FROM users WHERE id = ?').run(id);
  });

  // Files on disk.
  await Promise.all([
    ...dropChats.map((chatId) => removeQuietly(chatDir(chatId), true)),
    ...myMedia.map((r) => {
      const { media } = parseContent(r.content);
      return media ? removeQuietly(mediaPath(r.chat_id, media)) : null;
    }),
    removeQuietly(avatarPath(id)),
    deleteNotesFile(id),
    deleteProfileFile(id),
  ]);

  // Tell everyone affected, then close this user's live connections.
  for (const [chatId, others] of removedFrom) notify(others, { type: 'chat:remove', chatId });
  for (const [chatId, others] of groupsLeft) notify(others, { type: 'chat:upsert', chat: loadChat(chatId) });
  notify(friends, { type: 'friends:update' });
  disconnectUser(id);

  clearAuthCookies(req, res);
  res.json({ ok: true });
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
