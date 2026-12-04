// Email templates, the email log, and the automatic emails (welcome + feedback after N days).
// Everything is stored as JSON in data/admin/.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { DIRS, MAIL_READY } from './config.js';
import { q } from './db.js';
import { writeFileAtomic, withLock } from './files.js';
import { getState, updateState } from './user-state.js';
import { fillTemplate, sendTemplateEmail } from './mailer.js';
import { reviewLink } from './reviews.js';

const TEMPLATES = path.join(DIRS.admin, 'templates.json');
const SETTINGS = path.join(DIRS.admin, 'settings.json');
const LOG = path.join(DIRS.admin, 'email-log.json');

const DEFAULT_TEMPLATES = [
  {
    id: 'welcome',
    name: 'Welcome',
    subject: 'Welcome to Vibe Messenger, {username}! 🎉',
    body: 'Hi {username},\n\nThanks for joining Vibe Messenger! Your email is confirmed and your account is ready.\n\nAdd your friends by their username, start a group chat, and set a profile photo in Settings.\n\nHave fun chatting!\nThe Vibe Messenger team',
  },
  {
    id: 'feedback',
    name: 'Do you enjoy the app?',
    subject: 'Hey {username}, do you enjoy Vibe Messenger?',
    body: "Hi {username},\n\nYou've been using Vibe Messenger for a few days now. Do you enjoy the app?\n\nTap the button below to give it 1 to 5 stars and tell us what you like and what we could do better. It takes 30 seconds.\n\nThanks!\nThe Vibe Messenger team",
  },
];
const DEFAULT_SETTINGS = {
  welcome: { enabled: true, templateId: 'welcome' },
  feedback: { enabled: false, days: 3, templateId: 'feedback' },
};

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return structuredClone(fallback);
  }
}

/* ----------------------------- templates ----------------------------- */
export const listTemplates = () => readJson(TEMPLATES, DEFAULT_TEMPLATES);
export const getTemplate = (id) => listTemplates().find((t) => t.id === id) || null;

export function saveTemplate({ id, name, subject, body }) {
  name = String(name || '').trim().slice(0, 80);
  subject = String(subject || '').trim().slice(0, 200);
  body = String(body || '').replace(/\r\n?/g, '\n').trim().slice(0, 10_000);
  if (!name || !subject || !body) throw Object.assign(new Error('Name, subject and text are all needed'), { status: 400 });
  return withLock('admin:templates', async () => {
    const list = listTemplates();
    const existing = id && list.find((t) => t.id === id);
    const t = existing ? Object.assign(existing, { name, subject, body, updatedAt: Date.now() })
      : { id: crypto.randomUUID().slice(0, 8), name, subject, body, createdAt: Date.now() };
    if (!existing) list.push(t);
    await writeFileAtomic(TEMPLATES, JSON.stringify(list, null, 2));
    return t;
  });
}

export function deleteTemplate(id) {
  return withLock('admin:templates', async () => {
    const used = Object.values(getSettings()).some((s) => s.templateId === id);
    if (used) throw Object.assign(new Error('This template is used by an automatic email. Pick another template there first.'), { status: 400 });
    await writeFileAtomic(TEMPLATES, JSON.stringify(listTemplates().filter((t) => t.id !== id), null, 2));
  });
}

/* ------------------------------ settings ------------------------------ */
export const getSettings = () => {
  const s = readJson(SETTINGS, DEFAULT_SETTINGS);
  return { welcome: { ...DEFAULT_SETTINGS.welcome, ...s.welcome }, feedback: { ...DEFAULT_SETTINGS.feedback, ...s.feedback } };
};
export async function saveSettings(patch) {
  const cur = getSettings();
  const next = {
    welcome: { ...cur.welcome, ...(patch.welcome || {}) },
    feedback: { ...cur.feedback, ...(patch.feedback || {}) },
  };
  next.welcome.enabled = !!next.welcome.enabled;
  next.feedback.enabled = !!next.feedback.enabled;
  next.feedback.days = Math.min(365, Math.max(1, Math.round(Number(next.feedback.days) || 3)));
  for (const k of ['welcome', 'feedback'])
    if (!getTemplate(next[k].templateId)) throw Object.assign(new Error('Pick a template that exists'), { status: 400 });
  await withLock('admin:settings', () => writeFileAtomic(SETTINGS, JSON.stringify(next, null, 2)));
  return next;
}

/* -------------------------------- log -------------------------------- */
export const readLog = () => readJson(LOG, []);
function log(entry) {
  return withLock('admin:log', async () => {
    const list = readLog();
    list.unshift({ at: Date.now(), ...entry });
    await writeFileAtomic(LOG, JSON.stringify(list.slice(0, 1000)));
  });
}

/* ------------------------------- sending ------------------------------- */
const userRow = (id) => q('SELECT id, username, email, created_at FROM users WHERE id = ?').get(id);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Sends a template to one user and logs it. Returns { ok, error }. */
export async function sendTemplateTo(userId, template, kind = 'manual') {
  const user = userRow(userId);
  if (!user) return { ok: false, error: 'User not found' };
  const subject = fillTemplate(template.subject, { username: user.username, email: user.email, app: 'Vibe Messenger' });
  try {
    if (!MAIL_READY) throw new Error("Email isn't set up on this server");
    // The feedback template (whatever the admin picked for it) always carries the review button.
    const isFeedback = kind === 'feedback' || template.id === getSettings().feedback.templateId;
    await sendTemplateEmail(user, template, isFeedback ? { reviewLink: reviewLink(user.id) } : {});
    await log({ kind, userId: user.id, username: user.username, email: user.email, subject, ok: true });
    return { ok: true };
  } catch (err) {
    await log({ kind, userId: user.id, username: user.username, email: user.email, subject, ok: false, error: err.message });
    return { ok: false, error: err.message };
  }
}

/** Sends to many users, one by one (gentle on the email provider). */
export async function sendTemplateToMany(userIds, template, { skipOptedOut = true } = {}) {
  const results = { sent: 0, failed: 0, skipped: 0, errors: [] };
  for (const id of userIds) {
    const st = getState(id);
    if (st.banned || !st.emailVerified || (skipOptedOut && st.emailOptOut)) {
      results.skipped++;
      continue;
    }
    const r = await sendTemplateTo(id, template, 'manual');
    if (r.ok) results.sent++;
    else {
      results.failed++;
      if (results.errors.length < 5) results.errors.push(r.error);
    }
    await sleep(250);
  }
  return results;
}

/* ---------------------------- automatic ---------------------------- */
// Called when a user confirms their email for the first time.
export async function onEmailVerified(userId) {
  const { welcome } = getSettings();
  const st = getState(userId);
  if (!welcome.enabled || !MAIL_READY || st.welcomeSentAt || st.banned) return;
  const t = getTemplate(welcome.templateId);
  if (!t) return;
  await updateState(userId, { welcomeSentAt: Date.now() }); // mark first: never send twice
  sendTemplateTo(userId, t, 'welcome').catch(() => {});
}

// "Do you enjoy the app?" N days after sign-up, once per user. Max 20 per run (Brevo free = 300/day).
let running = false;
export async function runFeedbackEmails() {
  const { feedback } = getSettings();
  if (!feedback.enabled || running || !MAIL_READY) return { sent: 0 };
  const t = getTemplate(feedback.templateId);
  if (!t) return { sent: 0 };
  running = true;
  let sent = 0;
  try {
    const cutoff = Date.now() - feedback.days * 24 * 60 * 60 * 1000;
    for (const u of q('SELECT id FROM users WHERE created_at <= ? ORDER BY created_at').all(cutoff)) {
      if (sent >= 20) break;
      const st = getState(u.id);
      if (st.feedbackSentAt || !st.emailVerified || st.banned || st.emailOptOut) continue;
      await updateState(u.id, { feedbackSentAt: Date.now() });
      if ((await sendTemplateTo(u.id, t, 'feedback')).ok) sent++;
      await sleep(250);
    }
  } finally {
    running = false;
  }
  return { sent };
}

export function startAutoEmails() {
  fs.mkdirSync(DIRS.admin, { recursive: true, mode: 0o700 });
  setTimeout(() => runFeedbackEmails().catch((e) => console.error('feedback emails:', e.message)), 30_000).unref();
  setInterval(() => runFeedbackEmails().catch((e) => console.error('feedback emails:', e.message)), 10 * 60 * 1000).unref();
}
