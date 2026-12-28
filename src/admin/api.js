// Admin center API (mounted at /api on the admin-only server). Every route here requires the admin login.
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import express from 'express';
import { q } from '../db.js';
import { HttpError, toId, str } from '../security.js';
import { DIRS, DATA_DIR, MAIL_READY, PUBLIC_URL, UUID_RE, ROOT } from '../config.js';
import { parseContent, loadChat, memberIds } from '../chat-data.js';
import { avatarPath, groupPhotoPath, removeQuietly, writeFileAtomic, withLock } from '../files.js';
import { DOC_TYPES } from '../files.js';
import { findLinks } from '../routes/messages.js';
import { listReviews, reviewStats, reviewOf, deleteReview } from '../reviews.js';
import { getState, updateState } from '../user-state.js';
import { notify } from '../realtime.js';
import { appDevicesOf, sendNotice, PUSH_READY } from '../push.js';
import { mailProvider, fillTemplate, escapeHtml } from '../mailer.js';
import {
  deleteAccount, deleteMessage, setPassword, banUser, unbanUser, createUser, sendVerification, applyEmailChange,
  markVerified, endSessions, sendPasswordReset,
} from '../account-actions.js';
import {
  listTemplates, getTemplate, saveTemplate, deleteTemplate, getSettings, saveSettings, readLog, sendTemplateToMany,
  runFeedbackEmails,
} from '../auto-emails.js';
import { emailProblem } from '../email-check.js';

const router = express.Router();
const user = (id) => {
  const u = q('SELECT id, username, email, created_at FROM users WHERE id = ?').get(toId(id));
  if (!u) throw new HttpError(404, 'User not found');
  return u;
};
const DAY = 24 * 60 * 60 * 1000;

/* ------------------------------ dashboard ------------------------------ */
router.get('/stats', (req, res) => {
  const count = (sql, ...a) => q(sql).get(...a).n;
  const ids = q('SELECT id FROM users').all().map((r) => r.id);
  const states = ids.map(getState);
  const log = readLog();
  let mediaFiles = 0;
  let mediaBytes = 0;
  for (const f of walkUploads()) {
    mediaFiles++;
    mediaBytes += f.size;
  }
  res.json({
    users: ids.length,
    verified: states.filter((s) => s.emailVerified).length,
    banned: states.filter((s) => s.banned).length,
    activeToday: states.filter((s) => s.lastSeenAt && s.lastSeenAt > Date.now() - DAY).length,
    withApp: states.filter((s) => s.pushTokens?.length).length,
    newThisWeek: count('SELECT COUNT(*) n FROM users WHERE created_at > ?', Date.now() - 7 * DAY),
    chats: count('SELECT COUNT(*) n FROM chats WHERE is_group = 0'),
    groups: count('SELECT COUNT(*) n FROM chats WHERE is_group = 1'),
    messages: count('SELECT COUNT(*) n FROM messages WHERE deleted = 0'),
    messagesToday: count('SELECT COUNT(*) n FROM messages WHERE created_at > ?', Date.now() - DAY),
    mediaFiles,
    mediaBytes,
    reviews: reviewStats(),
    emailsSent24h: log.filter((e) => e.ok && e.at > Date.now() - DAY).length,
    emailsFailed24h: log.filter((e) => !e.ok && e.at > Date.now() - DAY).length,
    mail: { ready: MAIL_READY, provider: mailProvider, publicUrl: PUBLIC_URL || null },
    dataDir: DATA_DIR,
  });
});

/* ------------------------------ phone app ------------------------------ */
// The newest app build this server offers (normal and stage), to mark phones with an old app.
function latestApp(file) {
  try {
    return JSON.parse(fs.readFileSync(path.join(ROOT, 'dist', file), 'utf8'));
  } catch {
    return null;
  }
}
function devicesWithStatus(userId) {
  const normal = latestApp('app-version.json');
  const stage = latestApp('stage-version.json');
  return appDevicesOf(userId).map((d) => {
    const isStage = /-stage-/.test(d.version || '');
    const latest = isStage ? stage : normal;
    return { ...d, stage: isStage, latest: latest?.versionName || null, outdated: !!(latest && d.code && d.code < latest.versionCode) };
  });
}

// Admin announcements to phones (notification only, not a chat message). Kept in data/admin/notices.json.
const NOTICES = path.join(DIRS.admin, 'notices.json');
const readNotices = () => {
  try {
    return JSON.parse(fs.readFileSync(NOTICES, 'utf8'));
  } catch {
    return [];
  }
};
function noticeText(b) {
  const title = str(b?.title).trim().slice(0, 80);
  const body = str(b?.body).trim().slice(0, 500);
  if (!title || !body) throw new HttpError(400, 'Write a title and a message');
  return { title, body };
}
async function sendAndLog(userIds, text, to) {
  if (!PUSH_READY) throw new HttpError(400, 'Phone notifications are off on this server (FIREBASE_SERVICE_ACCOUNT is not set)');
  const result = await sendNotice(userIds, text.title, text.body);
  await withLock('admin:notices', async () => {
    const log = [{ at: Date.now(), to, ...text, ...result }, ...readNotices()].slice(0, 200);
    await fsp.mkdir(DIRS.admin, { recursive: true });
    await writeFileAtomic(NOTICES, JSON.stringify(log, null, 1));
  });
  return result;
}
router.post('/users/:id/notify', async (req, res) => {
  const u = user(req.params.id);
  const text = noticeText(req.body);
  const st = getState(u.id);
  if (!st.pushTokens?.length) throw new HttpError(400, `${u.username} doesn't have the phone app (or it can't get notifications)`);
  if (st.banned) throw new HttpError(400, `${u.username} is banned`);
  const result = await sendAndLog([u.id], text, { userId: u.id, username: u.username });
  res.json({ ...result, message: `Sent to ${result.sent} of ${result.phones} phone${result.phones === 1 ? '' : 's'}` });
});
router.get('/notices', (req, res) => {
  const ids = q('SELECT id FROM users').all().map((r) => r.id);
  const withApp = ids.map(getState).filter((s) => s.pushTokens?.length && !s.banned);
  res.json({ log: readNotices(), pushReady: PUSH_READY, users: withApp.length, phones: withApp.reduce((n, s) => n + s.pushTokens.length, 0) });
});
router.post('/notices', async (req, res) => {
  const ids = q('SELECT id FROM users').all().map((r) => r.id);
  const result = await sendAndLog(ids, noticeText(req.body), { all: true });
  res.json({ ...result, message: `Sent to ${result.sent} phone${result.sent === 1 ? '' : 's'} of ${result.users} user${result.users === 1 ? '' : 's'}` });
});

/* -------------------------------- users -------------------------------- */
router.get('/users', (req, res) => {
  const search = str(req.query.search).trim().toLowerCase();
  const filter = str(req.query.filter);
  const rows = q(
    `SELECT u.id, u.username, u.email, u.created_at,
       (SELECT COUNT(*) FROM friendships f WHERE f.status = 'accepted' AND (f.requester_id = u.id OR f.addressee_id = u.id)) AS friends,
       (SELECT COUNT(*) FROM chat_members cm WHERE cm.user_id = u.id) AS chats,
       (SELECT COUNT(*) FROM messages m WHERE m.sender_id = u.id AND m.deleted = 0) AS messages
     FROM users u ORDER BY u.created_at DESC`,
  ).all();
  const users = rows
    .map((r) => {
      const st = getState(r.id);
      return {
        id: r.id, username: r.username, email: r.email, createdAt: r.created_at, friends: r.friends, chats: r.chats,
        messages: r.messages, verified: st.emailVerified, banned: !!st.banned, lastSeenAt: st.lastSeenAt,
        hasAvatar: fs.existsSync(avatarPath(r.id)),
        phones: (st.pushTokens || []).length,
      };
    })
    .filter((u) => !search || u.username.toLowerCase().includes(search) || u.email.includes(search))
    .filter((u) => (filter === 'unverified' ? !u.verified : filter === 'banned' ? u.banned : filter === 'verified' ? u.verified
      : filter === 'app' ? u.phones > 0 : filter === 'noapp' ? !u.phones : true));
  res.json({ users });
});

router.get('/users/:id', async (req, res) => {
  const u = user(req.params.id);
  const st = getState(u.id);
  const friendships = q(
    `SELECT f.status, f.requester_id, f.created_at, o.id, o.username FROM friendships f
     JOIN users o ON o.id = CASE WHEN f.requester_id = $me THEN f.addressee_id ELSE f.requester_id END
     WHERE f.requester_id = $me OR f.addressee_id = $me ORDER BY o.username COLLATE NOCASE`,
  ).all({ me: u.id });
  const chats = q(
    `SELECT c.id, c.name, c.is_group, c.dm_key, c.created_by, c.created_at, cm.joined_at,
       (SELECT COUNT(*) FROM chat_members x WHERE x.chat_id = c.id) AS members,
       (SELECT COUNT(*) FROM messages m WHERE m.chat_id = c.id AND m.sender_id = $me AND m.deleted = 0) AS mine,
       (SELECT COUNT(*) FROM messages m WHERE m.chat_id = c.id AND m.deleted = 0) AS total,
       (SELECT MAX(created_at) FROM messages m WHERE m.chat_id = c.id) AS last_at
     FROM chats c JOIN chat_members cm ON cm.chat_id = c.id AND cm.user_id = $me ORDER BY last_at DESC NULLS LAST`,
  ).all({ me: u.id });
  const media = q("SELECT chat_id, content FROM messages WHERE sender_id = ? AND deleted = 0 AND content LIKE '[[vm-media]]%'").all(u.id);
  let mediaBytes = 0;
  for (const m of media) mediaBytes += parseContent(m.content).media?.size || 0;
  res.json({
    user: {
      id: u.id, username: u.username, email: u.email, createdAt: u.created_at,
      about: st.about, verified: st.emailVerified, verifiedAt: st.verifiedAt, pendingEmail: st.pendingEmail,
      banned: st.banned, lastSeenAt: st.lastSeenAt, emailOptOut: st.emailOptOut,
      welcomeSentAt: st.welcomeSentAt, feedbackSentAt: st.feedbackSentAt,
      hasAvatar: fs.existsSync(avatarPath(u.id)),
      sessions: q('SELECT COUNT(DISTINCT family_id) n FROM refresh_tokens WHERE user_id = ? AND expires_at > ?').get(u.id, Date.now()).n,
    },
    devices: devicesWithStatus(u.id),
    pushReady: PUSH_READY,
    friends: friendships.filter((f) => f.status === 'accepted').map((f) => ({ id: f.id, username: f.username, since: f.created_at })),
    incoming: friendships.filter((f) => f.status !== 'accepted' && f.requester_id !== u.id).map((f) => ({ id: f.id, username: f.username })),
    outgoing: friendships.filter((f) => f.status !== 'accepted' && f.requester_id === u.id).map((f) => ({ id: f.id, username: f.username })),
    chats: chats.map((c) => {
      const isSelf = typeof c.dm_key === 'string' && c.dm_key.startsWith('self:');
      let name = c.name;
      if (!c.is_group)
        name = isSelf ? 'Private chat (self)'
          : q('SELECT u.username FROM chat_members cm JOIN users u ON u.id = cm.user_id WHERE cm.chat_id = ? AND cm.user_id != ?').get(c.id, u.id)?.username || '?';
      return {
        id: c.id, name, type: c.is_group ? 'group' : isSelf ? 'self' : 'direct', isAdmin: c.is_group && c.created_by === u.id,
        members: c.members, myMessages: c.mine, totalMessages: c.total, lastAt: c.last_at, joinedAt: c.joined_at,
      };
    }),
    stats: {
      messages: q('SELECT COUNT(*) n FROM messages WHERE sender_id = ? AND deleted = 0').get(u.id).n,
      mediaFiles: media.length, mediaBytes,
    },
    review: reviewOf(u.id),
    emails: readLog().filter((e) => e.userId === u.id).slice(0, 30),
  });
});

router.get('/users/:id/avatar', (req, res) => {
  const u = user(req.params.id);
  const file = avatarPath(u.id);
  if (!fs.existsSync(file)) throw new HttpError(404, 'No photo');
  res.sendFile(file, { headers: { 'Content-Type': 'image/jpeg', 'Cache-Control': 'no-store' } });
});

router.post('/users', async (req, res) => {
  const b = req.body || {};
  const created = await createUser({ username: str(b.username), email: str(b.email), password: str(b.password), verified: !!b.verified });
  if (!b.verified && b.sendVerification) await sendVerification(created).catch(() => {});
  res.json({ user: created });
});

router.post('/users/:id/ban', async (req, res) => {
  const u = user(req.params.id);
  await banUser(u.id, str(req.body?.reason), 'admin');
  res.json({ ok: true });
});
router.post('/users/:id/unban', async (req, res) => {
  await unbanUser(user(req.params.id).id);
  res.json({ ok: true });
});
router.post('/users/:id/delete', async (req, res) => {
  const u = user(req.params.id);
  if (str(req.body?.confirm) !== u.username) throw new HttpError(400, 'Type the username exactly to confirm');
  await deleteAccount(u.id);
  res.json({ ok: true });
});
router.post('/users/:id/password', async (req, res) => {
  await setPassword(user(req.params.id).id, str(req.body?.password));
  res.json({ ok: true, message: 'Password changed. The user was logged out on every device.' });
});
router.post('/users/:id/send-reset', async (req, res) => {
  const r = await sendPasswordReset(user(req.params.id).id);
  res.json({ ok: true, sent: r.sent, message: r.sent ? 'Password reset email sent.' : "Email isn't set up: the link was printed in the server window." });
});
router.post('/users/:id/email', async (req, res) => {
  const u = user(req.params.id);
  const email = str(req.body?.email).trim().toLowerCase();
  const bad = await emailProblem(email);
  if (bad) throw new HttpError(400, bad);
  const verified = !!req.body?.verified;
  await applyEmailChange(u.id, email, { verified });
  if (!verified && req.body?.sendVerification) await sendVerification({ ...u, email }).catch(() => {});
  notify([u.id], { type: 'account:update' });
  res.json({ ok: true });
});
router.post('/users/:id/verify', async (req, res) => {
  const u = user(req.params.id);
  await markVerified(u.id);
  notify([u.id], { type: 'account:update' });
  res.json({ ok: true });
});
router.post('/users/:id/unverify', async (req, res) => {
  const u = user(req.params.id);
  await updateState(u.id, { emailVerified: false, verifiedAt: null });
  notify([u.id], { type: 'account:update' });
  res.json({ ok: true });
});
router.post('/users/:id/send-verification', async (req, res) => {
  const r = await sendVerification(user(req.params.id));
  res.json({ ok: true, sent: r.sent, message: r.sent ? 'Verification email sent.' : "Email isn't set up: the link was printed in the server window." });
});
router.post('/users/:id/logout', async (req, res) => {
  await endSessions(user(req.params.id).id);
  res.json({ ok: true });
});
router.post('/users/:id/clear-about', async (req, res) => {
  const u = user(req.params.id);
  await updateState(u.id, { about: '' });
  res.json({ ok: true });
});
router.delete('/users/:id/avatar', async (req, res) => {
  const u = user(req.params.id);
  await removeQuietly(avatarPath(u.id));
  notifyAvatar(u.id);
  res.json({ ok: true });
});
function notifyAvatar(id) {
  const related = q(
    `SELECT user_id AS id FROM chat_members WHERE chat_id IN (SELECT chat_id FROM chat_members WHERE user_id = $me)
     UNION SELECT CASE WHEN requester_id = $me THEN addressee_id ELSE requester_id END FROM friendships WHERE requester_id = $me OR addressee_id = $me`,
  ).all({ me: id }).map((r) => r.id);
  notify([id, ...related], { type: 'avatar:update', userId: id, v: Date.now() });
}

/* -------------------------------- emails -------------------------------- */
router.get('/templates', (req, res) => res.json({ templates: listTemplates() }));
router.post('/templates', async (req, res) => res.json({ template: await saveTemplate(req.body || {}) }));
router.delete('/templates/:id', async (req, res) => {
  await deleteTemplate(str(req.params.id));
  res.json({ ok: true });
});
router.post('/templates/preview', (req, res) => {
  const b = req.body || {};
  const sample = b.userId ? user(b.userId) : { username: 'Alex', email: 'alex@example.com' };
  const vars = { username: sample.username, email: sample.email, app: 'Vibe Messenger' };
  res.json({ subject: fillTemplate(str(b.subject), vars), text: fillTemplate(str(b.body), vars), html: escapeHtml(fillTemplate(str(b.body), vars)) });
});

router.post('/emails/send', async (req, res) => {
  const b = req.body || {};
  const template = b.templateId ? getTemplate(str(b.templateId)) : { subject: str(b.subject).trim(), body: str(b.body).trim() };
  if (!template?.subject || !template?.body) throw new HttpError(400, 'Pick a template or write a subject and text');
  if (!MAIL_READY) throw new HttpError(400, "Email isn't set up on this server (BREVO_API_KEY in .env)");
  let ids;
  if (b.to === 'all') ids = q('SELECT id FROM users ORDER BY id').all().map((r) => r.id);
  else if (Array.isArray(b.to)) ids = [...new Set(b.to.map(toId))];
  else throw new HttpError(400, 'Pick who gets the email');
  if (!ids.length) throw new HttpError(400, 'Nobody to send to');
  if (ids.length > 250) throw new HttpError(400, 'At most 250 at once (Brevo free plan: 300 emails per day)');
  res.json(await sendTemplateToMany(ids, template, { skipOptedOut: b.ignoreOptOut !== true }));
});
router.get('/emails/settings', (req, res) => res.json({ settings: getSettings() }));
router.put('/emails/settings', async (req, res) => res.json({ settings: await saveSettings(req.body || {}) }));
router.post('/emails/run-feedback', async (req, res) => res.json(await runFeedbackEmails()));
router.get('/emails/log', (req, res) => res.json({ log: readLog().slice(0, 300) }));

/* -------------------------------- files -------------------------------- */
// Photos & videos on disk (data/uploads/<chatId>/), each linked to its message when it has one.
function* walkUploads() {
  let dirs = [];
  try {
    dirs = fs.readdirSync(DIRS.uploads, { withFileTypes: true }).filter((d) => d.isDirectory());
  } catch {
    return;
  }
  for (const d of dirs) {
    const chatId = Number(d.name);
    if (!Number.isInteger(chatId)) continue;
    for (const f of fs.readdirSync(path.join(DIRS.uploads, d.name), { withFileTypes: true })) {
      if (!f.isFile() || f.name.endsWith('.json')) continue;
      const st = fs.statSync(path.join(DIRS.uploads, d.name, f.name));
      yield { chatId, name: f.name, size: st.size, mtime: st.mtimeMs };
    }
  }
}

/* ---------------------- user experience (reviews) ---------------------- */
router.get('/reviews', (req, res) => {
  const reviews = listReviews().map((r) => {
    const u = q('SELECT username FROM users WHERE id = ?').get(r.userId);
    return { ...r, username: u?.username || r.username, exists: !!u };
  });
  res.json({ stats: reviewStats(reviews), reviews, feedback: getSettings().feedback });
});
router.delete('/reviews/:userId', async (req, res) => {
  await deleteReview(Number(req.params.userId));
  res.json({ ok: true });
});

router.get('/files', (req, res) => {
  // Map media id -> message
  const byMediaId = new Map();
  for (const m of q(`SELECT m.id, m.chat_id, m.sender_id, m.created_at, m.content, u.username FROM messages m
                     JOIN users u ON u.id = m.sender_id WHERE m.content LIKE '[[vm-media]]%' AND m.deleted = 0`).all()) {
    const media = parseContent(m.content).media;
    if (media) byMediaId.set(media.id, { messageId: m.id, senderId: m.sender_id, sender: m.username, sentAt: m.created_at, caption: parseContent(m.content).text, originalName: media.name });
  }
  const chatNames = new Map();
  const chatName = (id) => {
    if (!chatNames.has(id)) {
      const c = q('SELECT name, is_group, dm_key FROM chats WHERE id = ?').get(id);
      let label = '(deleted chat)';
      if (c?.is_group) label = `Group: ${c.name}`;
      else if (c) {
        const names = q('SELECT u.username FROM chat_members cm JOIN users u ON u.id = cm.user_id WHERE cm.chat_id = ?').all(id).map((r) => r.username);
        label = c.dm_key?.startsWith('self:') ? `Private chat: ${names[0] || '?'}` : `Chat: ${names.join(' ↔ ')}`;
      }
      chatNames.set(id, label);
    }
    return chatNames.get(id);
  };
  const files = [];
  for (const f of walkUploads()) {
    const id = f.name.replace(/\.[^.]+$/, '');
    const link = byMediaId.get(id);
    const ext = (/\.([a-z0-9]+)$/i.exec(f.name)?.[1] || '').toLowerCase();
    const kind = f.name === '_group.jpg' ? 'group-photo'
      : ['mp4', 'webm', 'mov', 'm4v'].includes(ext) ? 'video'
      : ['weba', 'ogg', 'm4a'].includes(ext) ? 'voice'
      : Object.hasOwn(DOC_TYPES, ext) ? 'document' : 'image';
    files.push({ ...f, kind, chat: chatName(f.chatId), url: `/api/files/uploads/${f.chatId}/${encodeURIComponent(f.name)}`, ...(link || {}), orphan: kind !== 'group-photo' && !link });
  }
  const avatars = [];
  for (const name of fs.existsSync(DIRS.avatars) ? fs.readdirSync(DIRS.avatars) : []) {
    const m = /^(\d+)\.jpg$/.exec(name);
    if (!m) continue;
    const st = fs.statSync(path.join(DIRS.avatars, name));
    const owner = q('SELECT username FROM users WHERE id = ?').get(Number(m[1]));
    avatars.push({ userId: Number(m[1]), username: owner?.username || '(deleted user)', size: st.size, mtime: st.mtimeMs, url: `/api/users/${m[1]}/avatar` });
  }
  files.sort((a, b) => b.mtime - a.mtime);
  // Links people shared in messages (newest first).
  const links = [];
  for (const m of q(`SELECT m.id, m.chat_id, m.sender_id, m.created_at, m.content, u.username FROM messages m
                     JOIN users u ON u.id = m.sender_id WHERE m.deleted = 0 AND m.content LIKE '%http%' ORDER BY m.id DESC LIMIT 3000`).all()) {
    for (const url of findLinks(parseContent(m.content).text)) {
      if (links.length >= 500) break;
      links.push({ url, messageId: m.id, chat: chatName(m.chat_id), senderId: m.sender_id, sender: m.username, sentAt: m.created_at });
    }
  }
  res.json({ files, avatars, links, totals: { files: files.length, bytes: files.reduce((n, f) => n + f.size, 0) + avatars.reduce((n, a) => n + a.size, 0) } });
});

function uploadPath(chatId, name) {
  chatId = toId(chatId);
  if (!/^(_group\.jpg|[0-9a-f-]{36}\.[a-z0-9]{2,5})$/.test(name)) throw new HttpError(404, 'File not found');
  if (name !== '_group.jpg' && !UUID_RE.test(name.slice(0, 36))) throw new HttpError(404, 'File not found');
  return { chatId, file: path.join(DIRS.uploads, String(chatId), name) };
}

router.get('/files/uploads/:chatId/:name', (req, res) => {
  const { file } = uploadPath(req.params.chatId, req.params.name);
  res.sendFile(file, { dotfiles: 'allow', headers: { 'Cache-Control': 'no-store' } }, (err) => {
    if (err && !res.headersSent) res.status(404).json({ error: 'File not found' });
  });
});

// Deleting a photo/video also deletes its message for everyone (otherwise the chat shows a broken picture).
router.delete('/files/uploads/:chatId/:name', async (req, res) => {
  const { chatId, file } = uploadPath(req.params.chatId, req.params.name);
  const name = req.params.name;
  if (name === '_group.jpg') {
    await removeQuietly(file);
    const chat = loadChat(chatId);
    if (chat) notify(memberIds(chatId), { type: 'chat:upsert', chat });
    return res.json({ ok: true });
  }
  const mediaId = name.slice(0, 36);
  const msg = q(`SELECT id FROM messages WHERE chat_id = ? AND deleted = 0 AND content LIKE ?`).get(chatId, `[[vm-media]]%"id":"${mediaId}"%`);
  if (msg) await deleteMessage(msg.id);
  await removeQuietly(file);
  res.json({ ok: true, deletedMessage: !!msg });
});

router.delete('/files/orphans', async (req, res) => {
  const linked = new Set();
  for (const m of q("SELECT content FROM messages WHERE content LIKE '[[vm-media]]%' AND deleted = 0").all()) {
    const media = parseContent(m.content).media;
    if (media) linked.add(media.id);
  }
  let removed = 0;
  for (const f of [...walkUploads()]) {
    if (f.name === '_group.jpg' || linked.has(f.name.slice(0, 36))) continue;
    await fsp.rm(path.join(DIRS.uploads, String(f.chatId), f.name), { force: true });
    removed++;
  }
  res.json({ ok: true, removed });
});

export default router;
