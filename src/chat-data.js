// Shared helpers for chats, messages and friendships.
import { q } from './db.js';
import { HttpError } from './security.js';
import { MAX_MESSAGE_LENGTH, MEDIA_MARK, UUID_RE } from './config.js';
import { EXT, mediaFileName, groupPhotoVersion, readGroupAboutSync } from './files.js';

export const MSG_COLS =
  'm.id, m.chat_id, m.sender_id, u.username AS sender, m.content, m.created_at, m.edited_at, m.deleted';

/* ------------------------- message content ------------------------ */
// A photo/video message is stored as:  [[vm-media]]{"text":"caption","media":{...}}
// so the database schema didn't need to change. Users can never type that prefix themselves.

export function parseContent(raw) {
  if (typeof raw === 'string' && raw.startsWith(MEDIA_MARK)) {
    try {
      const o = JSON.parse(raw.slice(MEDIA_MARK.length));
      const media = o.media && UUID_RE.test(o.media.id) && EXT[o.media.type] ? o.media : null;
      return { text: typeof o.text === 'string' ? o.text : '', media };
    } catch {
      /* fall through */
    }
  }
  return { text: raw, media: null };
}

export const packContent = (text, media) => (media ? MEDIA_MARK + JSON.stringify({ text, media }) : text);

export function cleanText(content, { allowEmpty = false } = {}) {
  if (content == null && allowEmpty) return '';
  if (typeof content !== 'string') throw new HttpError(400, 'Message must be text');
  const text = content.trim();
  if (!text && !allowEmpty) throw new HttpError(400, 'Message cannot be empty');
  if (text.length > MAX_MESSAGE_LENGTH) throw new HttpError(400, `Message is too long (max ${MAX_MESSAGE_LENGTH} characters)`);
  if (text.startsWith(MEDIA_MARK)) throw new HttpError(400, 'Invalid message');
  return text;
}

export function shapeMessage(r) {
  const { text, media } = r.deleted ? { text: '', media: null } : parseContent(r.content);
  return {
    id: r.id,
    chatId: r.chat_id,
    senderId: r.sender_id,
    sender: r.sender,
    content: text,
    media: media ? { ...media, url: `/api/media/${r.chat_id}/${mediaFileName(media)}` } : null,
    createdAt: r.created_at,
    editedAt: r.edited_at,
    deleted: !!r.deleted,
  };
}

export function shapeChat(c, members, last) {
  return {
    id: c.id,
    name: c.name,
    isGroup: !!c.is_group,
    isSelf: typeof c.dm_key === 'string' && c.dm_key.startsWith('self:'),
    createdBy: c.created_by,
    createdAt: c.created_at,
    // Groups: photo version (0 = no photo) and description, stored as files in the group's folder.
    ...(c.is_group ? { photoV: groupPhotoVersion(c.id), about: readGroupAboutSync(c.id) } : {}),
    members,
    lastMessage: last ? shapeMessage(last) : null,
  };
}

/* ------------------------------ chats ----------------------------- */

export const memberIds = (chatId) =>
  q('SELECT user_id FROM chat_members WHERE chat_id = ?').all(chatId).map((r) => r.user_id);

export function requireMember(chatId, userId) {
  const row = q(
    `SELECT c.id, c.is_group, c.dm_key FROM chats c JOIN chat_members cm ON cm.chat_id = c.id
     WHERE c.id = ? AND cm.user_id = ?`,
  ).get(chatId, userId);
  if (!row) throw new HttpError(404, 'Chat not found');
  return row;
}

export function loadChat(chatId) {
  const chat = q('SELECT id, name, is_group, dm_key, created_by, created_at FROM chats WHERE id = ?').get(chatId);
  if (!chat) return null;
  const members = q(
    `SELECT u.id, u.username FROM chat_members cm JOIN users u ON u.id = cm.user_id
     WHERE cm.chat_id = ? ORDER BY u.username COLLATE NOCASE`,
  ).all(chatId);
  const last = q(
    `SELECT ${MSG_COLS} FROM messages m JOIN users u ON u.id = m.sender_id
     WHERE m.chat_id = ? ORDER BY m.id DESC LIMIT 1`,
  ).get(chatId);
  return shapeChat(chat, members.map((m) => ({ id: m.id, username: m.username })), last);
}

export function loadMessage(id) {
  const row = q(`SELECT ${MSG_COLS} FROM messages m JOIN users u ON u.id = m.sender_id WHERE m.id = ?`).get(id);
  return row ? shapeMessage(row) : null;
}

/* ---------------------------- friendships ------------------------- */

export function friendIdSet(userId, includePending = false) {
  const rows = q(
    `SELECT CASE WHEN requester_id = $me THEN addressee_id ELSE requester_id END AS fid
     FROM friendships WHERE (status = 'accepted' OR $pending) AND (requester_id = $me OR addressee_id = $me)`,
  ).all({ me: userId, pending: includePending ? 1 : 0 });
  return new Set(rows.map((r) => r.fid));
}

export function areFriends(a, b) {
  return !!q(
    `SELECT 1 FROM friendships WHERE status = 'accepted'
     AND ((requester_id = $a AND addressee_id = $b) OR (requester_id = $b AND addressee_id = $a))`,
  ).get({ a, b });
}

// Everyone who can see this user: friends + anyone sharing a chat.
export function relatedUserIds(userId) {
  return q(
    `SELECT user_id AS id FROM chat_members WHERE chat_id IN (SELECT chat_id FROM chat_members WHERE user_id = $me)
     UNION
     SELECT CASE WHEN requester_id = $me THEN addressee_id ELSE requester_id END FROM friendships
     WHERE requester_id = $me OR addressee_id = $me`,
  ).all({ me: userId }).map((r) => r.id);
}
