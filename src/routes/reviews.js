// The review page (/review?t=…) talks to these. The token from the email (or from Settings) says who you are.
import express from 'express';
import { q } from '../db.js';
import { HttpError, str } from '../security.js';
import { getState } from '../user-state.js';
import { reviewOf, saveReview, userFromReviewToken, MAX_REVIEW_TEXT } from '../reviews.js';

const router = express.Router();
const json = express.json({ limit: '8kb' });

function reviewer(token) {
  const id = userFromReviewToken(token);
  const user = id && q('SELECT id, username FROM users WHERE id = ?').get(id);
  if (!user) throw new HttpError(400, 'This review link is too old or broken. Open Settings → Rate the app in Vibe Messenger.');
  if (getState(user.id).banned) throw new HttpError(403, 'This account is banned');
  return user;
}

router.get('/', (req, res) => {
  const user = reviewer(str(req.query.t));
  const r = reviewOf(user.id);
  res.json({ username: user.username, review: r && { rating: r.rating, text: r.text } });
});

router.post('/', json, async (req, res) => {
  const b = req.body && typeof req.body === 'object' ? req.body : {};
  const user = reviewer(str(b.t));
  const rating = Number(b.rating);
  if (!Number.isInteger(rating) || rating < 1 || rating > 5) throw new HttpError(400, 'Pick 1 to 5 stars');
  const text = str(b.text).replace(/\r\n?/g, '\n').trim();
  if (text.length > MAX_REVIEW_TEXT) throw new HttpError(400, `Your review is too long (max ${MAX_REVIEW_TEXT} characters)`);
  await saveReview({ userId: user.id, username: user.username, rating, text, source: b.source === 'app' ? 'app' : 'email' });
  res.json({ ok: true });
});

export default router;
