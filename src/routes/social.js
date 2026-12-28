// Friends and chats (direct, private, groups). Login required.
import express from 'express';
import { q, tx } from '../db.js';
import { HttpError, str, now, toId, enforceLimit, recordEvent } from '../security.js';
import { LIMITS, MAX_GROUP_NAME, MAX_GROUP_MEMBERS } from '../config.js';
import {
  MSG_COLS, shapeChat, memberIds, requireMember, loadChat, friendIdSet, areFriends,
} from '../chat-data.js';
import { chatDir, removeQuietly } from '../files.js';
import { notify } from '../realtime.js';
import { getState, updateState } from '../user-state.js';

const router = express.Router();
router.use(express.json({ limit: '16kb' }));
const body = (req) => (req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {});

/* ------------------------------ friends --------------------------- */

router.get('/friends', (req, res) => {
  const rows = q(
    `SELECT f.requester_id, f.status, u.id, u.username
     FROM friendships f
     JOIN users u ON u.id = CASE WHEN f.requester_id = $me THEN f.addressee_id ELSE f.requester_id END
     WHERE f.requester_id = $me OR f.addressee_id = $me
     ORDER BY u.username COLLATE NOCASE`,
  ).all({ me: req.user.id });
  const out = { friends: [], incoming: [], outgoing: [] };
  for (const r of rows) {
    const user = { id: r.id, username: r.username };
    if (r.status === 'accepted') out.friends.push(user);
    else if (r.requester_id === req.user.id) out.outgoing.push(user);
    else out.incoming.push(user);
  }
  res.json(out);
});

router.post('/friends/request', (req, res) => {
  const me = req.user;
  const username = str(body(req).username).trim().replace(/^@/, '');
  if (!username) throw new HttpError(400, 'Enter a username');
  // Exact spelling, capitals included ("Maks", not "maks"). Wrong capitals get a hint with the right spelling.
  const target = q('SELECT id, username FROM users WHERE username = ? COLLATE BINARY').get(username);
  if (!target) {
    const close = q('SELECT username FROM users WHERE username = ?').get(username); // same letters, other capitals
    if (close) throw new HttpError(404, `No user called "${username}". Did you mean "${close.username}"? Usernames are case-sensitive.`);
    throw new HttpError(404, `No user called "${username}"`);
  }
  if (target.id === me.id) throw new HttpError(400, "You can't add yourself");
  enforceLimit(`friend-req:${me.id}`, LIMITS.friendRequests, 'Too many friend requests. Try again later.');
  recordEvent(`friend-req:${me.id}`);

  const rel = q(
    `SELECT requester_id, status FROM friendships
     WHERE (requester_id = $a AND addressee_id = $b) OR (requester_id = $b AND addressee_id = $a)`,
  ).get({ a: me.id, b: target.id });
  const user = { id: target.id, username: target.username };

  if (rel) {
    if (rel.status === 'accepted') throw new HttpError(409, `You're already friends with ${target.username}`);
    if (rel.requester_id === me.id) throw new HttpError(409, 'Friend request already sent');
    // They already asked us: accept it.
    q(`UPDATE friendships SET status = 'accepted' WHERE requester_id = ? AND addressee_id = ?`).run(target.id, me.id);
    notify([me.id, target.id], { type: 'friends:update' });
    return res.json({ status: 'accepted', user });
  }
  q(`INSERT INTO friendships (requester_id, addressee_id, status, created_at) VALUES (?, ?, 'pending', ?)`).run(me.id, target.id, now());
  notify([me.id, target.id], { type: 'friends:update' });
  res.json({ status: 'pending', user });
});

router.post('/friends/:id/accept', (req, res) => {
  const otherId = toId(req.params.id);
  const { changes } = q(
    `UPDATE friendships SET status = 'accepted' WHERE requester_id = ? AND addressee_id = ? AND status = 'pending'`,
  ).run(otherId, req.user.id);
  if (!changes) throw new HttpError(404, 'Friend request not found');
  notify([req.user.id, otherId], { type: 'friends:update' });
  res.json({ ok: true });
});

// Decline a request, cancel a sent request, or unfriend.
router.delete('/friends/:id', (req, res) => {
  const otherId = toId(req.params.id);
  q(
    `DELETE FROM friendships
     WHERE (requester_id = $a AND addressee_id = $b) OR (requester_id = $b AND addressee_id = $a)`,
  ).run({ a: req.user.id, b: otherId });
  notify([req.user.id, otherId], { type: 'friends:update' });
  res.json({ ok: true });
});

/* ------------------------------- chats ---------------------------- */

router.get('/chats', async (req, res) => {
  const me = req.user.id;
  let st = getState(me);
  // First time with unread counts: everything that already exists counts as read.
  if (st.readBase == null) st = await updateState(me, { readBase: q('SELECT MAX(id) AS n FROM messages').get().n || 0 });
  const chats = q(
    `SELECT c.id, c.name, c.is_group, c.dm_key, c.created_by, c.created_at
     FROM chats c JOIN chat_members cm ON cm.chat_id = c.id WHERE cm.user_id = ?`,
  ).all(me);
  const members = new Map();
  for (const r of q(
    `SELECT cm.chat_id, u.id, u.username FROM chat_members cm JOIN users u ON u.id = cm.user_id
     WHERE cm.chat_id IN (SELECT chat_id FROM chat_members WHERE user_id = ?) ORDER BY u.username COLLATE NOCASE`,
  ).all(me)) {
    if (!members.has(r.chat_id)) members.set(r.chat_id, []);
    members.get(r.chat_id).push({ id: r.id, username: r.username });
  }
  const lasts = new Map(
    q(
      `SELECT ${MSG_COLS} FROM messages m JOIN users u ON u.id = m.sender_id
       WHERE m.id IN (SELECT MAX(id) FROM messages WHERE chat_id IN (SELECT chat_id FROM chat_members WHERE user_id = ?) GROUP BY chat_id)`,
    ).all(me).map((r) => [r.chat_id, r]),
  );
  const unread = q(
    `SELECT COUNT(*) AS n FROM messages m JOIN chat_members cm ON cm.chat_id = m.chat_id AND cm.user_id = $me
     WHERE m.chat_id = $chat AND m.id > $after AND m.sender_id != $me AND m.deleted = 0 AND m.created_at >= cm.joined_at`,
  );
  const out = chats.map((c) => ({
    ...shapeChat(c, members.get(c.id) || [], lasts.get(c.id)),
    unread: unread.get({ me, chat: c.id, after: Math.max(st.readBase, st.lastRead?.[c.id] || 0) }).n,
  }));
  out.sort((a, b) => (b.lastMessage?.createdAt ?? b.createdAt) - (a.lastMessage?.createdAt ?? a.createdAt));
  res.json({ chats: out });
});

// You've seen everything in this chat (also clears the number on your other devices).
router.put('/chats/:id/read', async (req, res) => {
  const me = req.user.id;
  const chatId = toId(req.params.id);
  requireMember(chatId, me);
  const last = q('SELECT MAX(id) AS n FROM messages WHERE chat_id = ?').get(chatId).n || 0;
  if ((getState(me).lastRead?.[chatId] || 0) < last) {
    await updateState(me, (st) => ({ lastRead: { ...st.lastRead, [chatId]: last } }));
    notify([me], { type: 'chat:read', chatId });
  }
  res.json({ ok: true });
});

// Get or create a chat by its unique key ("a:b" for two friends, "self:id" for the private chat).
function getOrCreateKeyedChat(meId, dmKey, userIds) {
  const existing = q('SELECT id FROM chats WHERE dm_key = ?').get(dmKey);
  if (existing) return { chat: loadChat(existing.id), created: false };
  const id = tx(() => {
    const t = now();
    const row = q('INSERT INTO chats (name, is_group, dm_key, created_by, created_at) VALUES (NULL, 0, ?, ?, ?) RETURNING id').get(dmKey, meId, t);
    for (const uid of userIds) q('INSERT INTO chat_members (chat_id, user_id, joined_at) VALUES (?, ?, ?)').run(row.id, uid, t);
    return row.id;
  });
  return { chat: loadChat(id), created: true };
}

router.post('/chats/direct', (req, res) => {
  const me = req.user.id;
  const otherId = toId(body(req).userId);
  if (otherId === me) throw new HttpError(400, 'Use your private chat to message yourself');
  if (!areFriends(me, otherId)) throw new HttpError(403, 'You can only message your friends');
  const { chat, created } = getOrCreateKeyedChat(me, `${Math.min(me, otherId)}:${Math.max(me, otherId)}`, [me, otherId]);
  if (created) notify([me, otherId], { type: 'chat:upsert', chat });
  res.json({ chat });
});

// Private chat: a chat with only yourself in it.
router.post('/chats/self', (req, res) => {
  res.json({ chat: getOrCreateKeyedChat(req.user.id, `self:${req.user.id}`, [req.user.id]).chat });
});

router.post('/chats/group', (req, res) => {
  const me = req.user.id;
  const b = body(req);
  const name = str(b.name).trim();
  if (!name) throw new HttpError(400, 'Give your group a name');
  if (name.length > MAX_GROUP_NAME) throw new HttpError(400, `Group name is too long (max ${MAX_GROUP_NAME})`);
  if (!Array.isArray(b.memberIds)) throw new HttpError(400, 'Pick at least one friend');
  const ids = [...new Set(b.memberIds.map(toId))].filter((id) => id !== me);
  if (!ids.length) throw new HttpError(400, 'Pick at least one friend');
  if (ids.length + 1 > MAX_GROUP_MEMBERS) throw new HttpError(400, `Groups can have at most ${MAX_GROUP_MEMBERS} members`);
  const friends = friendIdSet(me);
  if (ids.some((id) => !friends.has(id))) throw new HttpError(403, 'You can only add your friends');

  const chatId = tx(() => {
    const t = now();
    const row = q('INSERT INTO chats (name, is_group, created_by, created_at) VALUES (?, 1, ?, ?) RETURNING id').get(name, me, t);
    for (const uid of [me, ...ids]) q('INSERT INTO chat_members (chat_id, user_id, joined_at) VALUES (?, ?, ?)').run(row.id, uid, t);
    return row.id;
  });
  const chat = loadChat(chatId);
  notify([me, ...ids], { type: 'chat:upsert', chat });
  res.json({ chat });
});

router.post('/chats/:id/members', (req, res) => {
  const me = req.user.id;
  const chatId = toId(req.params.id);
  if (!requireMember(chatId, me).is_group) throw new HttpError(400, 'You can only add people to group chats');
  const userId = toId(body(req).userId);
  if (!areFriends(me, userId)) throw new HttpError(403, 'You can only add your friends');
  const current = memberIds(chatId);
  if (current.includes(userId)) throw new HttpError(409, 'Already in this group');
  if (current.length >= MAX_GROUP_MEMBERS) throw new HttpError(400, 'This group is full');
  q('INSERT INTO chat_members (chat_id, user_id, joined_at) VALUES (?, ?, ?)').run(chatId, userId, now());
  const chat = loadChat(chatId);
  notify([...current, userId], { type: 'chat:upsert', chat });
  res.json({ chat });
});

router.post('/chats/:id/leave', async (req, res) => {
  const me = req.user.id;
  const chatId = toId(req.params.id);
  if (!requireMember(chatId, me).is_group) throw new HttpError(400, "You can't leave this chat");
  q('DELETE FROM chat_members WHERE chat_id = ? AND user_id = ?').run(chatId, me);
  const remaining = memberIds(chatId);
  if (!remaining.length) {
    tx(() => {
      q('DELETE FROM messages WHERE chat_id = ?').run(chatId);
      q('DELETE FROM chats WHERE id = ?').run(chatId);
    });
    await removeQuietly(chatDir(chatId), true); // its photos & videos
  } else {
    q(`UPDATE chats SET created_by = (SELECT user_id FROM chat_members WHERE chat_id = $c ORDER BY joined_at LIMIT 1)
       WHERE id = $c AND created_by = $me`).run({ c: chatId, me });
    notify(remaining, { type: 'chat:upsert', chat: loadChat(chatId) });
  }
  notify([me], { type: 'chat:remove', chatId });
  res.json({ ok: true });
});

export default router;
