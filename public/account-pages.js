// Script for the separate pages: /reset-password, /change-password and /verify-email
'use strict';

const $ = (sel) => document.querySelector(sel);
const show = (sel, visible = true) => $(sel).classList.toggle('hidden', !visible);
const passwordOk = (pw) => pw.length >= 8 && /[a-zA-Z]/.test(pw) && /[0-9]/.test(pw);

async function post(path, body) {
  const res = await fetch('/api' + path, {
    method: body ? 'POST' : 'GET',
    headers: body ? { 'Content-Type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
    credentials: 'same-origin',
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.error || `Something went wrong (${res.status})`);
    err.status = res.status;
    throw err;
  }
  return data;
}

// "Show passwords" checkbox (same on both pages). The theme button is handled by /theme.js.
document.querySelectorAll('[data-show-passwords]').forEach((box) =>
  box.addEventListener('change', () => {
    box.closest('form').querySelectorAll('input[type=password], input[data-was-password]').forEach((input) => {
      input.dataset.wasPassword = '1';
      input.type = box.checked ? 'text' : 'password';
    });
  }),
);

async function withButton(form, fn) {
  const btn = form.querySelector('button[type=submit]');
  btn.disabled = true;
  try {
    await fn();
  } finally {
    btn.disabled = false;
  }
}

// Who is logged in (renews the 15-minute login token if needed). null = not logged in.
async function whoAmI() {
  try {
    return (await post('/me')).user;
  } catch (err) {
    if (err.status === 403) return { blocked: true }; // logged in, but unverified or banned
    if (err.status !== 401) return null;
  }
  try {
    const r = await fetch('/api/auth/refresh', { method: 'POST', credentials: 'same-origin' });
    if (!r.ok) return null;
    return (await post('/me')).user;
  } catch {
    return null;
  }
}

// The bottom link says "Back to chats" when you're logged in, "Back to log in" when you're not.
function labelBackLink(loggedIn) {
  const link = $('#back-link');
  if (link) link.textContent = loggedIn ? '← Back to chats' : '← Back to log in';
}

/* ========================= /verify-email ========================= */
async function verifyPage() {
  const m = location.hash.match(/^#token=([\w.-]+)$/);
  const token = m ? m[1] : null;
  if (token) history.replaceState(null, '', location.pathname);
  const done = (icon, title, text, hint = '') => {
    $('#verify-icon').textContent = icon;
    $('#verify-title').textContent = title;
    $('#verify-text').textContent = text;
    $('#verify-hint').textContent = hint;
  };
  if (!token) {
    done('🤔', 'No link found', 'Open the link from the email we sent you (the whole link).');
  } else {
    try {
      const r = await post('/auth/verify-email', { token });
      if (r.kind === 'change') done('✅', 'Email changed', `Your email is now ${r.email}.`, 'We told your old email address about the change.');
      else done('✅', 'Email confirmed', `Thanks, ${r.username}! You can use Vibe Messenger now.`);
      show('#verify-open');
      show('#back-link', false); // the big button already goes back
    } catch (err) {
      done('⚠️', "That didn't work", err.message, 'You can ask for a new link in the app (log in and press "Send the email again").');
    }
  }
  const me = await whoAmI();
  labelBackLink(!!me);
  if (me) $('#verify-open').textContent = 'Back to chats';
}

/* ========================= /reset-password ========================= */
function resetPage() {
  whoAmI().then((me) => labelBackLink(!!me));
  // Opened from the email? The token is in the #part of the link (never sent to any server).
  const m = location.hash.match(/^#token=([\w.-]+)$/);
  const token = m ? m[1] : null;
  if (token) history.replaceState(null, '', location.pathname); // hide it from the address bar & history

  if (token) {
    show('#request-form', false);
    show('#newpass-form');
    $('#page-subtitle').textContent = 'Almost done: pick a new password.';
    $('#newpass-form').password.focus();
  }

  // Step 1: request a link
  $('#request-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const form = e.target;
    const errEl = $('#request-error');
    errEl.textContent = '';
    const email = form.email.value.trim();
    if (!email) return (errEl.textContent = 'Enter your email');
    withButton(form, async () => {
      try {
        const res = await post('/auth/forgot', { email });
        $('#request-done-text').textContent = res.message;
        show('#request-form', false);
        show('#request-done');
      } catch (err) {
        errEl.textContent = err.message;
      }
    });
  });
  $('#request-again').addEventListener('click', () => {
    show('#request-done', false);
    show('#request-form');
    $('#request-form').email.focus();
  });

  // Step 2: set the new password
  $('#newpass-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const form = e.target;
    const errEl = $('#newpass-error');
    errEl.textContent = '';
    const password = form.password.value;
    if (!passwordOk(password)) return (errEl.textContent = 'Your password needs at least 8 characters, a letter and a number (spaces and symbols are allowed)');
    if (password !== form.confirm.value) return (errEl.textContent = "Passwords don't match");
    withButton(form, async () => {
      try {
        await post('/auth/reset', { token, password });
        form.reset();
        show('#newpass-form', false);
        show('#newpass-done');
        show('#back-link', false); // the big button already goes back
        $('#page-subtitle').textContent = 'All set!';
      } catch (err) {
        errEl.textContent = err.message;
        if (err.status === 400 && /link/i.test(err.message)) {
          // Expired or used link: offer a fresh one instead of the password form.
          $('#request-error').textContent = err.message;
          $('#page-subtitle').textContent = "Let's send you a new link.";
          show('#newpass-form', false);
          show('#request-form');
        }
      }
    });
  });
}

/* ======================== /change-password ========================= */
async function changePage() {
  const me = await whoAmI();
  labelBackLink(!!me);
  if (!me || me.blocked) {
    $('#page-subtitle').textContent = me ? 'Confirm your email in the app first' : 'Not logged in';
    show('#need-login');
    show('#back-link', false); // the "Log in" button already goes there
    return;
  }
  $('#page-subtitle').textContent = `Logged in as ${me.username}`;
  show('#change-form');
  $('#change-form').current.focus();

  const dialog = $('#confirm-dialog');
  $('#change-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const form = e.target;
    const errEl = $('#change-error');
    errEl.textContent = '';
    const current = form.current.value;
    const next = form.next.value;
    if (!current) return (errEl.textContent = 'Enter your current password');
    if (!passwordOk(next)) return (errEl.textContent = 'Your new password needs at least 8 characters, a letter and a number (spaces and symbols are allowed)');
    if (next !== form.confirm.value) return (errEl.textContent = "New passwords don't match");
    if (next === current) return (errEl.textContent = 'Your new password must be different from the old one');

    // "Are you sure? (Change password)"
    dialog.returnValue = '';
    dialog.showModal();
    dialog.addEventListener(
      'close',
      () => {
        if (dialog.returnValue !== 'ok') return;
        withButton(form, async () => {
          try {
            await post('/me/password', { currentPassword: current, newPassword: next });
            form.reset();
            show('#change-form', false);
            show('#change-done');
            show('#back-link', false); // the big "Back to chats" button is enough
          } catch (err) {
            errEl.textContent = err.status === 401 ? 'Your login expired. Please log in again.' : err.message;
          }
        });
      },
      { once: true },
    );
  });
}

if (document.body.dataset.page === 'reset') resetPage();
if (document.body.dataset.page === 'change') changePage();
if (document.body.dataset.page === 'verify') verifyPage();
