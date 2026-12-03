// Admin center: a separate web server that listens ONLY on this PC (127.0.0.1:ADMIN_PORT, default 8788).
// The Cloudflare tunnel only forwards the messenger's port, so nobody on the internet can reach this.
// Login: ADMIN_USERNAME + ADMIN_PASSWORD_HASH/ADMIN_PASSWORD_SALT in .env (set with: npm run admin-password).
import http from 'node:http';
import path from 'node:path';
import crypto from 'node:crypto';
import express from 'express';
import helmet from 'helmet';
import { ROOT, ADMIN_PORT } from '../config.js';
import { HttpError, verifyPassword, fakePasswordCheck, parseCookies } from '../security.js';
import adminApi from './api.js';

const ADMIN_USERNAME = (process.env.ADMIN_USERNAME || '').trim();
const ADMIN_HASH = (process.env.ADMIN_PASSWORD_HASH || '').trim();
const ADMIN_SALT = (process.env.ADMIN_PASSWORD_SALT || '').trim();
const SESSION_MS = 8 * 60 * 60 * 1000;
const COOKIE = 'vm_admin';

const sessions = new Map(); // token -> expires
const failures = []; // timestamps of wrong logins (lockout: 5 per 15 minutes)

function sessionOk(req) {
  const token = parseCookies(req.headers.cookie)[COOKIE];
  const exp = token && sessions.get(token);
  if (!exp || exp < Date.now()) {
    if (token) sessions.delete(token);
    return false;
  }
  return true;
}

export async function startAdmin() {
  if (process.env.ADMIN_DISABLED === '1') return null;
  if (!ADMIN_USERNAME || !ADMIN_HASH || !ADMIN_SALT) {
    console.log('   Admin center:   off (set a login with: npm run admin-password)');
    return null;
  }
  const allowedHosts = new Set([`localhost:${ADMIN_PORT}`, `127.0.0.1:${ADMIN_PORT}`]);
  const app = express();
  app.disable('x-powered-by');
  app.set('etag', false);

  // Only this PC, only by its real address (blocks DNS-rebinding tricks and anything coming through a tunnel).
  app.use((req, res, next) => {
    const local = ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress);
    if (!local || !allowedHosts.has(req.headers.host) || req.headers['cf-connecting-ip'] || req.headers['x-forwarded-for'])
      return res.status(403).send('The admin center only works on this PC: open http://localhost:' + ADMIN_PORT);
    next();
  });
  app.use(
    helmet({
      contentSecurityPolicy: {
        directives: {
          defaultSrc: ["'self'"], scriptSrc: ["'self'"], styleSrc: ["'self'"], imgSrc: ["'self'", 'data:', 'blob:'],
          mediaSrc: ["'self'"], connectSrc: ["'self'"], frameAncestors: ["'none'"], formAction: ["'self'"], objectSrc: ["'none'"],
        },
      },
      crossOriginEmbedderPolicy: false,
      referrerPolicy: { policy: 'no-referrer' },
    }),
  );
  app.use('/api', (req, res, next) => {
    res.set('Cache-Control', 'no-store');
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      const origin = req.headers.origin;
      if (!origin || !allowedHosts.has(origin.replace(/^http:\/\//, ''))) throw new HttpError(403, 'Bad origin');
    }
    next();
  });
  app.use('/api', express.json({ limit: '64kb' }));

  app.post('/api/login', async (req, res) => {
    const now = Date.now();
    while (failures.length && failures[0] < now - 15 * 60 * 1000) failures.shift();
    if (failures.length >= 5) throw new HttpError(429, 'Too many wrong logins. Wait 15 minutes.');
    const { username = '', password = '' } = req.body || {};
    const nameOk = typeof username === 'string' && username.length === ADMIN_USERNAME.length &&
      crypto.timingSafeEqual(Buffer.from(username), Buffer.from(ADMIN_USERNAME));
    const passOk = typeof password === 'string' && password.length <= 200
      ? await verifyPassword(password, ADMIN_HASH, ADMIN_SALT)
      : (await fakePasswordCheck('x'), false);
    if (!nameOk || !passOk) {
      failures.push(now);
      throw new HttpError(401, 'Wrong admin login');
    }
    const token = crypto.randomBytes(32).toString('hex');
    sessions.set(token, now + SESSION_MS);
    res.append('Set-Cookie', `${COOKIE}=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${SESSION_MS / 1000}`);
    res.json({ ok: true, username: ADMIN_USERNAME });
  });
  app.post('/api/logout', (req, res) => {
    sessions.delete(parseCookies(req.headers.cookie)[COOKIE]);
    res.append('Set-Cookie', `${COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0`);
    res.json({ ok: true });
  });
  app.get('/api/session', (req, res) => res.json({ loggedIn: sessionOk(req), username: sessionOk(req) ? ADMIN_USERNAME : null }));

  // Everything else needs the admin login.
  app.use('/api', (req, res, next) => {
    if (!sessionOk(req)) throw new HttpError(401, 'Please log in to the admin center');
    next();
  });
  app.use('/api', adminApi);
  app.use('/api', () => {
    throw new HttpError(404, 'Not found');
  });

  app.use(express.static(path.join(ROOT, 'admin'), { dotfiles: 'deny' }));
  app.use(express.static(path.join(ROOT, 'public'), { dotfiles: 'deny', index: false })); // shared theme.js etc.

  app.use((err, req, res, next) => {
    if (res.headersSent) return next(err);
    const status = err instanceof HttpError || (err.status && err.status < 500) ? err.status : 500;
    if (status === 500) console.error('[admin]', err);
    if (err.type === 'entity.parse.failed') return res.status(400).json({ error: 'Invalid request body' });
    res.status(status).json({ error: status === 500 ? 'Something went wrong (see the server window)' : err.message });
  });

  const server = http.createServer(app);
  return new Promise((resolve) => {
    server.once('error', (err) => {
      console.error(`   Admin center:   could not start on port ${ADMIN_PORT} (${err.code}).`);
      resolve(null);
    });
    server.listen(ADMIN_PORT, '127.0.0.1', () => resolve(`http://localhost:${ADMIN_PORT}`));
  });
}
