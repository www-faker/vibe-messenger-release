// Files on disk: photos, videos, avatars and private notes (all inside the data folder).
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { DIRS } from './config.js';

export const EXT = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'video/mp4': 'mp4',
  'video/webm': 'webm',
};

export const chatDir = (chatId) => path.join(DIRS.uploads, String(chatId));
export const mediaFileName = (media) => `${media.id}.${EXT[media.type] || 'bin'}`;
export const mediaPath = (chatId, media) => path.join(chatDir(chatId), mediaFileName(media));
export const avatarPath = (userId) => path.join(DIRS.avatars, `${userId}.jpg`);
const notesPath = (userId) => path.join(DIRS.notes, `${userId}.json`);

export async function removeQuietly(target, recursive = false) {
  try {
    await fs.rm(target, { force: true, recursive });
  } catch (err) {
    console.error('could not delete', target, err.message);
  }
}

// Write to a temp file first, then rename: a crash can never leave a half-written file.
export async function writeFileAtomic(target, data) {
  const tmp = `${target}.${crypto.randomUUID()}.tmp`;
  await fs.writeFile(tmp, data, { mode: 0o600 });
  await fs.rename(tmp, target);
}

// One write at a time per user, so two tabs saving notes can't overwrite each other.
const locks = new Map();
export function withLock(key, fn) {
  const run = (locks.get(key) || Promise.resolve()).then(fn, fn);
  const tail = run.catch(() => {});
  locks.set(key, tail);
  tail.then(() => locks.get(key) === tail && locks.delete(key));
  return run;
}

export async function readNotes(userId) {
  try {
    return JSON.parse(await fs.readFile(notesPath(userId), 'utf8'));
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    throw err;
  }
}
export const writeNotes = (userId, notes) => writeFileAtomic(notesPath(userId), JSON.stringify(notes));
export const deleteNotesFile = (userId) => removeQuietly(notesPath(userId));

// "About me" lives in its own small file per user (the database stays unchanged).
const profilePath = (userId) => path.join(DIRS.profiles, `${userId}.json`);
export async function readProfile(userId) {
  try {
    const data = JSON.parse(await fs.readFile(profilePath(userId), 'utf8'));
    return { about: typeof data.about === 'string' ? data.about : '' };
  } catch {
    return { about: '' };
  }
}
export const writeProfile = (userId, profile) => writeFileAtomic(profilePath(userId), JSON.stringify(profile));
export const deleteProfileFile = (userId) => removeQuietly(profilePath(userId));

// Group photo + description live in the group's own folder (uploads/<chatId>/), so they are
// deleted together with the group. Names start with "_" so they can never clash with media files.
export const groupPhotoPath = (chatId) => path.join(chatDir(chatId), '_group.jpg');
const groupInfoPath = (chatId) => path.join(chatDir(chatId), '_group.json');
export function groupPhotoVersion(chatId) {
  try {
    return Math.floor(fsSync.statSync(groupPhotoPath(chatId)).mtimeMs);
  } catch {
    return 0;
  }
}
export function readGroupAboutSync(chatId) {
  try {
    const data = JSON.parse(fsSync.readFileSync(groupInfoPath(chatId), 'utf8'));
    return typeof data.about === 'string' ? data.about : '';
  } catch {
    return '';
  }
}
export async function writeGroupAbout(chatId, about) {
  await fs.mkdir(chatDir(chatId), { recursive: true, mode: 0o700 });
  await writeFileAtomic(groupInfoPath(chatId), JSON.stringify({ about }));
}
