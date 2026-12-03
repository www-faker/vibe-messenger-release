// Messages, photos and videos. Login required.
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import express from 'express';
import multer from 'multer';
import { q } from '../db.js';
import { HttpError, now, toId, enforceLimit, recordEvent, sniffType } from '../security.js';
import { DIRS, LIMITS, PAGE_SIZE, MAX_IMAGE_BYTES, MAX_VIDEO_BYTES, UUID_RE } from '../config.js';
import {
  MSG_COLS, shapeMessage, parseContent, packContent, cleanText, memberIds, requireMember, loadMessage, areFriends,
} from '../chat-data.js';
import { EXT, chatDir, mediaPath, removeQuietly } from '../files.js';
import { notify } from '../realtime.js';
import { pushNewMessage } from '../push.js';

const router = express.Router();
const json = express.json({ limit: '16kb' });
const body = (req) => (req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {});

router.get('/chats/:id/messages', (req, res) => {
  const chatId = toId(req.params.id);
  requireMember(chatId, req.user.id);
  const before = Number(req.query.before) || Number.MAX_SAFE_INTEGER;
  const rows = q(
    `SELECT ${MSG_COLS} FROM messages m JOIN users u ON u.id = m.sender_id
     WHERE m.chat_id = ? AND m.id < ? ORDER BY m.id DESC LIMIT ?`,
  ).all(chatId, before, PAGE_SIZE + 1);
  res.json({ messages: rows.slice(0, PAGE_SIZE).reverse().map(shapeMessage), hasMore: rows.length > PAGE_SIZE });
});

// Checks shared by text and media messages. Returns the chat's member ids.
function prepareSend(me, chatId) {
  const chatRow = requireMember(chatId, me.id);
  const [max, windowMs] = LIMITS.messages;
  const { n } = q('SELECT COUNT(*) AS n FROM messages WHERE sender_id = ? AND created_at > ?').get(me.id, now() - windowMs);
  if (n >= max) throw new HttpError(429, "You're sending messages too fast. Slow down a little.");
  const members = memberIds(chatId);
  if (!chatRow.is_group) {
    const otherId = members.find((id) => id !== me.id);
    if (otherId && !areFriends(me.id, otherId)) throw new HttpError(403, 'You are no longer friends with this person');
  }
  return members;
}

function insertMessage(me, chatId, content, members) {
  const row = q(
    `INSERT INTO messages (chat_id, sender_id, content, created_at) VALUES (?, ?, ?, ?)
     RETURNING id, chat_id, sender_id, content, created_at, edited_at, deleted`,
  ).get(chatId, me.id, content, now());
  const message = shapeMessage({ ...row, sender: me.username });
  notify(members, { type: 'message:new', message });
  pushNewMessage(message, members); // Android app notifications
  return message;
}

router.post('/chats/:id/messages', json, (req, res) => {
  const chatId = toId(req.params.id);
  const content = cleanText(body(req).content);
  const members = prepareSend(req.user, chatId);
  res.json({ message: insertMessage(req.user, chatId, content, members) });
});

/* ------------------------- photos & videos ------------------------ */
// Saved to data/uploads/<chatId>/<random id>.<ext> on this computer.

const upload = multer({
  storage: multer.diskStorage({
    destination: DIRS.tmp,
    filename: (req, file, cb) => cb(null, crypto.randomUUID()),
  }),
  limits: { fileSize: MAX_VIDEO_BYTES, files: 1, fields: 2, fieldSize: 16 * 1024, parts: 4 },
});

async function readHead(file, n = 32) {
  const fh = await fs.open(file, 'r');
  try {
    const buf = Buffer.alloc(n);
    const { bytesRead } = await fh.read(buf, 0, n, 0);
    return buf.subarray(0, bytesRead);
  } finally {
    await fh.close();
  }
}

router.post(
  '/chats/:id/media',
  (req, res, next) => {
    // Check permissions before accepting a (possibly big) upload.
    req.chatId = toId(req.params.id);
    req.members = prepareSend(req.user, req.chatId);
    enforceLimit(`upload:${req.user.id}`, LIMITS.uploads, 'Upload limit reached (120 per hour). Try again later.');
    next();
  },
  upload.single('file'),
  async (req, res) => {
    const file = req.file;
    if (!file) throw new HttpError(400, 'No file attached');
    try {
      const caption = cleanText(req.body?.caption, { allowEmpty: true });
      const type = sniffType(await readHead(file.path));
      if (!type) throw new HttpError(415, 'Only photos (JPG, PNG, GIF, WebP) and videos (MP4, MOV, WebM) are supported');
      const kind = type.startsWith('image/') ? 'image' : 'video';
      if (kind === 'image' && file.size > MAX_IMAGE_BYTES) throw new HttpError(413, 'Photos can be at most 10 MB');

      const media = {
        id: crypto.randomUUID(),
        kind,
        type,
        name: (String(file.originalname || '').replace(/[^\w.\- ]+/g, '_').slice(0, 80).trim()) || kind,
        size: file.size,
      };
      await fs.mkdir(chatDir(req.chatId), { recursive: true, mode: 0o700 });
      await fs.rename(file.path, mediaPath(req.chatId, media));
      recordEvent(`upload:${req.user.id}`);
      res.json({ message: insertMessage(req.user, req.chatId, packContent(caption, media), req.members) });
    } finally {
      await removeQuietly(file.path); // no-op if it was moved into place
    }
  },
);

// Serves a photo/video to members of its chat. Express handles byte ranges, so videos can seek.
router.get('/media/:chatId/:file', (req, res) => {
  const chatId = toId(req.params.chatId);
  requireMember(chatId, req.user.id);
  const m = /^([0-9a-f-]{36})\.([a-z0-9]+)$/.exec(req.params.file);
  if (!m || !UUID_RE.test(m[1]) || !Object.values(EXT).includes(m[2])) throw new HttpError(404, 'File not found');
  res.set({ 'Cache-Control': 'private, max-age=31536000, immutable', 'Content-Disposition': 'inline' });
  res.sendFile(path.join(chatDir(chatId), req.params.file), { cacheControl: false, dotfiles: 'deny' }, (err) => {
    if (err && !res.headersSent) res.status(404).json({ error: 'File not found' });
  });
});

/* -------------------------- edit / delete ------------------------- */

function ownMessage(me, id) {
  const row = q('SELECT chat_id, sender_id, content, deleted FROM messages WHERE id = ?').get(id);
  if (!row) throw new HttpError(404, 'Message not found');
  requireMember(row.chat_id, me.id);
  if (row.sender_id !== me.id) throw new HttpError(403, 'You can only change your own messages');
  if (row.deleted) throw new HttpError(400, 'This message was deleted');
  return row;
}

router.patch('/messages/:id', json, (req, res) => {
  const id = toId(req.params.id);
  const row = ownMessage(req.user, id);
  const { media } = parseContent(row.content);
  const text = cleanText(body(req).content, { allowEmpty: !!media }); // a photo can have no caption
  q('UPDATE messages SET content = ?, edited_at = ? WHERE id = ?').run(packContent(text, media), now(), id);
  const message = loadMessage(id);
  notify(memberIds(row.chat_id), { type: 'message:edit', message });
  res.json({ message });
});

router.delete('/messages/:id', async (req, res) => {
  const id = toId(req.params.id);
  const row = ownMessage(req.user, id);
  q("UPDATE messages SET deleted = 1, content = '' WHERE id = ?").run(id);
  const { media } = parseContent(row.content);
  if (media) await removeQuietly(mediaPath(row.chat_id, media));
  const message = loadMessage(id);
  notify(memberIds(row.chat_id), { type: 'message:delete', message });
  res.json({ message });
});

export default router;
