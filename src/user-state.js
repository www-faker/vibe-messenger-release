// Extra per-user information, kept in data/profiles/<userId>.json so the database stays unchanged:
//   about          "About me" text
//   emailVerified  true once the user clicked the link in the verification email
//   verifiedAt     when that happened
//   pendingEmail   new address waiting to be confirmed (email change)
//   banned         { reason, at, by } or null
//   lastSeenAt     last login / session refresh
//   emailOptOut    true = no feedback/news emails (security emails are always sent)
//   feedbackSentAt, welcomeSentAt   automatic emails already sent
import fs from 'node:fs';
import path from 'node:path';
import { DIRS } from './config.js';
import { writeFileAtomic, removeQuietly, withLock } from './files.js';

const DEFAULTS = {
  about: '',
  emailVerified: false,
  verifiedAt: null,
  pendingEmail: null,
  banned: null,
  lastSeenAt: null,
  emailOptOut: false,
  feedbackSentAt: null,
  welcomeSentAt: null,
  pushTokens: [], // Android app (Firebase) device tokens
  pinnedChats: [], // chat ids, most recently pinned first
  archivedChats: [], // chat ids moved to "Archived" (quiet: no phone notifications)
  seenVersion: null, // the newest version whose "What's new" pop-up this user has closed
  chatBackground: 'default', // see BACKGROUNDS in routes/account.js
  usernameChangedAt: null,
  tokenGen: 0, // raised to end every login (password change, ban, admin "log out")
  readBase: null, // unread counts: messages up to this id count as read in every chat
  lastRead: {}, // chatId -> newest message id you have seen
};
const file = (id) => path.join(DIRS.profiles, `${Number(id)}.json`);
const cache = new Map(); // id -> state (files only change through this module)

export function getState(id) {
  id = Number(id);
  if (cache.has(id)) return cache.get(id);
  let data = {};
  try {
    data = JSON.parse(fs.readFileSync(file(id), 'utf8'));
  } catch {
    /* no file yet: defaults */
  }
  const state = { ...DEFAULTS, ...data };
  cache.set(id, state);
  return state;
}

/** patch: object to merge, or (state) => object. Returns the new state. */
export function updateState(id, patch) {
  id = Number(id);
  return withLock(`state:${id}`, async () => {
    cache.delete(id); // re-read in case the file was replaced (e.g. restored backup)
    const current = getState(id);
    const next = { ...current, ...(typeof patch === 'function' ? patch(current) : patch) };
    await writeFileAtomic(file(id), JSON.stringify(next));
    cache.set(id, next);
    return next;
  });
}

export async function deleteState(id) {
  cache.delete(Number(id));
  await removeQuietly(file(id));
}

export const isVerified = (id) => getState(id).emailVerified === true;
export const banInfo = (id) => getState(id).banned || null;
