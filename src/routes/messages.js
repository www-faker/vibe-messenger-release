// Messages, photos and videos. Login required.
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import express from 'express';
import multer from 'multer';
import { q } from '../db.js';
import { HttpError, now, toId, enforceLimit, recordEvent, sniffType, signToken } from '../security.js';
import { DIRS, LIMITS, PAGE_SIZE, MAX_IMAGE_BYTES, MAX_VIDEO_BYTES, MAX_DOC_BYTES, MAX_VOICE_BYTES, MAX_VOICE_SECONDS, UUID_RE } from '../config.js';
import {
  MSG_COLS, shapeMessage, parseContent, packContent, cleanText, memberIds, requireMember, loadMessage, areFriends,
} from '../chat-data.js';
import { EXT, DOC_TYPES, chatDir, mediaPath, removeQuietly } from '../files.js';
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
  if (!chatRow.is_group) requireStillFriends(me.id, chatId);
  return memberIds(chatId);
}

// Direct chats: writing (new or edited) needs you to still be friends.
function requireStillFriends(me, chatId) {
  if (requireMember(chatId, me).is_group) return;
  const otherId = memberIds(chatId).find((id) => id !== me);
  if (otherId && !areFriends(me, otherId)) throw new HttpError(403, 'You are no longer friends with this person');
}

function insertMessage(me, chatId, content, members) {
  const row = q(
    `INSERT INTO messages (chat_id, sender_id, content, created_at) VALUES (?, ?, ?, ?)
     RETURNING id, chat_id, sender_id, content, created_at, edited_at, deleted`,
  ).get(chatId, me.id, content, now());
  // The name from the database, not the login token: it may have just been changed.
  const sender = q('SELECT username FROM users WHERE id = ?').get(me.id)?.username || me.username;
  const message = shapeMessage({ ...row, sender });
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
  limits: { fileSize: Math.max(MAX_VIDEO_BYTES, MAX_DOC_BYTES), files: 1, fields: 5, fieldSize: 16 * 1024, parts: 7 },
});

// Voice messages: what the phone/browser recorded (WebM/Opus on Android & Chrome, MP4/AAC on iPhone, Ogg on Firefox).
function voiceType(b) {
  const at = (i, ...xs) => b.length >= i + xs.length && xs.every((x, j) => b[i + j] === x);
  if (at(0, 0x1a, 0x45, 0xdf, 0xa3)) return 'audio/webm';
  if (at(0, 0x4f, 0x67, 0x67, 0x53)) return 'audio/ogg';
  if (at(4, 0x66, 0x74, 0x79, 0x70)) return 'audio/mp4';
  return null;
}

// Documents: the name's extension says what it should be, and the first bytes must agree
// (so nobody can upload, say, a program renamed to .pdf).
function documentType(b, name) {
  const ext = (/\.([a-z0-9]{1,5})$/i.exec(name || '')?.[1] || '').toLowerCase();
  const type = DOC_TYPES[ext];
  if (!type) return null;
  const at = (i, ...xs) => b.length >= i + xs.length && xs.every((x, j) => b[i + j] === x);
  const zip = at(0, 0x50, 0x4b, 0x03, 0x04) || at(0, 0x50, 0x4b, 0x05, 0x06);
  const ole = at(0, 0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1);
  switch (ext) {
    case 'pdf': return at(0, 0x25, 0x50, 0x44, 0x46) ? type : null;
    case 'doc': case 'xls': case 'ppt': return ole ? type : null;
    case 'docx': case 'xlsx': case 'pptx': case 'odt': case 'ods': case 'odp': case 'zip': return zip ? type : null;
    case 'rtf': return at(0, 0x7b, 0x5c, 0x72, 0x74, 0x66) ? type : null;
    default: { // txt, csv, md: must be readable text
      if (b.includes(0)) return null;
      try {
        // stream: a letter cut in half at the end of the first 4 KB is not an error
        new TextDecoder('utf-8', { fatal: true }).decode(b, { stream: true });
        return type;
      } catch {
        return null;
      }
    }
  }
}
const SUPPORTED = 'Photos, videos, voice messages and documents (PDF, Word, Excel, PowerPoint, OpenDocument, TXT, CSV, MD, RTF, ZIP) are supported';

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
      const head = await readHead(file.path, 4096);
      let type;
      let kind;
      const extra = {};
      if (req.body?.kind === 'voice') {
        type = voiceType(head);
        if (!type) throw new HttpError(415, "That recording couldn't be read. Try again.");
        if (file.size > MAX_VOICE_BYTES) throw new HttpError(413, 'Voice messages can be at most 10 MB');
        kind = 'voice';
        extra.duration = Math.min(MAX_VOICE_SECONDS, Math.max(0, Math.round(Number(req.body?.duration) || 0)));
      } else if ((type = sniffType(head))) {
        kind = type.startsWith('image/') ? 'image' : 'video';
        if (kind === 'image' && file.size > MAX_IMAGE_BYTES) throw new HttpError(413, 'Photos can be at most 10 MB');
        if (kind === 'video' && file.size > MAX_VIDEO_BYTES) throw new HttpError(413, 'Videos can be at most 25 MB');
        // Several photos/videos sent together are shown as one album.
        if (typeof req.body?.album === 'string' && UUID_RE.test(req.body.album)) extra.album = req.body.album;
      } else if ((type = documentType(head, file.originalname))) {
        kind = 'document';
        if (file.size > MAX_DOC_BYTES) throw new HttpError(413, 'Documents can be at most 25 MB');
      } else {
        throw new HttpError(415, SUPPORTED);
      }

      const media = {
        id: crypto.randomUUID(),
        kind,
        type,
        name: (String(file.originalname || '').replace(/[^\w.\- ]+/g, '_').slice(0, 80).trim()) || kind,
        size: file.size,
        ...extra,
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
// Sends one chat file. Photos/videos/voice open in the page; documents always download (never run in the browser).
export function sendChatFile(res, chatId, file) {
  const m = /^([0-9a-f-]{36})\.([a-z0-9]+)$/.exec(file);
  if (!m || !UUID_RE.test(m[1]) || !Object.values(EXT).includes(m[2])) throw new HttpError(404, 'File not found');
  const headers = { 'Cache-Control': 'private, max-age=31536000, immutable', 'Content-Disposition': 'inline' };
  if (Object.hasOwn(DOC_TYPES, m[2])) {
    // The original name comes from the message (the file on disk only has a random id).
    const row = q('SELECT content FROM messages WHERE chat_id = ? AND deleted = 0 AND content LIKE ?').get(chatId, `%"id":"${m[1]}"%`);
    const name = (row && parseContent(row.content).media?.name) || `document.${m[2]}`;
    headers['Content-Disposition'] = `attachment; filename="${name.replace(/["\\]/g, '_')}"; filename*=UTF-8''${encodeURIComponent(name)}`;
    headers['Content-Type'] = 'application/octet-stream';
    headers['Content-Security-Policy'] = 'sandbox'; // even if a browser tried to show it, no scripts could run
  }
  res.set(headers);
  res.sendFile(path.join(chatDir(chatId), file), { cacheControl: false, dotfiles: 'deny', headers: headers['Content-Type'] ? { 'Content-Type': headers['Content-Type'] } : {} }, (err) => {
    if (err && !res.headersSent) res.status(404).json({ error: 'File not found' });
  });
}

router.get('/media/:chatId/:file', (req, res) => {
  const chatId = toId(req.params.chatId);
  requireMember(chatId, req.user.id);
  sendChatFile(res, chatId, req.params.file);
});

// The Android app downloads documents with the phone's browser, which isn't logged in:
// it gets a link that works for 10 minutes, only for this file and only while you're in the chat.
export const DOWNLOAD_AUDIENCE = 'vibe-messenger-download';
router.get('/media-link/:chatId/:file', (req, res) => {
  const chatId = toId(req.params.chatId);
  requireMember(chatId, req.user.id);
  const token = signToken({ sub: String(req.user.id), f: `${chatId}/${req.params.file}` }, 10 * 60, DOWNLOAD_AUDIENCE);
  res.json({ url: `/download/file/${chatId}/${encodeURIComponent(req.params.file)}?t=${encodeURIComponent(token)}` });
});

/* ------------------- shared in this chat (media page) ------------------- */
// "see https://x.org/a)." → the ")." belongs to the sentence; "/Mercury_(planet)" keeps its bracket.
function trimUrl(url) {
  const open = { ')': '(', ']': '[', '}': '{' };
  for (;;) {
    const last = url.at(-1);
    if ('.,;:!?'.includes(last) || (open[last] && url.split(open[last]).length < url.split(last).length)) url = url.slice(0, -1);
    else return url;
  }
}
// Links found in a message's text (http/https only; trailing punctuation is not part of the link).
export function findLinks(text) {
  return [...String(text || '').matchAll(/https?:\/\/[^\s<>"'`]+/gi)].map((m) => trimUrl(m[0])).filter((u) => {
    try {
      return ['http:', 'https:'].includes(new URL(u).protocol);
    } catch {
      return false;
    }
  });
}

router.get('/chats/:id/shared', (req, res) => {
  const chatId = toId(req.params.id);
  requireMember(chatId, req.user.id);
  const out = { media: [], documents: [], voice: [], links: [] };
  const rows = q(
    `SELECT ${MSG_COLS} FROM messages m JOIN users u ON u.id = m.sender_id
     WHERE m.chat_id = ? AND m.deleted = 0 AND (m.content LIKE '[[vm-media]]%' OR m.content LIKE '%http%')
     ORDER BY m.id DESC LIMIT 2000`,
  ).all(chatId);
  for (const r of rows) {
    const msg = shapeMessage(r);
    const base = { messageId: msg.id, senderId: msg.senderId, sender: msg.sender, createdAt: msg.createdAt };
    const k = msg.media?.kind;
    if (k === 'image' || k === 'video') out.media.push({ ...base, media: msg.media, caption: msg.content });
    else if (k === 'document') out.documents.push({ ...base, media: msg.media });
    else if (k === 'voice') out.voice.push({ ...base, media: msg.media });
    for (const url of findLinks(msg.content)) if (out.links.length < 500) out.links.push({ ...base, url, text: msg.content });
  }
  res.json(out);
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
  requireStillFriends(req.user.id, row.chat_id); // editing would be a way to keep writing to someone who removed you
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
