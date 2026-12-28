// /api/auth: sign up, log in, refresh, log out, forgot/reset password. No login needed.
import express from 'express';
import { q, tx } from '../db.js';
import {
  HttpError, str, now, sha256Hex, clientIp, enforceLimit, recordEvent, hashPassword, verifyPassword,
  isLegacyHash, fakePasswordCheck, validatePassword, issueTokens, clearAuthCookies, cookieNames, parseCookies,
  signToken, verifyToken, originOf, bannedMessage,
} from '../security.js';
import {
  LIMITS, EMAIL_RE, VERIFY_AUDIENCE, EMAIL_CHANGE_AUDIENCE, REFRESH_GRACE_MS, RESET_TTL_SEC, RESET_AUDIENCE, PUBLIC_URL, MAIL_READY,
} from '../config.js';
import { sendResetEmail, sendEmailChangedNotice } from '../mailer.js';
import { createUser, sendVerification, markVerified, applyEmailChange, endSessions } from '../account-actions.js';
import { getState, updateState } from '../user-state.js';
import { onEmailVerified } from '../auto-emails.js';
import { notify } from '../realtime.js';
import { emailFormatProblem } from '../email-check.js';

const router = express.Router();
router.use(express.json({ limit: '16kb' }));
const body = (req) => (req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {});

router.post('/register', async (req, res) => {
  const ip = clientIp(req);
  enforceLimit(`register:${ip}`, LIMITS.registerPerIp, 'Too many sign-ups from your network. Try again later.');
  const b = body(req);
  const user = await createUser({ username: str(b.username), email: str(b.email), password: str(b.password) });
  recordEvent(`register:${ip}`);
  // The account works only after the email is confirmed (the app shows a "check your inbox" screen).
  sendVerification(user, isLocal(req) ? originOf(req) : undefined).catch((err) => console.error('verification email failed:', err.message));
  issueTokens(req, res, user);
});

router.post('/login', async (req, res) => {
  const b = body(req);
  const typed = str(b.identifier).trim();
  const identifier = typed.toLowerCase(); // for the rate limits (any spelling counts against the same account)
  const password = str(b.password);
  if (!identifier || !password) throw new HttpError(400, 'Enter your username or email and password');
  if (identifier.length > 254 || password.length > 128) throw new HttpError(401, 'Wrong login details');

  const ip = clientIp(req);
  const tooMany = 'Too many failed attempts. Please wait 15 minutes and try again.';
  enforceLimit(`login-ip:${ip}`, LIMITS.loginPerIp, tooMany);
  enforceLimit(`login-id:${identifier}`, LIMITS.loginPerAccount, tooMany);

  // Emails: any capitals (like everywhere). Usernames: exactly as you wrote them when you signed up ("Maks", not "maks").
  const row = identifier.includes('@')
    ? q('SELECT id, username, email, password_hash, salt FROM users WHERE email = ?').get(identifier)
    : q('SELECT id, username, email, password_hash, salt FROM users WHERE username = ? COLLATE BINARY').get(typed);
  let ok = false;
  if (row) ok = await verifyPassword(password, row.password_hash, row.salt);
  else await fakePasswordCheck(password);

  if (!ok) {
    recordEvent(`login-ip:${ip}`);
    recordEvent(`login-id:${identifier}`);
    throw new HttpError(401, 'Wrong login details');
  }
  q('DELETE FROM rate_events WHERE key = ?').run(`login-id:${identifier}`);
  const ban = getState(row.id).banned;
  if (ban) throw new HttpError(403, bannedMessage(ban), 'banned');
  updateState(row.id, { lastSeenAt: now() }).catch(() => {});
  if (isLegacyHash(row.salt)) {
    // Upgrade older password hashes to the stronger setting now that we know the password.
    const { hash, salt } = await hashPassword(password);
    q('UPDATE users SET password_hash = ?, salt = ? WHERE id = ?').run(hash, salt, row.id);
  }
  issueTokens(req, res, row);
});

// Swap the refresh token for a new access JWT + new refresh token (rotation).
// Re-using an old refresh token (a sign it was stolen) ends that whole login session.
router.post('/refresh', (req, res) => {
  const token = parseCookies(req.headers.cookie)[cookieNames(req).refresh];
  if (!token || !/^[a-f0-9]{64}$/.test(token)) throw new HttpError(401, 'Not logged in');
  const hash = sha256Hex(token);
  const row = q('SELECT user_id, family_id, expires_at, revoked_at FROM refresh_tokens WHERE token_hash = ?').get(hash);
  if (!row || row.expires_at < now()) throw new HttpError(401, 'Session expired, please log in again');

  if (row.revoked_at) {
    if (now() - row.revoked_at < REFRESH_GRACE_MS) return res.json({ ok: true }); // another tab refreshed at the same time
    q('DELETE FROM refresh_tokens WHERE family_id = ?').run(row.family_id);
    console.warn('refresh token reuse detected; session revoked for user', row.user_id);
    throw new HttpError(401, 'Session expired, please log in again');
  }

  const { changes } = q('UPDATE refresh_tokens SET revoked_at = ? WHERE token_hash = ? AND revoked_at IS NULL').run(now(), hash);
  if (!changes) return res.json({ ok: true });
  const user = q('SELECT id, username, email FROM users WHERE id = ?').get(row.user_id);
  if (!user) throw new HttpError(401, 'Not logged in');
  const st = getState(user.id);
  if (st.banned) {
    q('DELETE FROM refresh_tokens WHERE user_id = ?').run(user.id);
    clearAuthCookies(req, res);
    throw new HttpError(403, bannedMessage(st.banned), 'banned');
  }
  if (!st.lastSeenAt || now() - st.lastSeenAt > 5 * 60 * 1000) updateState(user.id, { lastSeenAt: now() }).catch(() => {});
  issueTokens(req, res, user, row.family_id);
});

router.post('/logout', (req, res) => {
  const token = parseCookies(req.headers.cookie)[cookieNames(req).refresh];
  if (token && /^[a-f0-9]{64}$/.test(token)) {
    const row = q('SELECT family_id FROM refresh_tokens WHERE token_hash = ?').get(sha256Hex(token));
    if (row) q('DELETE FROM refresh_tokens WHERE family_id = ?').run(row.family_id);
  }
  clearAuthCookies(req, res);
  res.json({ ok: true });
});

/* ------------------------ forgot / reset password ----------------- */
// The link carries a signed token holding a fingerprint of the current password hash.
// Once the password changes the fingerprint no longer matches, so each link works only once.

const fingerprint = (passwordHash) => sha256Hex(passwordHash).slice(0, 32);
const isLocal = (req) => ['localhost', '127.0.0.1'].includes(new URL(originOf(req)).hostname);

router.post('/forgot', async (req, res) => {
  const email = str(body(req).email).trim().toLowerCase();
  if (email.length > 254 || !EMAIL_RE.test(email)) throw new HttpError(400, 'Enter a valid email address');
  // Typo hint (e.g. gmial.com) only: older accounts may have addresses the new sign-up rules wouldn't allow.
  const typo = emailFormatProblem(email);
  if (typo.startsWith('Did you mean')) throw new HttpError(400, typo);
  // Never build links from the request's Host header online (it can be faked): use PUBLIC_URL.
  const base = PUBLIC_URL || (isLocal(req) ? originOf(req) : '');
  if (!base || (!MAIL_READY && !isLocal(req))) throw new HttpError(503, "Password reset by email isn't set up on this server yet");

  const ip = clientIp(req);
  const tooMany = 'Too many reset requests. Please try again later.';
  enforceLimit(`forgot-ip:${ip}`, LIMITS.forgotPerIp, tooMany);
  enforceLimit(`forgot-email:${email}`, LIMITS.forgotPerEmail, tooMany);
  recordEvent(`forgot-ip:${ip}`);
  recordEvent(`forgot-email:${email}`);

  // Same answer whether or not the account exists, so nobody can probe which emails are registered.
  res.json({ ok: true, message: 'If an account uses that email, a reset link is on its way. Check your inbox and spam folder.' });

  const user = q('SELECT id, username, email, password_hash FROM users WHERE email = ?').get(email);
  if (!user || getState(user.id).banned) return;
  const token = signToken({ sub: String(user.id), fp: fingerprint(user.password_hash) }, RESET_TTL_SEC, RESET_AUDIENCE);
  const link = `${base}/reset-password#token=${token}`; // the token stays in the #part: never sent to servers or logs
  if (!MAIL_READY) {
    console.log(`[dev] Email isn't set up, so here is the password reset link for ${user.username}:\n${link}`);
    return;
  }
  // Sent after the response, so the response time reveals nothing either.
  sendResetEmail(user, link).catch((err) => {
    console.error('reset email failed:', err.message);
    if (isLocal(req)) console.log(`[dev] Here is the password reset link for ${user.username} instead:\n${link}`);
  });
});

router.post('/reset', async (req, res) => {
  const b = body(req);
  const invalid = 'This reset link is invalid, expired or was already used. Request a new one.';
  const p = verifyToken(str(b.token), RESET_AUDIENCE);
  if (!p) throw new HttpError(400, invalid);
  const user = q('SELECT id, username, email, password_hash FROM users WHERE id = ?').get(p.id);
  if (!user || p.fp !== fingerprint(user.password_hash)) throw new HttpError(400, invalid);

  const password = str(b.password);
  validatePassword(password, user.username, user.email);
  const { hash, salt } = await hashPassword(password);
  tx(() => {
    q('UPDATE users SET password_hash = ?, salt = ? WHERE id = ?').run(hash, salt, user.id);
    q('DELETE FROM rate_events WHERE key IN (?, ?)').run(`login-id:${user.username.toLowerCase()}`, `login-id:${user.email}`);
  });
  await endSessions(user.id, 4004, 'Password changed'); // log out everywhere
  issueTokens(req, res, user);
});

/* ------------------- email verification / email change ------------------- */
// The link in the email opens /verify-email#token=..., which posts the token here. No login needed.
router.post('/verify-email', async (req, res) => {
  const token = str(body(req).token);
  const invalid = 'This link is invalid or expired. Log in and ask for a new one.';
  const ip = clientIp(req);
  enforceLimit(`verify-ip:${ip}`, [30, 60 * 60 * 1000], 'Too many attempts. Try again later.');
  recordEvent(`verify-ip:${ip}`);

  const v = verifyToken(token, VERIFY_AUDIENCE);
  if (v) {
    const user = q('SELECT id, username, email FROM users WHERE id = ?').get(v.id);
    if (!user || v.em !== sha256Hex(user.email).slice(0, 32)) throw new HttpError(400, invalid);
    if (!getState(user.id).emailVerified) await markVerified(user.id);
    notify([user.id], { type: 'account:update' });
    return res.json({ ok: true, kind: 'verify', email: user.email, username: user.username });
  }

  const c = verifyToken(token, EMAIL_CHANGE_AUDIENCE);
  if (c) {
    const user = q('SELECT id, username, email FROM users WHERE id = ?').get(c.id);
    if (!user) throw new HttpError(400, invalid);
    if (user.email === c.to) return res.json({ ok: true, kind: 'change', email: user.email, username: user.username }); // clicked twice
    if (c.old !== sha256Hex(user.email).slice(0, 32) || getState(user.id).pendingEmail !== c.to) throw new HttpError(400, invalid);
    const wasVerified = getState(user.id).emailVerified;
    const changed = await applyEmailChange(user.id, c.to, { verified: true });
    if (!wasVerified) onEmailVerified(user.id);
    // Tell the old address, in case it wasn't the owner who did this.
    if (MAIL_READY && wasVerified) sendEmailChangedNotice(user, changed.oldEmail, c.to).catch(() => {});
    notify([user.id], { type: 'account:update' });
    return res.json({ ok: true, kind: 'change', email: c.to, username: user.username });
  }
  throw new HttpError(400, invalid);
});

export default router;
