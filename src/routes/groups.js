// Group info: name, description, photo, and removing members. Login required.
// Any member can change the name, description and photo. Only the group's admin (its creator,
// or the longest-standing member after the creator leaves) can remove people.
import express from 'express';
import { q } from '../db.js';
import { HttpError, str, toId, enforceLimit, recordEvent, sniffType, jpegSize } from '../security.js';
import { AVATAR_SIZE, MAX_AVATAR_BYTES, MAX_GROUP_NAME, MAX_ABOUT } from '../config.js';
import { memberIds, requireMember, loadChat } from '../chat-data.js';
import { groupPhotoPath, writeFileAtomic, removeQuietly, writeGroupAbout, withLock } from '../files.js';
import { notify } from '../realtime.js';
import fs from 'node:fs';

const router = express.Router();
const body = (req) => (req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {});

function requireGroup(req) {
  const chatId = toId(req.params.id);
  const chat = requireMember(chatId, req.user.id);
  if (!chat.is_group) throw new HttpError(400, 'Only groups have group info');
  return chatId;
}
const changed = (chatId) => {
  const chat = loadChat(chatId);
  notify(memberIds(chatId), { type: 'chat:upsert', chat });
  return chat;
};
const limit = (req) => {
  enforceLimit(`group-edit:${req.user.id}`, [60, 60 * 60 * 1000], 'Too many group changes. Try again later.');
  recordEvent(`group-edit:${req.user.id}`);
};

// Rename and/or change the description.
router.patch('/chats/:id', express.json({ limit: '16kb' }), async (req, res) => {
  const chatId = requireGroup(req);
  const b = body(req);
  limit(req);
  if (b.name !== undefined) {
    const name = str(b.name).replace(/\s+/g, ' ').trim();
    if (!name) throw new HttpError(400, 'Give your group a name');
    if ([...name].length > MAX_GROUP_NAME) throw new HttpError(400, `Group names can be at most ${MAX_GROUP_NAME} characters`);
    q('UPDATE chats SET name = ? WHERE id = ?').run(name, chatId);
  }
  if (b.about !== undefined) {
    const about = str(b.about).replace(/\r\n?/g, '\n').replace(/[^\S\n]+$/gm, '').replace(/\n{3,}/g, '\n\n').trim();
    if ([...about].length > MAX_ABOUT) throw new HttpError(400, `The description can be at most ${MAX_ABOUT} characters`);
    if (about.split('\n').length > 10) throw new HttpError(400, 'The description can have at most 10 lines');
    await withLock(`group:${chatId}`, () => writeGroupAbout(chatId, about));
  }
  res.json({ chat: changed(chatId) });
});

// Group photo: a 125x125 JPEG made in the browser (same as profile photos).
router.put('/chats/:id/photo', express.raw({ type: 'image/jpeg', limit: MAX_AVATAR_BYTES }), async (req, res) => {
  const chatId = requireGroup(req);
  limit(req);
  const bytes = req.body;
  if (!Buffer.isBuffer(bytes) || sniffType(bytes) !== 'image/jpeg') throw new HttpError(415, 'Group photo must be a JPEG image');
  const size = jpegSize(bytes);
  if (!size || size.w !== AVATAR_SIZE || size.h !== AVATAR_SIZE)
    throw new HttpError(400, `Group photo must be exactly ${AVATAR_SIZE}x${AVATAR_SIZE} pixels`);
  fs.mkdirSync(groupPhotoPath(chatId).replace(/\/_group\.jpg$/, ''), { recursive: true, mode: 0o700 });
  await writeFileAtomic(groupPhotoPath(chatId), bytes);
  res.json({ chat: changed(chatId) });
});

router.delete('/chats/:id/photo', async (req, res) => {
  const chatId = requireGroup(req);
  await removeQuietly(groupPhotoPath(chatId));
  res.json({ chat: changed(chatId) });
});

router.get('/chats/:id/photo', (req, res) => {
  const chatId = requireGroup(req);
  res.set('Cache-Control', 'private, no-cache');
  res.sendFile(groupPhotoPath(chatId), { cacheControl: false, dotfiles: 'allow', headers: { 'Content-Type': 'image/jpeg' } }, (err) => {
    if (err && !res.headersSent) res.status(404).json({ error: 'This group has no photo' });
  });
});

// The admin removes someone from the group.
router.post('/chats/:id/remove', express.json({ limit: '4kb' }), (req, res) => {
  const chatId = requireGroup(req);
  const me = req.user.id;
  const userId = toId(body(req).userId);
  const { created_by: admin } = q('SELECT created_by FROM chats WHERE id = ?').get(chatId);
  if (admin !== me) throw new HttpError(403, 'Only the group admin can remove people');
  if (userId === me) throw new HttpError(400, 'Use "Leave group" to leave');
  const before = memberIds(chatId);
  if (!before.includes(userId)) throw new HttpError(404, "That person isn't in this group");
  q('DELETE FROM chat_members WHERE chat_id = ? AND user_id = ?').run(chatId, userId);
  notify([userId], { type: 'chat:remove', chatId });
  res.json({ chat: changed(chatId) });
});

export default router;
