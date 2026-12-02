// Sends the password-reset email.
// Uses Brevo's API if BREVO_API_KEY is set, otherwise any SMTP provider (SMTP_* in .env).
import nodemailer from 'nodemailer';
import { SMTP, SMTP_READY, BREVO_API_KEY, MAIL_FROM } from './config.js';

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

export async function sendResetEmail(user, link) {
  const subject = 'Reset your Vibe Messenger password';
  const text = `Hi ${user.username},\n\nSomeone (hopefully you) asked to reset your Vibe Messenger password.\nOpen this link within 30 minutes to choose a new one:\n\n${link}\n\nIf it wasn't you, just ignore this email. Your password stays the same.`;
  const html = `<div style="font-family:system-ui,sans-serif;max-width:480px;margin:auto;color:#0b1f4b">
      <h2 style="color:#13306e">Reset your password</h2>
      <p>Hi <b>${user.username}</b>,</p>
      <p>Someone (hopefully you) asked to reset your Vibe Messenger password. This link works for 30 minutes and only once.</p>
      <p><a href="${link}" style="display:inline-block;background:#13306e;color:#fff;padding:12px 20px;border-radius:10px;text-decoration:none;font-weight:600">Choose a new password</a></p>
      <p style="color:#5d6c8c;font-size:13px">If it wasn't you, just ignore this email. Your password stays the same.</p></div>`;

  if (BREVO_API_KEY) {
    if (!sender) await verifyMailer();
    if (!sender) throw new Error('No verified Brevo sender');
    await brevo('/smtp/email', {
      method: 'POST',
      body: JSON.stringify({
        sender,
        to: [{ email: user.email, name: user.username }],
        subject,
        textContent: text,
        htmlContent: html,
      }),
    });
    return;
  }
  await smtp.sendMail({ from: SMTP.from, to: user.email, subject, text, html });
}
