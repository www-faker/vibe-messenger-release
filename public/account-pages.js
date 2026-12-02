// Script for the separate pages: /reset-password and /change-password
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

/* ========================= /reset-password ========================= */
function resetPage() {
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
        $('#page-subtitle').textContent = 'All set!';
      } catch (err) {
        errEl.textContent = err.message;
        if (err.status === 400 && /link/i.test(err.message)) {
          // Expired or used link: offer a fresh one.
          show('#request-form');
        }
      }
    });
  });
}

/* ======================== /change-password ========================= */
async function changePage() {
  // Make sure we're logged in (renewing the 15-minute login token if needed).
  let me = null;
  try {
    me = (await post('/me')).user;
  } catch (err) {
    if (err.status === 401) {
      try {
        await fetch('/api/auth/refresh', { method: 'POST', credentials: 'same-origin' }).then((r) => {
          if (!r.ok) throw new Error();
        });
        me = (await post('/me')).user;
      } catch {
        /* not logged in */
      }
    }
  }
  if (!me) {
    $('#page-subtitle').textContent = 'Not logged in';
    show('#need-login');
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
