// Sends every email the app sends: password reset, email verification, email change, welcome, admin messages.
// Uses Brevo's API if BREVO_API_KEY is set, otherwise any SMTP provider (SMTP_* in .env).
import nodemailer from 'nodemailer';
import { SMTP, SMTP_READY, BREVO_API_KEY, MAIL_FROM, MAIL_REPLY_TO } from './config.js';

const BREVO = 'https://api.brevo.com/v3';

// "Vibe Messenger <me@example.com>" -> { name, email }
function parseAddress(text) {
  const m = /^\s*(?:"?([^"<]*?)"?\s*)?<([^>]+)>\s*$/.exec(text || '');
  if (m) return { name: m[1]?.trim() || 'Vibe Messenger', email: m[2].trim() };
  return text ? { name: 'Vibe Messenger', email: text.trim() } : null;
}

let sender = parseAddress(MAIL_FROM);

const smtp = !BREVO_API_KEY && SMTP_READY
  ? nodemailer.createTransport({
      host: SMTP.host,
      port: SMTP.port,
      secure: SMTP.port === 465, // 465 = TLS from the start, 587 = STARTTLS
      requireTLS: SMTP.port !== 465,
      auth: { user: SMTP.user, pass: SMTP.pass },
    })
  : null;

export const mailProvider = BREVO_API_KEY ? 'Brevo' : smtp ? `SMTP (${SMTP.host})` : null;

async function brevo(path, init = {}) {
  const res = await fetch(BREVO + path, {
    ...init,
    headers: { 'api-key': BREVO_API_KEY, accept: 'application/json', 'content-type': 'application/json', ...init.headers },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.message || `Brevo error ${res.status}`);
    err.code = data.code;
    throw err;
  }
  return data;
}

// Called at startup: checks the login and the sender address. Returns true if email will work.
export async function verifyMailer() {
  try {
    if (smtp) {
      await smtp.verify();
      return true;
    }
    if (!BREVO_API_KEY) return false;
    await brevo('/account');
    const { senders = [] } = await brevo('/senders');
    const verified = senders.filter((s) => s.active);
    if (sender && !verified.some((s) => s.email.toLowerCase() === sender.email.toLowerCase())) {
      console.error(`⚠  ${sender.email} is not a verified sender in Brevo (Senders, Domains & Dedicated IPs → Senders).`);
      return false;
    }
    if (!sender) {
      if (!verified.length) {
        console.error('⚠  Brevo has no verified sender yet. Add one under Senders, Domains & Dedicated IPs → Senders.');
        return false;
      }
      sender = { name: 'Vibe Messenger', email: verified[0].email };
      console.log(`   Sending emails from ${sender.email} (set MAIL_FROM in .env to choose another)`);
    }
    return true;
  } catch (err) {
    if (/unrecognised IP/i.test(err.message))
      console.error(`⚠  Brevo blocked this computer's IP address. Allow it at https://app.brevo.com/security/authorised_ips`);
    else console.error(`⚠  Email login failed (${err.message}). Check the email settings in .env.`);
    return false;
  }
}

export const escapeHtml = (text) =>
  String(text).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

// One look for every email. bodyHtml must already be safe HTML.
function layout(title, bodyHtml, footer = '') {
  return `<div style="font-family:system-ui,-apple-system,Segoe UI,sans-serif;max-width:520px;margin:auto;color:#0b1f4b;line-height:1.5">
  <div style="background:#13306e;color:#fff;padding:16px 22px;border-radius:14px 14px 0 0;font-weight:700;font-size:17px">💬 Vibe Messenger</div>
  <div style="border:1px solid #dfe5f1;border-top:none;border-radius:0 0 14px 14px;padding:22px">
    <h2 style="margin:0 0 14px;color:#13306e;font-size:20px">${title}</h2>
    ${bodyHtml}
    ${footer ? `<p style="color:#5d6c8c;font-size:12px;margin-top:24px;border-top:1px solid #eef1f7;padding-top:12px">${footer}</p>` : ''}
  </div></div>`;
}
const button = (link, label) =>
  `<p style="margin:20px 0"><a href="${escapeHtml(link)}" style="display:inline-block;background:#13306e;color:#fff;padding:12px 20px;border-radius:10px;text-decoration:none;font-weight:600">${label}</a></p>`;

/** Low-level send. to = { email, name } */
export async function sendEmail({ to, subject, text, html }) {
  if (BREVO_API_KEY) {
    if (!sender) await verifyMailer();
    if (!sender) throw new Error('No verified Brevo sender');
    const replyTo = parseAddress(MAIL_REPLY_TO);
    await brevo('/smtp/email', {
      method: 'POST',
      body: JSON.stringify({
        sender,
        ...(replyTo ? { replyTo } : {}),
        to: [{ email: to.email, ...(to.name ? { name: to.name } : {}) }],
        subject,
        textContent: text,
        htmlContent: html,
      }),
    });
    return;
  }
  if (!smtp) throw new Error("Email isn't set up on this server");
  await smtp.sendMail({ from: SMTP.from, replyTo: MAIL_REPLY_TO || undefined, to: to.email, subject, text, html });
}

export function sendResetEmail(user, link) {
  const name = escapeHtml(user.username);
  return sendEmail({
    to: { email: user.email, name: user.username },
    subject: 'Reset your Vibe Messenger password',
    text: `Hi ${user.username},\n\nSomeone (hopefully you) asked to reset your Vibe Messenger password.\nOpen this link within 30 minutes to choose a new one:\n\n${link}\n\nIf it wasn't you, just ignore this email. Your password stays the same.`,
    html: layout('Reset your password', `<p>Hi <b>${name}</b>,</p>
      <p>Someone (hopefully you) asked to reset your Vibe Messenger password. This link works for 30 minutes and only once.</p>
      ${button(link, 'Choose a new password')}`, "If it wasn't you, just ignore this email. Your password stays the same."),
  });
}

export function sendVerifyEmail(user, link) {
  const name = escapeHtml(user.username);
  return sendEmail({
    to: { email: user.email, name: user.username },
    subject: 'Confirm your email for Vibe Messenger',
    text: `Hi ${user.username},\n\nWelcome to Vibe Messenger! Confirm your email address by opening this link (it works for 24 hours):\n\n${link}\n\nIf you didn't sign up, just ignore this email.`,
    html: layout('Confirm your email', `<p>Hi <b>${name}</b>, welcome to Vibe Messenger! 👋</p>
      <p>Please confirm that this is your email address. The link works for 24 hours.</p>
      ${button(link, 'Confirm my email')}`, "If you didn't sign up for Vibe Messenger, just ignore this email."),
  });
}

export function sendEmailChangeVerify(user, newEmail, link) {
  const name = escapeHtml(user.username);
  return sendEmail({
    to: { email: newEmail, name: user.username },
    subject: 'Confirm your new email for Vibe Messenger',
    text: `Hi ${user.username},\n\nYou asked to change your Vibe Messenger email to this address. Confirm it by opening this link (it works for 24 hours):\n\n${link}\n\nIf it wasn't you, ignore this email and nothing will change.`,
    html: layout('Confirm your new email', `<p>Hi <b>${name}</b>,</p>
      <p>You asked to use <b>${escapeHtml(newEmail)}</b> for your Vibe Messenger account. Your email changes once you confirm it. The link works for 24 hours.</p>
      ${button(link, 'Confirm new email')}`, "If it wasn't you, ignore this email and nothing will change."),
  });
}

export function sendEmailChangedNotice(user, oldEmail, newEmail) {
  const name = escapeHtml(user.username);
  return sendEmail({
    to: { email: oldEmail, name: user.username },
    subject: 'Your Vibe Messenger email was changed',
    text: `Hi ${user.username},\n\nThe email address of your Vibe Messenger account was changed from ${oldEmail} to ${newEmail}.\nIf this wasn't you, reply to this email or contact the admin right away.`,
    html: layout('Your email was changed', `<p>Hi <b>${name}</b>,</p>
      <p>The email address of your Vibe Messenger account was changed from <b>${escapeHtml(oldEmail)}</b> to <b>${escapeHtml(newEmail)}</b>.</p>`,
      "If this wasn't you, contact the admin right away."),
  });
}

// Admin / automatic emails written as templates. {username} {email} {link} are filled in.
// The template body is plain text: it is escaped, links become clickable, blank lines become paragraphs.
export function fillTemplate(template, vars) {
  return String(template).replace(/\{(username|email|link|app)\}/g, (_, k) => vars[k] ?? '');
}
export function sendTemplateEmail(user, { subject, body }, vars = {}) {
  const all = { username: user.username, email: user.email, app: 'Vibe Messenger', ...vars };
  const text = fillTemplate(body, all);
  const title = escapeHtml(fillTemplate(subject, all));
  const html = text
    .split(/\n{2,}/)
    .map((para) => `<p>${escapeHtml(para).replace(/\n/g, '<br>').replace(/https?:\/\/[^\s<]+/g, (u) => `<a href="${u}" style="color:#13306e">${u}</a>`)}</p>`)
    .join('\n');
  // The "Do you enjoy the app?" email gets a button to the review page.
  const rate = vars.reviewLink ? button(vars.reviewLink, '⭐ Rate Vibe Messenger') : '';
  const rateText = vars.reviewLink ? `\n\nRate Vibe Messenger: ${vars.reviewLink}` : '';
  return sendEmail({
    to: { email: user.email, name: user.username },
    subject: fillTemplate(subject, all),
    text: `${text}${rateText}\n\n--\nYou get this because you have a Vibe Messenger account. You can turn these emails off in Settings.`,
    html: layout(title, html + rate, 'You get this because you have a Vibe Messenger account. You can turn these emails off in Settings.'),
  });
}
