// Settings, read from environment variables (.env) with safe defaults.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export const ROOT = path.resolve(import.meta.dirname, '..');
export const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(ROOT, 'data'));
export const PORT = Number(process.env.PORT) || 8787;
export const HOST = process.env.HOST || '127.0.0.1';
export const PUBLIC_URL = (process.env.PUBLIC_URL || '').trim().replace(/\/+$/, '');

// Everything the server saves lives in DATA_DIR, on this computer's disk.
export const DIRS = {
  uploads: path.join(DATA_DIR, 'uploads'), // photos & videos: uploads/<chatId>/<id>.<ext>
  avatars: path.join(DATA_DIR, 'avatars'), // profile photos: avatars/<userId>.jpg
  notes: path.join(DATA_DIR, 'notes'), // old private notes (feature removed; files are deleted with the account)
  profiles: path.join(DATA_DIR, 'profiles'), // "About me" text: profiles/<userId>.json
  tmp: path.join(DATA_DIR, 'tmp'), // uploads in progress
  backgrounds: path.join(DATA_DIR, 'backgrounds'), // own chat background photos: backgrounds/<userId>.jpg
  admin: path.join(DATA_DIR, 'admin'), // admin center: email templates, automatic email settings, email log
};
for (const dir of [DATA_DIR, ...Object.values(DIRS)]) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });

// Secret for signing login tokens. Generated once and saved if not provided.
function loadJwtSecret() {
  const fromEnv = (process.env.JWT_SECRET || '').trim();
  if (fromEnv) {
    if (fromEnv.length < 32) throw new Error('JWT_SECRET must be at least 32 characters');
    return fromEnv;
  }
  const file = path.join(DATA_DIR, 'jwt-secret.key');
  if (fs.existsSync(file)) return fs.readFileSync(file, 'utf8').trim();
  const secret = crypto.randomBytes(48).toString('base64url');
  fs.writeFileSync(file, secret, { mode: 0o600 });
  return secret;
}
export const JWT_SECRET = loadJwtSecret();

// Outgoing email (password reset) over SMTP: Gmail, Brevo, Resend, Outlook... any provider works.
export const SMTP = {
  host: process.env.SMTP_HOST || '',
  port: Number(process.env.SMTP_PORT) || 465,
  user: process.env.SMTP_USER || '',
  pass: process.env.SMTP_PASS || '',
  from: process.env.MAIL_FROM || process.env.SMTP_USER || '',
};
export const SMTP_READY = Boolean(SMTP.host && SMTP.user && SMTP.pass);
// Or Brevo's email API (takes priority over SMTP when set).
export const BREVO_API_KEY = (process.env.BREVO_API_KEY || '').trim();
export const MAIL_FROM = (process.env.MAIL_FROM || '').trim();
export const MAIL_REPLY_TO = (process.env.MAIL_REPLY_TO || '').trim(); // optional: where replies go
export const MAIL_READY = SMTP_READY || Boolean(BREVO_API_KEY);

// Limits
export const ACCESS_TTL_SEC = 15 * 60; // JWT access token: 15 minutes
export const REFRESH_TTL_MS = 30 * 24 * 60 * 60 * 1000; // refresh token: 30 days (rotated on use)
export const REFRESH_GRACE_MS = 30_000; // two tabs refreshing at the same moment
export const RESET_TTL_SEC = 30 * 60; // password reset link: 30 minutes
export const JWT_ISSUER = 'vibe-messenger';
export const RESET_AUDIENCE = 'vibe-messenger-reset';
export const VERIFY_TTL_SEC = 24 * 60 * 60; // email verification / email change links: 24 hours
export const VERIFY_AUDIENCE = 'vibe-messenger-verify-email';
export const EMAIL_CHANGE_AUDIENCE = 'vibe-messenger-change-email';
export const ADMIN_PORT = Number(process.env.ADMIN_PORT) || 8788;
export const MAX_MESSAGE_LENGTH = 2000;
export const MAX_GROUP_NAME = 50;
export const MAX_GROUP_MEMBERS = 100;
export const PAGE_SIZE = 50;
export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
export const MAX_VIDEO_BYTES = 25 * 1024 * 1024;
export const MAX_DOC_BYTES = 25 * 1024 * 1024;
export const MAX_VOICE_BYTES = 10 * 1024 * 1024;
export const MAX_VOICE_SECONDS = 5 * 60;
export const MAX_BACKGROUND_BYTES = 1.5 * 1024 * 1024;
export const USERNAME_CHANGE_DAYS = 30;
export const AVATAR_SIZE = 125;
export const MAX_AVATAR_BYTES = 200 * 1024;
export const MAX_PINNED = 10; // pinned chats per user
export const MAX_ABOUT = 300; // characters in "About me"
export const MEDIA_MARK = '[[vm-media]]';
export const USERNAME_RE = /^[a-zA-Z0-9_]{3,20}$/;
export const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

// Rate limits: [max events, window in ms]
export const LIMITS = {
  loginPerAccount: [5, 15 * 60 * 1000],
  loginPerIp: [30, 15 * 60 * 1000],
  registerPerIp: [5, 60 * 60 * 1000],
  passwordCheck: [5, 15 * 60 * 1000],
  forgotPerIp: [5, 60 * 60 * 1000],
  forgotPerEmail: [3, 60 * 60 * 1000],
  friendRequests: [30, 60 * 60 * 1000],
  messages: [20, 10 * 1000],
  uploads: [120, 60 * 60 * 1000],
  avatars: [20, 60 * 60 * 1000],
};
