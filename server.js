// Vibe Messenger server (Node.js + Express).
// Start with:  npm start      (or `npm run dev` to restart automatically when files change)
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import helmet from 'helmet';
import { PORT, HOST, ROOT, DATA_DIR, PUBLIC_URL, MAIL_READY } from './src/config.js';
import { DB_FILE } from './src/db.js';
import { HttpError, originAllowed, originOf, requireUser, requireActive, verifyToken, toId } from './src/security.js';
import { requireMember } from './src/chat-data.js';
import { getState } from './src/user-state.js';
import { startAutoEmails } from './src/auto-emails.js';
import { PUSH_READY, pushProject } from './src/push.js';
import reviewRoutes from './src/routes/reviews.js';
import { startAdmin } from './src/admin/server.js';
import { attachRealtime } from './src/realtime.js';
import { verifyMailer, mailProvider } from './src/mailer.js';
import authRoutes from './src/routes/auth.js';
import accountRoutes from './src/routes/account.js';
import socialRoutes from './src/routes/social.js';
import messageRoutes, { sendChatFile, DOWNLOAD_AUDIENCE } from './src/routes/messages.js';
import groupRoutes from './src/routes/groups.js';

const app = express();
app.disable('x-powered-by');

// Security headers (Content-Security-Policy, no framing, no sniffing, ...)
app.use(
  helmet({
    contentSecurityPolicy: {
      useDefaults: false,
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'"],
        styleSrc: ["'self'"],
        imgSrc: ["'self'", 'data:', 'blob:'],
        mediaSrc: ["'self'", 'blob:'],
        connectSrc: ["'self'"],
        objectSrc: ["'none'"],
        baseUri: ["'none'"],
        formAction: ["'self'"],
        frameAncestors: ["'none'"],
      },
    },
    crossOriginEmbedderPolicy: false,
    referrerPolicy: { policy: 'no-referrer' },
    frameguard: { action: 'deny' },
  }),
);
app.use((req, res, next) => {
  res.set('Permissions-Policy', 'camera=(), microphone=(self), geolocation=(), payment=()'); // microphone: voice messages
  next();
});

// CSRF protection: anything that changes data must come from our own page.
const ALLOWED_BODY_TYPES = ['application/json', 'multipart/form-data', 'image/jpeg'];
app.use('/api', (req, res, next) => {
  res.set('Cache-Control', 'no-store');
  if (req.method === 'GET' || req.method === 'HEAD') return next();
  const origin = req.headers.origin;
  if (origin && !originAllowed(req, origin)) throw new HttpError(403, 'Bad origin');
  if (req.headers['sec-fetch-site'] === 'cross-site') throw new HttpError(403, 'Bad origin');
  const type = req.headers['content-type'] || '';
  if (type && req.headers['content-length'] !== '0' && !ALLOWED_BODY_TYPES.some((t) => type.startsWith(t)))
    throw new HttpError(415, 'Unsupported content type');
  next();
});

app.use('/api/auth', authRoutes);
app.use('/api/reviews', reviewRoutes); // no login: the review link carries a signed token
app.use('/api', requireUser, requireActive, accountRoutes, socialRoutes, groupRoutes, messageRoutes);
app.use('/api', () => {
  throw new HttpError(404, 'Not found');
});

// The Android app (built with `npm run apk`, copied to the Pi by `npm run release`).
const APK_FILE = path.join(ROOT, 'dist', 'VibeMessenger.apk');
app.get('/download/VibeMessenger.apk', (req, res) => {
  if (!fs.existsSync(APK_FILE)) return res.status(404).type('text').send('The Android app is not available on this server yet.');
  res.set({ 'Content-Type': 'application/vnd.android.package-archive', 'Cache-Control': 'no-cache' });
  res.download(APK_FILE, 'VibeMessenger.apk');
});

// A document downloaded by the Android app through the phone's browser (link from /api/media-link, valid 10 minutes).
app.get('/download/file/:chatId/:file', (req, res) => {
  const p = verifyToken(String(req.query.t || ''), DOWNLOAD_AUDIENCE);
  const chatId = toId(req.params.chatId);
  if (!p || p.f !== `${chatId}/${req.params.file}`) throw new HttpError(403, 'This download link expired. Tap the file in the app again.');
  if (getState(p.id).banned) throw new HttpError(403, 'Banned');
  requireMember(chatId, p.id); // still in the chat?
  res.set('Cache-Control', 'no-store');
  sendChatFile(res, chatId, req.params.file);
});

// Newest Android app version: the app shows "A new version came out" when it's older.
// downloadUrl is plain http on purpose: the app hands non-https links to the phone's browser, which can download files.
const APP_VERSION_FILE = path.join(ROOT, 'dist', 'app-version.json');
app.get('/download/app-version.json', (req, res) => {
  res.set('Cache-Control', 'no-store');
  let v;
  try {
    v = JSON.parse(fs.readFileSync(APP_VERSION_FILE, 'utf8'));
  } catch {
    return res.status(404).json({ error: 'No app version yet' });
  }
  if (!fs.existsSync(APK_FILE)) return res.status(404).json({ error: 'No app yet' });
  const base = (PUBLIC_URL || originOf(req)).replace(/^https:/, 'http:');
  res.json({ versionCode: Number(v.versionCode) || 0, versionName: String(v.versionName || ''), downloadUrl: `${base}/download/VibeMessenger.apk` });
});

// The website itself (HTML/CSS/JS)
// /reset-password and /change-password are their own pages (reset-password.html, change-password.html)
app.use(express.static(path.join(ROOT, 'public'), { dotfiles: 'deny', extensions: ['html'] }));

// Errors -> clean JSON answers (no stack traces to the browser)
app.use((err, req, res, next) => {
  if (res.headersSent) return next(err);
  if (err instanceof HttpError) return res.status(err.status).json({ error: err.message, ...(err.code ? { code: err.code } : {}) });
  if (err.status && err.status < 500 && err.message) return res.status(err.status).json({ error: err.message });
  if (err.code === 'LIMIT_FILE_SIZE') return res.status(413).json({ error: 'Videos can be at most 25 MB' });
  if (err.name === 'MulterError') return res.status(400).json({ error: 'Invalid upload' });
  if (err.type === 'entity.too.large') return res.status(413).json({ error: 'Request too large' });
  if (err.type === 'entity.parse.failed') return res.status(400).json({ error: 'Invalid request body' });
  console.error(err);
  res.status(500).json({ error: 'Something went wrong' });
});

const server = http.createServer(app);
attachRealtime(server);

server.listen(PORT, HOST, async () => {
  console.log(`\n💬 Vibe Messenger is running at http://${HOST === '0.0.0.0' ? 'localhost' : HOST}:${PORT}`);
  if (PUBLIC_URL) console.log(`   Public address: ${PUBLIC_URL}`);
  console.log(`   Data folder:    ${DATA_DIR}`);
  console.log(`   Database:       ${path.relative(ROOT, DB_FILE)}`);
  if (MAIL_READY) console.log(`   Email:          ${mailProvider}: ${(await verifyMailer()) ? 'connected ✓' : 'NOT working, see the message above'}`);
  else console.log('   Email:          not set up (reset and verification links are printed here instead)');
  console.log(`   App push:       ${PUSH_READY ? `Firebase (${pushProject}) ✓` : 'off (set FIREBASE_SERVICE_ACCOUNT in .env)'}`);
  startAutoEmails();
  const admin = await startAdmin();
  if (admin) console.log(`   Admin center:   ${admin} (only on this PC)`);
  console.log('');
});

// Close cleanly on Ctrl+C / system shutdown.
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    console.log('\nShutting down…');
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 3000).unref();
  });
}
