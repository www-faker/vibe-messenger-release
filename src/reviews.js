// App reviews ("Do you enjoy the app?"): one review per user, the latest one counts.
// Stored in data/admin/reviews.json and shown in the admin center under "User experience".
import fs from 'node:fs';
import path from 'node:path';
import { DIRS, PUBLIC_URL, PORT } from './config.js';
import { writeFileAtomic, withLock } from './files.js';
import { signToken, verifyToken } from './security.js';

const FILE = path.join(DIRS.admin, 'reviews.json');
export const REVIEW_AUDIENCE = 'vibe-messenger-review';
const REVIEW_TTL_SEC = 60 * 24 * 60 * 60; // the link in the email works for 60 days
export const MAX_REVIEW_TEXT = 1000;

export function listReviews() {
  try {
    return JSON.parse(fs.readFileSync(FILE, 'utf8'));
  } catch {
    return [];
  }
}
export const reviewOf = (userId) => listReviews().find((r) => r.userId === Number(userId)) || null;

/** The "Rate the app" link for one user (no login needed to open it). */
export function reviewLink(userId, base) {
  return `${PUBLIC_URL || base || `http://localhost:${PORT}`}/review?t=${encodeURIComponent(signToken({ sub: String(Number(userId)) }, REVIEW_TTL_SEC, REVIEW_AUDIENCE))}`;
}
export const userFromReviewToken = (token) => verifyToken(token, REVIEW_AUDIENCE)?.id ?? null;

export function saveReview({ userId, username, rating, text, source }) {
  return withLock('admin:reviews', async () => {
    const list = listReviews();
    const old = list.find((r) => r.userId === userId);
    const review = { userId, username, rating, text, source, createdAt: old?.createdAt ?? Date.now(), updatedAt: Date.now() };
    const next = [review, ...list.filter((r) => r.userId !== userId)];
    await writeFileAtomic(FILE, JSON.stringify(next, null, 2));
    return review;
  });
}

export function deleteReview(userId) {
  return withLock('admin:reviews', async () => {
    await writeFileAtomic(FILE, JSON.stringify(listReviews().filter((r) => r.userId !== Number(userId)), null, 2));
  });
}

/** Average, count and how many of each star. */
export function reviewStats(list = listReviews()) {
  const stars = [0, 0, 0, 0, 0];
  for (const r of list) stars[r.rating - 1]++;
  const count = list.length;
  return { count, average: count ? Math.round((list.reduce((a, r) => a + r.rating, 0) / count) * 10) / 10 : null, stars };
}
