// /api/auth: sign up, log in, refresh, log out, forgot/reset password. No login needed.
import express from 'express';
import { q, tx } from '../db.js';
import {
  HttpError, str, now, sha256Hex, clientIp, enforceLimit, recordEvent, hashPassword, verifyPassword,
  isLegacyHash, fakePasswordCheck, validatePassword, issueTokens, clearAuthCookies, cookieNames, parseCookies,
  signToken, verifyToken, originOf, usernameProblem,
} from '../security.js';
import {
  LIMITS, EMAIL_RE, REFRESH_GRACE_MS, RESET_TTL_SEC, RESET_AUDIENCE, PUBLIC_URL, MAIL_READY,
} from '../config.js';
import { sendResetEmail } from '../mailer.js';
import { emailProblem, emailFormatProblem } from '../email-check.js';

const router = express.Router();
router.use(express.json({ limit: '16kb' }));
const body = (req) => (req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {});

router.post('/register', async (req, res) => {
  const ip = clientIp(req);
  enforceLimit(`register:${ip}`, LIMITS.registerPerIp, 'Too many sign-ups from your network. Try again later.');
  const b = body(req);
  const username = str(b.username).trim();
  const email = str(b.email).trim().toLowerCase();
  const password = str(b.password);
  const badName = usernameProblem(username);
  if (badName) throw new HttpError(400, badName);
  validatePassword(password, username, email);
  const badEmail = await emailProblem(email); // format, Gmail rules, typos, and does the domain take email?
  if (badEmail) throw new HttpError(400, badEmail);

  const taken = q('SELECT username = $u AS sameName FROM users WHERE username = $u OR email = $e').get({ u: username, e: email });
  if (taken) throw new HttpError(409, taken.sameName ? 'That username is taken' : 'That email is already registered');

  const { hash, salt } = await hashPassword(password);
  let user;
  try {
    user = q(
      'INSERT INTO users (username, email, password_hash, salt, created_at) VALUES (?, ?, ?, ?, ?) RETURNING id, username, email',
    ).get(username, email, hash, salt, now());
  } catch (err) {
    if (String(err.message).includes('UNIQUE')) throw new HttpError(409, 'That username or email is taken');
    throw err;
  }
  recordEvent(`register:${ip}`);
  issueTokens(req, res, user);
});

router.post('/login', async (req, res) => {
  const b = body(req);
  const identifier = str(b.identifier).trim().toLowerCase();
  const password = str(b.password);
  if (!identifier || !password) throw new HttpError(400, 'Enter your username or email and password');
  if (identifier.length > 254 || password.length > 128) throw new HttpError(401, 'Wrong login details');

  const ip = clientIp(req);
  const tooMany = 'Too many failed attempts. Please wait 15 minutes and try again.';
  enforceLimit(`login-ip:${ip}`, LIMITS.loginPerIp, tooMany);
  enforceLimit(`login-id:${identifier}`, LIMITS.loginPerAccount, tooMany);

  const column = identifier.includes('@') ? 'email' : 'username';
  const row = q(`SELECT id, username, email, password_hash, salt FROM users WHERE ${column} = ?`).get(identifier);
  let ok = false;
  if (row) ok = await verifyPassword(password, row.password_hash, row.salt);
  else await fakePasswordCheck(password);

  if (!ok) {
    recordEvent(`login-ip:${ip}`);
    recordEvent(`login-id:${identifier}`);
    throw new HttpError(401, 'Wrong login details');
  }
  q('DELETE FROM rate_events WHERE key = ?').run(`login-id:${identifier}`);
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
  if (!user) return;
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
    q('DELETE FROM refresh_tokens WHERE user_id = ?').run(user.id); // log out everywhere
    q('DELETE FROM rate_events WHERE key IN (?, ?)').run(`login-id:${user.username.toLowerCase()}`, `login-id:${user.email}`);
  });
  issueTokens(req, res, user);
});

export default router;
