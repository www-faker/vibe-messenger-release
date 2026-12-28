// Account actions shared by the app (users acting on themselves) and the admin center.
import { q, tx } from './db.js';
import { HttpError, now, sha256Hex, signToken, hashPassword, validatePassword, usernameProblem } from './security.js';
import {
  MEDIA_MARK, PUBLIC_URL, PORT, VERIFY_TTL_SEC, VERIFY_AUDIENCE, EMAIL_CHANGE_AUDIENCE, MAIL_READY, RESET_TTL_SEC, RESET_AUDIENCE,
} from './config.js';
import { memberIds, friendIdSet, loadChat, parseContent, loadMessage } from './chat-data.js';
import { avatarPath, chatDir, mediaPath, removeQuietly, deleteNotesFile, backgroundPath } from './files.js';
import { deleteReview } from './reviews.js';
import { notify, disconnectUser } from './realtime.js';
import { getState, updateState, deleteState } from './user-state.js';
import { emailProblem } from './email-check.js';
import { sendVerifyEmail, sendEmailChangeVerify, sendResetEmail } from './mailer.js';
import { APP_VERSION } from './version.js';
import { onEmailVerified } from './auto-emails.js';

/** Base address for links in emails: the public link if set, else this PC. */
export const linkBase = (fallback) => PUBLIC_URL || fallback || `http://localhost:${PORT}`;

/* ------------------------------ delete ------------------------------ */
export async function deleteAccount(id) {
  // Work out what happens to each chat before deleting anything.
  const myChats = q('SELECT c.id, c.is_group FROM chats c JOIN chat_members cm ON cm.chat_id = c.id WHERE cm.user_id = ?').all(id);
  const dropChats = []; // direct chats, private chat, and groups where this user is the last member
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
  // Their photos/videos in group chats that live on (files in dropped chats go with their folder).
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
    // Groups they created live on: hand them to the longest-standing remaining member.
    q(`UPDATE chats SET created_by = (SELECT user_id FROM chat_members WHERE chat_id = chats.id ORDER BY joined_at LIMIT 1)
       WHERE created_by = ?`).run(id);
    q('DELETE FROM friendships WHERE requester_id = $id OR addressee_id = $id').run({ id });
    q('DELETE FROM refresh_tokens WHERE user_id = ?').run(id);
    q('DELETE FROM users WHERE id = ?').run(id);
  });

  await Promise.all([
    ...dropChats.map((chatId) => removeQuietly(chatDir(chatId), true)),
    ...myMedia.map((r) => {
      const { media } = parseContent(r.content);
      return media ? removeQuietly(mediaPath(r.chat_id, media)) : null;
    }),
    removeQuietly(avatarPath(id)),
    removeQuietly(backgroundPath(id)),
    deleteNotesFile(id), // left over from the removed Notes feature
    deleteReview(id),
    deleteState(id),
  ]);

  for (const [chatId, others] of removedFrom) notify(others, { type: 'chat:remove', chatId });
  for (const [chatId, others] of groupsLeft) notify(others, { type: 'chat:upsert', chat: loadChat(chatId) });
  notify(friends, { type: 'friends:update' });
  disconnectUser(id);
}

/** Deletes a message (and its photo/video file) for everyone. */
export async function deleteMessage(messageId) {
  const row = q('SELECT id, chat_id, content, deleted FROM messages WHERE id = ?').get(messageId);
  if (!row) throw new HttpError(404, 'Message not found');
  q("UPDATE messages SET deleted = 1, content = '' WHERE id = ?").run(messageId);
  const { media } = parseContent(row.content);
  if (media) await removeQuietly(mediaPath(row.chat_id, media));
  const message = loadMessage(messageId);
  notify(memberIds(row.chat_id), { type: 'message:delete', message });
  return message;
}

/* ---------------------------- sessions ---------------------------- */
/** Logs the user out everywhere: deletes refresh tokens and closes live connections. */
export async function endSessions(id, code, reason) {
  q('DELETE FROM refresh_tokens WHERE user_id = ?').run(id);
  // Logged-out phones stop getting notifications, and tokens already handed out stop working.
  await updateState(id, (st) => ({ pushTokens: [], tokenGen: (st.tokenGen || 0) + 1 }));
  disconnectUser(id, code, reason);
}

export async function setPassword(id, password) {
  const user = q('SELECT id, username, email FROM users WHERE id = ?').get(id);
  if (!user) throw new HttpError(404, 'User not found');
  validatePassword(password, user.username, user.email);
  const { hash, salt } = await hashPassword(password);
  q('UPDATE users SET password_hash = ?, salt = ? WHERE id = ?').run(hash, salt, id);
  await endSessions(id);
}

export async function banUser(id, reason, by = 'admin') {
  if (!q('SELECT 1 FROM users WHERE id = ?').get(id)) throw new HttpError(404, 'User not found');
  await updateState(id, { banned: { reason: String(reason || '').trim().slice(0, 300), at: now(), by } });
  await endSessions(id, 4003, 'banned');
}
export const unbanUser = (id) => updateState(id, { banned: null });

/* --------------------- create (sign-up or admin) --------------------- */
export async function createUser({ username, email, password, verified = false }) {
  username = String(username || '').trim();
  email = String(email || '').trim().toLowerCase();
  const badName = usernameProblem(username);
  if (badName) throw new HttpError(400, badName);
  validatePassword(String(password || ''), username, email);
  const badEmail = await emailProblem(email);
  if (badEmail) throw new HttpError(400, badEmail);
  const taken = q('SELECT username = $u AS sameName FROM users WHERE username = $u OR email = $e').get({ u: username, e: email });
  if (taken) throw new HttpError(409, taken.sameName ? 'That username is taken' : 'That email is already registered');
  const { hash, salt } = await hashPassword(password);
  let user;
  try {
    user = q('INSERT INTO users (username, email, password_hash, salt, created_at) VALUES (?, ?, ?, ?, ?) RETURNING id, username, email')
      .get(username, email, hash, salt, now());
  } catch (err) {
    if (String(err.message).includes('UNIQUE')) throw new HttpError(409, 'That username or email is taken');
    throw err;
  }
  // New accounts don't need a "What's new" pop-up for the version they signed up on.
  const readBase = q('SELECT MAX(id) AS n FROM messages').get().n || 0;
  await updateState(user.id, { emailVerified: !!verified, verifiedAt: verified ? now() : null, seenVersion: APP_VERSION, readBase });
  return user;
}

/* ------------------------ email verification ------------------------ */
// Links carry a signed token. The verification token names the email it was sent to, so it stops
// working if the email changes. The email-change token names both the old and the new address.

export async function sendVerification(user, base) {
  const token = signToken({ sub: String(user.id), em: sha256Hex(user.email).slice(0, 32) }, VERIFY_TTL_SEC, VERIFY_AUDIENCE);
  const link = `${linkBase(base)}/verify-email#token=${token}`;
  if (!MAIL_READY) {
    console.log(`[dev] Email isn't set up, so here is the email verification link for ${user.username}:\n${link}`);
    return { link, sent: false };
  }
  await sendVerifyEmail(user, link);
  return { link, sent: true };
}

export async function requestEmailChange(user, newEmail, base) {
  newEmail = String(newEmail || '').trim().toLowerCase();
  if (newEmail === user.email) throw new HttpError(400, 'That is already your email');
  const bad = await emailProblem(newEmail);
  if (bad) throw new HttpError(400, bad);
  if (q('SELECT 1 FROM users WHERE email = ?').get(newEmail)) throw new HttpError(409, 'That email is already used by another account');
  const token = signToken(
    { sub: String(user.id), old: sha256Hex(user.email).slice(0, 32), to: newEmail },
    VERIFY_TTL_SEC,
    EMAIL_CHANGE_AUDIENCE,
  );
  await updateState(user.id, { pendingEmail: newEmail });
  const link = `${linkBase(base)}/verify-email#token=${token}`;
  if (!MAIL_READY) {
    console.log(`[dev] Email isn't set up, so here is the email change link for ${user.username} (→ ${newEmail}):\n${link}`);
    return { link, sent: false };
  }
  await sendEmailChangeVerify(user, newEmail, link);
  return { link, sent: true };
}

/** Admin (or a confirmed link) changes the email directly. */
export async function applyEmailChange(id, newEmail, { verified = true } = {}) {
  newEmail = String(newEmail || '').trim().toLowerCase();
  const user = q('SELECT id, username, email FROM users WHERE id = ?').get(id);
  if (!user) throw new HttpError(404, 'User not found');
  if (newEmail !== user.email) {
    if (q('SELECT 1 FROM users WHERE email = ? AND id != ?').get(newEmail, id))
      throw new HttpError(409, 'That email is already used by another account');
    q('UPDATE users SET email = ? WHERE id = ?').run(newEmail, id);
  }
  await updateState(id, { pendingEmail: null, emailVerified: verified, verifiedAt: verified ? now() : null });
  return { ...user, oldEmail: user.email, email: newEmail };
}

export async function markVerified(id) {
  const before = getState(id).emailVerified;
  await updateState(id, { emailVerified: true, verifiedAt: now() });
  if (!before) onEmailVerified(id);
}

/** Password-reset email (same link as "Forgot your password?"). */
export async function sendPasswordReset(id, base) {
  const user = q('SELECT id, username, email, password_hash FROM users WHERE id = ?').get(id);
  if (!user) throw new HttpError(404, 'User not found');
  const token = signToken({ sub: String(user.id), fp: sha256Hex(user.password_hash).slice(0, 32) }, RESET_TTL_SEC, RESET_AUDIENCE);
  const link = `${linkBase(base)}/reset-password#token=${token}`;
  if (!MAIL_READY) {
    console.log(`[dev] Email isn't set up, so here is the password reset link for ${user.username}:\n${link}`);
    return { link, sent: false };
  }
  await sendResetEmail(user, link);
  return { link, sent: true };
}
