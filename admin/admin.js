// Admin center (runs only on this PC). Plain JavaScript, no build step.
'use strict';

const $ = (s, root = document) => root.querySelector(s);
const $$ = (s, root = document) => [...root.querySelectorAll(s)];
function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v == null || v === false) continue;
    if (k === 'class') node.className = v;
    else if (k === 'text') node.textContent = v;
    else if (k === 'style') node.style.cssText = v; // via CSSOM: allowed by the strict security policy
    else if (k === 'checked' || k === 'selected' || k === 'value') node[k] = v;
    else if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
    else node.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat()) if (c != null && c !== false) node.append(c);
  return node;
}

async function api(path, { method = 'GET', body } = {}) {
  const res = await fetch('/api' + path, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
    credentials: 'same-origin',
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && path !== '/login') {
    showLogin();
    throw new Error(data.error || 'Please log in');
  }
  if (!res.ok) throw new Error(data.error || `Error ${res.status}`);
  return data;
}

let toastTimer;
function toast(msg, isError = false) {
  const t = $('#toast');
  t.textContent = msg;
  t.classList.toggle('err', isError);
  t.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.add('hidden'), isError ? 6000 : 3500);
}

const fmtDate = (t) => (t ? new Date(t).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }) : '—');
const fmtDay = (t) => (t ? new Date(t).toLocaleDateString(undefined, { dateStyle: 'medium' }) : '—');
function ago(t) {
  if (!t) return 'never';
  const s = (Date.now() - t) / 1000;
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  if (s < 30 * 86400) return `${Math.floor(s / 86400)} days ago`;
  return fmtDay(t);
}
const fmtSize = (b) => (b < 1024 ? `${b} B` : b < 1048576 ? `${(b / 1024).toFixed(1)} KB` : `${(b / 1048576).toFixed(1)} MB`);
function colorFor(name) {
  let h = 0;
  for (const ch of name || '?') h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return `hsl(${h % 360}, 58%, 42%)`;
}
function avatar(u, big = false) {
  const node = el('div', { class: `avatar${big ? ' big' : ''}`, text: (u.username || '?')[0].toUpperCase() });
  node.style.background = colorFor(u.username);
  if (u.hasAvatar) node.replaceChildren(el('img', { src: `/api/users/${u.id}/avatar?t=${Date.now()}`, alt: '' }));
  return node;
}
const badge = (text, kind) => el('span', { class: `badge ${kind}`, text });

/* ------------------------------ dialog ------------------------------ */
// modal({ title, body: [nodes], ok: 'Save', danger, run: async (form) => {} })
function modal({ title, body = [], ok = 'OK', danger = false, cancel = 'Cancel', run }) {
  const dlg = $('#modal');
  $('#modal-title').textContent = title;
  $('#modal-body').replaceChildren(...body);
  $('#modal-error').textContent = '';
  const okBtn = el('button', { type: 'submit', class: `btn ${danger ? 'danger' : 'primary'}`, text: ok });
  $('#modal-actions').replaceChildren(
    ...(cancel ? [el('button', { type: 'button', class: 'btn ghost', text: cancel, onclick: () => dlg.close() })] : []),
    okBtn,
  );
  $('#modal-form').onsubmit = async (e) => {
    e.preventDefault();
    if (!run) return dlg.close();
    okBtn.disabled = true;
    try {
      await run($('#modal-form'));
      dlg.close();
    } catch (err) {
      $('#modal-error').textContent = err.message;
    } finally {
      okBtn.disabled = false;
    }
  };
  dlg.showModal();
  setTimeout(() => $('#modal-body input, #modal-body textarea, #modal-body select')?.focus(), 30);
}
const confirmBox = (title, text, ok, run, danger = true) => modal({ title, body: [el('p', { text })], ok, danger, run });

/* ------------------------------ login ------------------------------ */
function showLogin() {
  $('#app-view').classList.add('hidden');
  $('#login-view').classList.remove('hidden');
  setTimeout(() => $('#login-form').username.focus(), 0);
}
$('#login-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = e.target;
  $('#login-error').textContent = '';
  try {
    const r = await api('/login', { method: 'POST', body: { username: f.username.value.trim(), password: f.password.value } });
    f.reset();
    startApp(r.username);
  } catch (err) {
    $('#login-error').textContent = err.message;
  }
});
$('#logout-btn').addEventListener('click', async () => {
  await api('/logout', { method: 'POST' }).catch(() => {});
  showLogin();
});

function startApp(name) {
  $('#admin-name').textContent = `Logged in as ${name}`;
  $('#login-view').classList.add('hidden');
  $('#app-view').classList.remove('hidden');
  route();
}

/* ------------------------------ router ------------------------------ */
window.addEventListener('hashchange', route);
async function route() {
  const [, page = 'dashboard', id] = location.hash.split('/');
  $$('[data-nav]').forEach((a) => a.classList.toggle('active', a.dataset.nav === page));
  const main = $('#main');
  main.replaceChildren(el('p', { class: 'muted', text: 'Loading…' }));
  try {
    if (page === 'users' && id) await userPage(main, Number(id));
    else if (page === 'users') await usersPage(main);
    else if (page === 'emails') await emailsPage(main, id);
    else if (page === 'files') await filesPage(main);
    else if (page === 'notices') await noticesPage(main);
    else if (page === 'experience') await experiencePage(main);
    else await dashboardPage(main);
  } catch (err) {
    main.replaceChildren(el('p', { class: 'error', text: err.message }));
  }
  window.scrollTo(0, 0);
}
const reload = () => route();

/* ----------------------------- dashboard ----------------------------- */
async function dashboardPage(main) {
  const s = await api('/stats');
  const stat = (n, l, cls = '') => el('div', { class: `stat ${cls}` }, el('div', { class: 'n', text: String(n) }), el('div', { class: 'l', text: l }));
  main.replaceChildren(
    el('div', { class: 'page-head' }, el('h2', { text: 'Dashboard' })),
    el('div', { class: 'grid stats' },
      stat(s.users, 'Users'),
      stat(s.verified, 'Email verified'),
      stat(s.users - s.verified, 'Not verified yet', s.users - s.verified ? 'warn' : ''),
      stat(s.banned, 'Banned', s.banned ? 'bad' : ''),
      stat(s.activeToday, 'Active in last 24 h'),
      stat(s.withApp, '📱 Have the phone app'),
      stat(s.newThisWeek, 'New this week'),
      stat(s.chats, 'Direct chats'),
      stat(s.groups, 'Groups'),
      stat(s.messages, 'Messages'),
      stat(s.messagesToday, 'Messages today'),
      stat(s.mediaFiles, `Photos & videos (${fmtSize(s.mediaBytes)})`),
      stat(s.emailsSent24h, 'Emails sent (24 h)'),
      stat(s.reviews.count ? `${s.reviews.average} ★` : '–', `App rating (${s.reviews.count} review${s.reviews.count === 1 ? '' : 's'})`),
    ),
    el('div', { class: 'card' },
      el('h3', { text: 'Email' }),
      el('p', {}, s.mail.ready ? badge(`${s.mail.provider}: set up`, 'ok') : badge('Not set up', 'bad'),
        s.emailsFailed24h ? el('span', {}, ' ', badge(`${s.emailsFailed24h} failed in 24 h`, 'bad')) : null),
      el('p', { class: 'muted', text: s.mail.publicUrl ? `Links in emails point to ${s.mail.publicUrl}` : 'PUBLIC_URL is not set: links in emails point to this PC only.' }),
    ),
    el('div', { class: 'card' },
      el('h3', { text: 'Storage' }),
      el('p', { class: 'muted', text: `Everything is saved in ${s.dataDir}` }),
    ),
  );
}

/* ------------------------------- users ------------------------------- */
let userFilter = 'all';
let userSearch = '';
async function usersPage(main) {
  const list = el('div', { class: 'table-wrap' });
  const search = el('input', { type: 'search', placeholder: 'Search username or email…', value: userSearch });
  const load = async () => {
    const { users } = await api(`/users?filter=${userFilter}&search=${encodeURIComponent(userSearch)}`);
    list.replaceChildren(
      users.length
        ? el('table', {},
            el('thead', {}, el('tr', {}, ...['User', 'Email', 'Status', 'App', 'Friends', 'Chats', 'Messages', 'Joined', 'Last seen'].map((h) => el('th', { text: h })))),
            el('tbody', {}, ...users.map((u) =>
              el('tr', { class: 'click', onclick: () => (location.hash = `#/users/${u.id}`) },
                el('td', {}, el('div', { class: 'who' }, avatar(u), el('b', { text: u.username }))),
                el('td', { text: u.email }),
                el('td', {}, u.banned ? badge('Banned', 'bad') : u.verified ? badge('Verified', 'ok') : badge('Not verified', 'warn')),
                el('td', { title: u.phones ? `${u.phones} phone${u.phones === 1 ? '' : 's'} with the app` : 'No phone app', text: u.phones ? `📱${u.phones > 1 ? ` ×${u.phones}` : ''}` : '–' }),
                el('td', { class: 'num', text: String(u.friends) }),
                el('td', { class: 'num', text: String(u.chats) }),
                el('td', { class: 'num', text: String(u.messages) }),
                el('td', { text: fmtDay(u.createdAt) }),
                el('td', { text: ago(u.lastSeenAt) }),
              ))))
        : el('p', { class: 'muted', style: 'padding:16px', text: userSearch || userFilter !== 'all' ? 'Nobody matches.' : 'No users yet.' }),
    );
  };
  let t;
  search.addEventListener('input', () => {
    clearTimeout(t);
    t = setTimeout(() => {
      userSearch = search.value.trim();
      load();
    }, 200);
  });
  const tabs = el('div', { class: 'tabs' }, ...[['all', 'All'], ['verified', 'Verified'], ['unverified', 'Not verified'], ['banned', 'Banned'], ['app', '📱 Has the app'], ['noapp', 'No app']].map(([k, label]) =>
    el('button', { class: userFilter === k ? 'active' : '', text: label, onclick: (e) => {
      userFilter = k;
      $$('button', tabs).forEach((b) => b.classList.toggle('active', b === e.target));
      load();
    } })));
  main.replaceChildren(
    el('div', { class: 'page-head' }, el('h2', { text: 'Users' }), el('span', { class: 'spacer' }),
      el('button', { class: 'btn primary', text: '+ New user', onclick: newUserDialog })),
    el('div', { class: 'row', style: 'margin-bottom:12px' }, el('div', { style: 'flex:1;min-width:220px' }, search)),
    tabs, list,
  );
  await load();
}

function newUserDialog() {
  const verified = el('input', { type: 'checkbox', name: 'verified', checked: true });
  modal({
    title: 'Create a user',
    body: [
      el('label', {}, 'Username', el('input', { name: 'username', maxlength: 20, required: true })),
      el('p', { class: 'hint', text: '3–20 characters: English letters, numbers and _' }),
      el('label', {}, 'Email', el('input', { name: 'email', type: 'email', required: true })),
      el('label', {}, 'Password', el('input', { name: 'password', type: 'text', required: true, autocomplete: 'off' })),
      el('p', { class: 'hint', text: 'At least 8 characters with a letter and a number. Tell the user, they can change it in Settings.' }),
      el('label', { class: 'check' }, verified, 'Email already verified (skip the confirmation email)'),
    ],
    ok: 'Create user',
    run: async (f) => {
      const { user } = await api('/users', { method: 'POST', body: { username: f.username.value, email: f.email.value, password: f.password.value, verified: verified.checked, sendVerification: !verified.checked } });
      toast(`User ${user.username} created`);
      location.hash = `#/users/${user.id}`;
    },
  });
}

/* ---------------------------- user detail ---------------------------- */
async function userPage(main, id) {
  const d = await api(`/users/${id}`);
  const u = d.user;
  const act = (label, fn, cls = 'ghost') => el('button', { class: `btn ${cls} small`, text: label, onclick: fn });
  const post = (path, body, msg) => async () => {
    const r = await api(`/users/${id}${path}`, { method: 'POST', body: body || {} });
    toast(r.message || msg || 'Done');
    reload();
  };

  const actions = el('div', { class: 'actions' },
    u.banned
      ? act('✓ Unban', () => confirmBox('Unban user?', `${u.username} will be able to log in again.`, 'Unban', post('/unban', null, 'User unbanned'), false), 'primary')
      : act('⛔ Ban', () => modal({
          title: `Ban ${u.username}?`,
          body: [el('p', { class: 'muted', text: 'They are logged out everywhere right away and cannot log in until you unban them.' }),
            el('label', {}, 'Reason (shown to the user)', el('input', { name: 'reason', maxlength: 300, placeholder: 'e.g. Spamming other users' }))],
          ok: 'Ban user', danger: true,
          run: async (f) => post('/ban', { reason: f.reason.value }, 'User banned')(),
        }), 'danger'),
    act('🔑 Set password', () => modal({
      title: `New password for ${u.username}`,
      body: [el('label', {}, 'New password', el('input', { name: 'password', type: 'text', autocomplete: 'off', required: true })),
        el('p', { class: 'hint', text: 'At least 8 characters with a letter and a number. They are logged out everywhere.' })],
      ok: 'Set password',
      run: async (f) => post('/password', { password: f.password.value })(),
    })),
    act('✉️ Send password-reset email', () => confirmBox('Send password-reset email?', `${u.email} gets a link to choose a new password (valid 30 minutes).`, 'Send', post('/send-reset'), false)),
    act('📧 Change email', () => {
      const verified = el('input', { type: 'checkbox', name: 'verified' });
      modal({
        title: `Change email of ${u.username}`,
        body: [el('label', {}, 'New email', el('input', { name: 'email', type: 'email', value: u.email, required: true })),
          el('label', { class: 'check' }, verified, 'Mark the new email as verified (otherwise a confirmation email is sent)')],
        ok: 'Change email',
        run: async (f) => post('/email', { email: f.email.value, verified: verified.checked, sendVerification: !verified.checked }, 'Email changed')(),
      });
    }),
    u.verified
      ? act('Unverify email', () => confirmBox('Mark email as not verified?', 'The user has to confirm their email again before using the app.', 'Unverify', post('/unverify', null, 'Email marked as not verified')))
      : act('✓ Mark email verified', post('/verify', null, 'Email marked as verified')),
    !u.verified ? act('Resend verification email', post('/send-verification')) : null,
    act('✉️ Send an email', () => (location.hash = `#/emails/to-${u.id}`)),
    act('🔔 Send to phone', () => sendToPhone(u, d), d.devices.length ? 'ghost' : 'ghost disabled-look'),
    act('Log out everywhere', () => confirmBox('Log out everywhere?', `${u.username} is logged out on all devices (they can log in again).`, 'Log out', post('/logout', null, 'Logged out everywhere'), false)),
    u.hasAvatar ? act('Remove profile photo', () => confirmBox('Remove profile photo?', 'Their photo is replaced by their initial.', 'Remove', async () => {
      await api(`/users/${id}/avatar`, { method: 'DELETE' });
      toast('Photo removed');
      reload();
    })) : null,
    u.about ? act('Clear "About me"', () => confirmBox('Clear "About me"?', 'Their About me text is deleted.', 'Clear', post('/clear-about', null, 'About me cleared'))) : null,
    act('🗑 Delete user', () => modal({
      title: `Delete ${u.username}?`,
      body: [el('p', { text: 'This deletes the account, their direct chats, messages, photos and profile. Groups they are in keep going without them. This cannot be undone.' }),
        el('label', {}, `Type ${u.username} to confirm`, el('input', { name: 'confirm', autocomplete: 'off', required: true }))],
      ok: 'Delete forever', danger: true,
      run: async (f) => {
        await api(`/users/${id}/delete`, { method: 'POST', body: { confirm: f.confirm.value } });
        toast(`${u.username} was deleted`);
        location.hash = '#/users';
      },
    }), 'ghost danger-text'),
  );

  const userChip = (x) => el('a', { class: 'chip', href: `#/users/${x.id}`, text: x.username });
  main.replaceChildren(...[
    el('div', { class: 'page-head' }, el('a', { href: '#/users', text: '← All users' })),
    u.banned ? el('div', { class: 'ban-box' }, el('b', { text: '⛔ Banned ' }), el('span', { class: 'muted', text: fmtDate(u.banned.at) }),
      el('div', { text: u.banned.reason ? `Reason: ${u.banned.reason}` : 'No reason given' })) : null,
    el('div', { class: 'card' },
      el('div', { class: 'user-head' }, avatar(u, true),
        el('div', {}, el('h2', { text: u.username }), el('div', { class: 'muted', text: u.email }),
          el('div', { class: 'row', style: 'margin-top:6px' },
            u.verified ? badge('Email verified', 'ok') : badge('Email not verified', 'warn'),
            u.pendingEmail ? badge(`Changing email to ${u.pendingEmail}`, 'info') : null,
            u.emailOptOut ? badge('No feedback emails', 'info') : null))),
      el('div', { style: 'margin-top:16px' }, actions),
    ),
    el('div', { class: 'grid two' },
      el('div', { class: 'card' }, el('h3', { text: 'Account' }),
        el('dl', { class: 'facts' },
          ...[['User ID', String(u.id)], ['Joined', fmtDate(u.createdAt)], ['Last seen', `${ago(u.lastSeenAt)}${u.lastSeenAt ? ` (${fmtDate(u.lastSeenAt)})` : ''}`],
            ['Email verified', u.verified ? fmtDate(u.verifiedAt) : 'not yet'], ['Logged in on', `${u.sessions} device${u.sessions === 1 ? '' : 's'}`],
            ['Messages sent', String(d.stats.messages)], ['Photos & videos', `${d.stats.mediaFiles} (${fmtSize(d.stats.mediaBytes)})`],
            ['Welcome email', u.welcomeSentAt ? fmtDate(u.welcomeSentAt) : 'not sent'],
            ['Feedback email', u.feedbackSentAt ? fmtDate(u.feedbackSentAt) : 'not sent'],
            ['App review', d.review ? `${stars(d.review.rating)} ${d.review.text ? `“${d.review.text.slice(0, 120)}${d.review.text.length > 120 ? '…' : ''}”` : '(no comment)'}` : 'none yet'],
          ].flatMap(([k, v]) => [el('dt', { text: k }), el('dd', { text: v })]))),
      el('div', { class: 'card' }, el('h3', { text: 'About me' }),
        u.about ? el('p', { class: 'about', text: u.about }) : el('p', { class: 'muted', text: 'Nothing written yet.' }),
        el('h3', { text: `Friends (${d.friends.length})`, style: 'margin-top:16px' }),
        d.friends.length ? el('div', { class: 'chip-list' }, ...d.friends.map(userChip)) : el('p', { class: 'muted', text: 'No friends yet.' }),
        d.incoming.length ? el('div', {}, el('h3', { text: 'Friend requests received', style: 'margin-top:16px' }), el('div', { class: 'chip-list' }, ...d.incoming.map(userChip))) : null,
        d.outgoing.length ? el('div', {}, el('h3', { text: 'Friend requests sent', style: 'margin-top:16px' }), el('div', { class: 'chip-list' }, ...d.outgoing.map(userChip))) : null,
      ),
    ),
    phoneCard(d),
    el('div', { class: 'card' }, el('h3', { text: `Chats (${d.chats.length})` }),
      d.chats.length
        ? el('div', { class: 'table-wrap' }, el('table', {},
            el('thead', {}, el('tr', {}, ...['Chat', 'Type', 'Members', 'Their messages', 'All messages', 'Last activity'].map((h) => el('th', { text: h })))),
            el('tbody', {}, ...d.chats.map((c) => el('tr', {},
              el('td', {}, el('b', { text: c.name }), c.isAdmin ? el('span', {}, ' ', badge('Admin', 'info')) : null),
              el('td', { text: c.type }), el('td', { class: 'num', text: String(c.members) }),
              el('td', { class: 'num', text: String(c.myMessages) }), el('td', { class: 'num', text: String(c.totalMessages) }),
              el('td', { text: ago(c.lastAt) }))))))
        : el('p', { class: 'muted', text: 'No chats yet.' }),
      el('p', { class: 'hint', style: 'margin-top:10px', text: 'Message texts are private and are not shown here.' })),
    el('div', { class: 'card' }, el('h3', { text: 'Emails sent to this user' }),
      d.emails.length ? emailLogTable(d.emails, false) : el('p', { class: 'muted', text: 'None from the admin center yet.' })),
  ].filter(Boolean));
}

/* ----------------------------- phone app ----------------------------- */
function phoneCard(d) {
  const rows = d.devices.map((p) => el('tr', {},
    el('td', {}, el('b', { text: p.model || 'Android phone' }), p.android ? el('span', { class: 'muted', text: ` · Android ${p.android}` }) : null),
    el('td', {}, el('span', { text: p.version ? `v${p.version}` : 'unknown' }), ' ',
      p.stage ? badge('Stage app', 'info') : null, ' ',
      p.outdated ? badge(`Old: newest is ${p.latest}`, 'warn') : p.code ? badge('Up to date', 'ok') : null),
    el('td', {}, p.notifications === true ? badge('Allowed', 'ok') : p.notifications === false ? badge('Turned off', 'bad') : el('span', { class: 'muted', text: 'unknown' })),
    el('td', { text: p.lastSeenAt ? `${ago(p.lastSeenAt)}` : '–', title: p.lastSeenAt ? fmtDate(p.lastSeenAt) : '' }),
    el('td', { text: p.firstSeenAt ? fmtDay(p.firstSeenAt) : '–' })));
  return el('div', { class: 'card' },
    el('h3', { text: d.devices.length ? `📱 Phone app: yes (${d.devices.length} phone${d.devices.length === 1 ? '' : 's'})` : '📱 Phone app: no' }),
    d.devices.length
      ? el('div', { class: 'table-wrap' }, el('table', {},
          el('thead', {}, el('tr', {}, ...['Phone', 'App version', 'Notifications', 'Last opened', 'Since'].map((h) => el('th', { text: h })))),
          el('tbody', {}, ...rows)))
      : el('p', { class: 'muted', text: "They haven't opened the Android app (or it can't get notifications)." }),
    d.pushReady ? null : el('p', { class: 'hint', style: 'margin-top:10px', text: 'Phone notifications are off on this server (FIREBASE_SERVICE_ACCOUNT is not set), so the app info may be incomplete.' }));
}
function noticeFields() {
  const body = el('textarea', { name: 'body', rows: 4, maxlength: 500, required: true, placeholder: 'e.g. The messenger restarts tonight at 22:00 for an update.' });
  const count = el('span', { class: 'hint', text: '0 / 500' });
  body.addEventListener('input', () => (count.textContent = `${body.value.length} / 500`));
  return [
    el('label', {}, 'Title', el('input', { name: 'title', maxlength: 80, required: true, value: '📢 Vibe Messenger' })),
    el('label', {}, 'Message', body), count,
  ];
}
function sendToPhone(u, d) {
  if (!d.devices.length) return toast(`${u.username} doesn't have the phone app`, true);
  modal({
    title: `🔔 Send to ${u.username}'s phone`,
    body: [el('p', { class: 'muted', text: `A notification on their ${d.devices.length === 1 ? 'phone' : `${d.devices.length} phones`}. It is not a chat message.` }),
      ...noticeFields()],
    ok: 'Send',
    run: async (f) => {
      const r = await api(`/users/${u.id}/notify`, { method: 'POST', body: { title: f.title.value, body: f.body.value } });
      toast(r.message);
    },
  });
}
async function noticesPage(main) {
  const d = await api('/notices');
  const form = el('form', { class: 'stack' }, ...noticeFields(),
    el('div', { class: 'row' }, el('button', { class: 'btn primary', type: 'submit', text: `🔔 Send to all phones (${d.phones})`, disabled: !d.pushReady || !d.phones })));
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    confirmBox('Send to all phones?', `"${form.title.value}" goes to ${d.users} user${d.users === 1 ? '' : 's'} (${d.phones} phone${d.phones === 1 ? '' : 's'}) right now.`, 'Send to all', async () => {
      const r = await api('/notices', { method: 'POST', body: { title: form.title.value, body: form.body.value } });
      toast(r.message);
      reload();
    }, false);
  });
  const who = (n) => (n.to?.all ? 'Everyone' : n.to?.userId ? el('a', { href: `#/users/${n.to.userId}`, text: n.to.username }) : '?');
  main.replaceChildren(
    el('div', { class: 'page-head' }, el('h2', { text: 'Phone notifications' })),
    el('div', { class: 'card' },
      el('h3', { text: 'Send to everyone with the app' }),
      el('p', { class: 'muted', text: d.pushReady
        ? `${d.users} user${d.users === 1 ? '' : 's'} with the app on ${d.phones} phone${d.phones === 1 ? '' : 's'}. To send to one person, open them in Users → "🔔 Send to phone".`
        : 'Phone notifications are off on this server (FIREBASE_SERVICE_ACCOUNT is not set in .env).' }),
      form),
    el('div', { class: 'card' }, el('h3', { text: 'Sent' }),
      d.log.length
        ? el('div', { class: 'table-wrap' }, el('table', {},
            el('thead', {}, el('tr', {}, ...['When', 'To', 'Notification', 'Phones'].map((h) => el('th', { text: h })))),
            el('tbody', {}, ...d.log.map((n) => el('tr', {},
              el('td', { text: fmtDate(n.at) }), el('td', {}, who(n)),
              el('td', {}, el('b', { text: n.title }), el('div', { class: 'muted', text: n.body })),
              el('td', {}, `${n.sent} sent`, n.failed ? el('span', {}, ' ', badge(`${n.failed} failed`, 'bad')) : null))))))
        : el('p', { class: 'muted', text: 'Nothing sent yet.' })),
  );
}

/* ------------------------------- emails ------------------------------- */
let emailTab = 'send';
async function emailsPage(main, arg) {
  let preselect = null;
  if (arg?.startsWith('to-')) {
    emailTab = 'send';
    preselect = Number(arg.slice(3));
  }
  const body = el('div');
  const tabs = el('div', { class: 'tabs' }, ...[['send', '✉️ Send'], ['templates', '📝 Templates'], ['auto', '⚙️ Automatic'], ['log', '📜 Log']].map(([k, label]) =>
    el('button', { class: emailTab === k ? 'active' : '', text: label, onclick: () => {
      emailTab = k;
      location.hash = '#/emails';
      route();
    } })));
  main.replaceChildren(el('div', { class: 'page-head' }, el('h2', { text: 'Emails' })), tabs, body);
  if (emailTab === 'send') await sendTab(body, preselect);
  else if (emailTab === 'templates') await templatesTab(body);
  else if (emailTab === 'auto') await autoTab(body);
  else await logTab(body);
}

const varsHint = () => el('p', { class: 'hint' }, 'You can use ', el('code', { text: '{username}' }), ' and ', el('code', { text: '{email}' }), ' — they are filled in for each person. Blank lines make paragraphs; links become clickable.');

async function sendTab(body, preselect) {
  const [{ templates }, { users }] = await Promise.all([api('/templates'), api('/users')]);
  const tplSelect = el('select', {}, el('option', { value: '', text: '✍️ Write a new email…' }), ...templates.map((t) => el('option', { value: t.id, text: `📝 ${t.name}` })));
  const subject = el('input', { maxlength: 200, placeholder: 'Subject' });
  const text = el('textarea', { rows: 9, placeholder: 'Hello {username},\n\nDo you enjoy Vibe Messenger?' });
  const fill = () => {
    const t = templates.find((x) => x.id === tplSelect.value);
    if (t) {
      subject.value = t.subject;
      text.value = t.body;
    }
    updatePreview();
  };
  tplSelect.addEventListener('change', fill);

  let mode = preselect ? 'some' : 'all';
  const eligible = users.filter((u) => u.verified && !u.banned);
  const picked = new Set(preselect ? [preselect] : []);
  const list = el('div', { class: 'recipients' }, ...users.map((u) => {
    const box = el('input', { type: 'checkbox', checked: picked.has(u.id), onchange: (e) => (e.target.checked ? picked.add(u.id) : picked.delete(u.id), count()) });
    return el('label', { class: 'check' }, box, el('span', { text: `${u.username} · ${u.email}` }),
      u.banned ? badge('banned', 'bad') : !u.verified ? badge('not verified', 'warn') : null);
  }));
  const countEl = el('p', { class: 'hint' });
  const count = () => {
    countEl.textContent = mode === 'all'
      ? `Goes to ${eligible.length} verified, not-banned user(s). People who turned these emails off are skipped.`
      : `${picked.size} selected. Not-verified and banned users are skipped.`;
  };
  const modeTabs = el('div', { class: 'tabs' }, ...[['all', 'Everyone'], ['some', 'Pick people']].map(([k, label]) =>
    el('button', { type: 'button', class: mode === k ? 'active' : '', text: label, onclick: (e) => {
      mode = k;
      $$('button', modeTabs).forEach((b) => b.classList.toggle('active', b === e.target));
      list.classList.toggle('hidden', mode === 'all');
      count();
    } })));
  list.classList.toggle('hidden', mode === 'all');
  count();

  const preview = el('div', { class: 'preview' });
  const updatePreview = () => {
    const sample = users.find((u) => picked.has(u.id)) || users[0] || { username: 'Alex', email: 'alex@example.com' };
    const f = (s) => s.replaceAll('{username}', sample.username).replaceAll('{email}', sample.email).replaceAll('{app}', 'Vibe Messenger');
    preview.replaceChildren(el('div', { class: 'muted', text: `Preview for ${sample.username}` }), el('div', { class: 'subj', text: f(subject.value) || '(no subject)' }), el('div', { class: 'body', text: f(text.value) || '(empty)' }));
  };
  subject.addEventListener('input', updatePreview);
  text.addEventListener('input', updatePreview);
  if (templates.find((t) => t.id === 'feedback')) {
    tplSelect.value = 'feedback';
    fill();
  } else updatePreview();

  const sendBtn = el('button', { class: 'btn primary', text: 'Send email', onclick: () => {
    const to = mode === 'all' ? 'all' : [...picked];
    const n = mode === 'all' ? eligible.length : picked.size;
    if (!subject.value.trim() || !text.value.trim()) return toast('Write a subject and a text', true);
    if (!n) return toast('Nobody to send to', true);
    confirmBox('Send this email?', `"${subject.value}" to ${mode === 'all' ? `everyone (${n})` : `${n} person(s)`}.`, 'Send now', async () => {
      const r = await api('/emails/send', { method: 'POST', body: { subject: subject.value, body: text.value, to } });
      toast(`Sent: ${r.sent} · skipped: ${r.skipped} · failed: ${r.failed}${r.errors.length ? ` (${r.errors[0]})` : ''}`, r.failed > 0);
    }, false);
  } });
  const saveBtn = el('button', { class: 'btn ghost', text: 'Save as template', onclick: () => modal({
    title: 'Save as template',
    body: [el('label', {}, 'Template name', el('input', { name: 'name', maxlength: 80, required: true }))],
    ok: 'Save',
    run: async (f) => {
      await api('/templates', { method: 'POST', body: { name: f.name.value, subject: subject.value, body: text.value } });
      toast('Template saved');
    },
  }) });

  body.replaceChildren(el('div', { class: 'grid two' },
    el('div', { class: 'card' }, el('h3', { text: 'Message' }), el('label', {}, 'Start from', tplSelect), el('label', {}, 'Subject', subject), el('label', {}, 'Text', text), varsHint(),
      el('div', { class: 'row' }, sendBtn, saveBtn)),
    el('div', {}, el('div', { class: 'card' }, el('h3', { text: 'Who gets it' }), modeTabs, countEl, list),
      el('div', { class: 'card' }, el('h3', { text: 'Preview' }), preview)),
  ));
}

async function templatesTab(body) {
  const { templates } = await api('/templates');
  let current = templates[0] || null;
  const name = el('input', { maxlength: 80 });
  const subject = el('input', { maxlength: 200 });
  const text = el('textarea', { rows: 12 });
  const listBox = el('div', { class: 'template-list' });
  const renderList = () => listBox.replaceChildren(
    ...templates.map((t) => el('button', { class: `template-item${current?.id === t.id ? ' active' : ''}`, onclick: () => select(t) }, el('b', { text: t.name }), el('small', { text: t.subject }))),
    el('button', { class: 'btn ghost', text: '+ New template', onclick: () => select(null) }),
  );
  const select = (t) => {
    current = t;
    name.value = t?.name || '';
    subject.value = t?.subject || '';
    text.value = t?.body || '';
    delBtn.classList.toggle('hidden', !t);
    renderList();
  };
  const saveBtn = el('button', { class: 'btn primary', text: 'Save template', onclick: async () => {
    try {
      const { template } = await api('/templates', { method: 'POST', body: { id: current?.id, name: name.value, subject: subject.value, body: text.value } });
      const i = templates.findIndex((t) => t.id === template.id);
      if (i >= 0) templates[i] = template;
      else templates.push(template);
      select(template);
      toast('Template saved');
    } catch (err) {
      toast(err.message, true);
    }
  } });
  const delBtn = el('button', { class: 'btn ghost danger-text', text: 'Delete', onclick: () => confirmBox('Delete template?', `"${current.name}" is deleted.`, 'Delete', async () => {
    await api(`/templates/${current.id}`, { method: 'DELETE' });
    templates.splice(templates.indexOf(current), 1);
    select(templates[0] || null);
    toast('Template deleted');
  }) });
  body.replaceChildren(el('div', { class: 'grid two' },
    el('div', { class: 'card' }, el('h3', { text: 'Templates' }), listBox),
    el('div', { class: 'card' }, el('h3', { text: 'Edit' }), el('label', {}, 'Name (only you see it)', name), el('label', {}, 'Subject', subject), el('label', {}, 'Text', text), varsHint(),
      el('div', { class: 'row' }, saveBtn, delBtn)),
  ));
  select(current);
}

async function autoTab(body) {
  const [{ settings }, { templates }] = await Promise.all([api('/emails/settings'), api('/templates')]);
  const tplSelect = (value) => el('select', {}, ...templates.map((t) => el('option', { value: t.id, text: t.name, selected: t.id === value })));
  const wOn = el('input', { type: 'checkbox', checked: settings.welcome.enabled });
  const wTpl = tplSelect(settings.welcome.templateId);
  const fOn = el('input', { type: 'checkbox', checked: settings.feedback.enabled });
  const fDays = el('input', { type: 'number', min: 1, max: 365, value: settings.feedback.days, style: 'width:90px' });
  const fTpl = tplSelect(settings.feedback.templateId);
  const save = el('button', { class: 'btn primary', text: 'Save', onclick: async () => {
    try {
      await api('/emails/settings', { method: 'PUT', body: { welcome: { enabled: wOn.checked, templateId: wTpl.value }, feedback: { enabled: fOn.checked, days: Number(fDays.value), templateId: fTpl.value } } });
      toast('Automatic emails saved');
    } catch (err) {
      toast(err.message, true);
    }
  } });
  const runNow = el('button', { class: 'btn ghost', text: 'Check & send feedback emails now', onclick: async () => {
    const r = await api('/emails/run-feedback', { method: 'POST' });
    toast(`Feedback emails sent: ${r.sent}`);
  } });
  body.replaceChildren(
    el('div', { class: 'card' }, el('h3', { text: '👋 Welcome email' }),
      el('label', { class: 'check' }, wOn, 'Send automatically when someone confirms their email'),
      el('label', {}, 'Template', wTpl)),
    el('div', { class: 'card' }, el('h3', { text: '💬 "Do you enjoy the app?" email' }),
      el('label', { class: 'check' }, fOn, 'Send automatically, once per person'),
      el('div', { class: 'row', style: 'margin-bottom:12px' }, el('span', { text: 'Send it' }), fDays, el('span', { text: 'days after they signed up' })),
      el('label', {}, 'Template', fTpl),
      el('p', { class: 'hint', text: 'Checked every 10 minutes while the server runs. Only verified, not-banned users who did not turn these emails off. At most 20 per check (Brevo free plan: 300 emails a day).' })),
    el('div', { class: 'row' }, save, runNow),
  );
}

function emailLogTable(log, withUser = true) {
  return el('div', { class: 'table-wrap' }, el('table', {},
    el('thead', {}, el('tr', {}, ...['When', ...(withUser ? ['To'] : []), 'Subject', 'Type', 'Result'].map((h) => el('th', { text: h })))),
    el('tbody', {}, ...log.map((e) => el('tr', {},
      el('td', { text: fmtDate(e.at) }),
      withUser ? el('td', {}, el('a', { href: `#/users/${e.userId}`, text: e.username }), el('div', { class: 'muted', text: e.email })) : null,
      el('td', { class: 'wrap', text: e.subject }),
      el('td', { text: e.kind }),
      el('td', {}, e.ok ? badge('Sent', 'ok') : badge(e.error || 'Failed', 'bad')))))));
}
async function logTab(body) {
  const { log } = await api('/emails/log');
  body.replaceChildren(el('div', { class: 'card' }, el('h3', { text: 'Last emails from the admin center and automatic emails' }),
    log.length ? emailLogTable(log) : el('p', { class: 'muted', text: 'No emails sent yet.' })));
}

/* ------------------------------- files ------------------------------- */
let fileFilter = 'all';
async function filesPage(main) {
  const data = await api('/files');
  const grid = el('div', { class: 'file-grid' });
  const render = () => {
    const shown = data.files.filter((f) => fileFilter === 'all' || (fileFilter === 'orphan' ? f.orphan : f.kind === fileFilter));
    grid.replaceChildren(...(shown.length ? shown.map(fileCard) : [el('p', { class: 'muted', text: 'No files here.' })]));
  };
  const fileCard = (f) => el('div', { class: 'file' },
    el('div', { class: `thumb${f.kind === 'voice' || f.kind === 'document' ? ' thumb-icon' : ''}` },
      f.kind === 'video' ? el('video', { src: f.url, preload: 'metadata', controls: true, muted: true })
        : f.kind === 'voice' ? el('div', { class: 'thumb-audio' }, el('span', { text: '🎤' }), el('audio', { src: f.url, controls: true, preload: 'none' }))
        : f.kind === 'document' ? el('span', { class: 'doc-icon', text: '📄' })
        : el('img', { src: f.url, alt: '', loading: 'lazy' })),
    el('div', { class: 'meta' },
      el('b', { text: f.kind === 'group-photo' ? 'Group photo' : f.originalName || f.name }),
      el('span', { class: 'muted', text: f.chat }),
      f.sender ? el('span', {}, 'From ', el('a', { href: `#/users/${f.senderId}`, text: f.sender })) : null,
      f.caption ? el('span', { text: `“${f.caption}”` }) : null,
      el('span', { class: 'muted', text: `${fmtSize(f.size)} · ${fmtDate(f.sentAt || f.mtime)}` }),
      f.orphan ? badge('Not used by any message', 'warn') : null),
    el('div', { class: 'foot' },
      el('a', { class: 'btn ghost small', href: f.url, target: '_blank', rel: 'noopener', text: 'Open' }),
      el('button', { class: 'btn ghost small danger-text', text: 'Delete', onclick: () => confirmBox('Delete this file?',
        f.messageId ? 'The file AND its message are deleted for everyone in the chat.' : 'The file is deleted from the disk.', 'Delete', async () => {
          await api(f.url.replace('/api', ''), { method: 'DELETE' });
          toast('File deleted');
          reload();
        }) })));
  const counts = { all: data.files.length, image: 0, video: 0, voice: 0, document: 0, 'group-photo': 0, orphan: 0 };
  for (const f of data.files) {
    counts[f.kind]++;
    if (f.orphan) counts.orphan++;
  }
  const tabs = el('div', { class: 'tabs' }, ...[['all', 'All'], ['image', 'Photos'], ['video', 'Videos'], ['voice', 'Voice'], ['document', 'Documents'], ['group-photo', 'Group photos'], ['orphan', 'Unused']].map(([k, label]) =>
    el('button', { class: fileFilter === k ? 'active' : '', text: `${label} (${counts[k]})`, onclick: (e) => {
      fileFilter = k;
      $$('button', tabs).forEach((b) => b.classList.toggle('active', b === e.target));
      render();
    } })));
  main.replaceChildren(
    el('div', { class: 'page-head' }, el('h2', { text: 'Files' }), el('span', { class: 'muted', text: `${data.totals.files} chat files + ${data.avatars.length} profile photos · ${fmtSize(data.totals.bytes)}` }),
      el('span', { class: 'spacer' }),
      counts.orphan ? el('button', { class: 'btn ghost', text: `Delete ${counts.orphan} unused file(s)`, onclick: () => confirmBox('Delete unused files?', 'Files that no message uses anymore are deleted from the disk.', 'Delete', async () => {
        const r = await api('/files/orphans', { method: 'DELETE' });
        toast(`${r.removed} file(s) deleted`);
        reload();
      }) }) : null),
    el('div', { class: 'card' }, el('h3', { text: 'Files in chats' }), tabs, grid),
    el('div', { class: 'card' }, el('h3', { text: `Links shared in chats (${data.links.length})` }),
      data.links.length
        ? el('div', { class: 'table-wrap' }, el('table', {},
            el('thead', {}, el('tr', {}, ...['Link', 'Chat', 'From', 'When'].map((h) => el('th', { text: h })))),
            el('tbody', {}, ...data.links.map((l) => el('tr', {},
              el('td', { class: 'wrap' }, el('a', { href: l.url, target: '_blank', rel: 'noopener noreferrer', text: l.url })),
              el('td', { text: l.chat }),
              el('td', {}, el('a', { href: `#/users/${l.senderId}`, text: l.sender })),
              el('td', { text: fmtDate(l.sentAt) }))))))
        : el('p', { class: 'muted', text: 'No links shared yet.' })),
    el('div', { class: 'card' }, el('h3', { text: `Profile photos (${data.avatars.length})` }),
      data.avatars.length
        ? el('div', { class: 'file-grid' }, ...data.avatars.map((a) => el('div', { class: 'file' },
            el('div', { class: 'thumb' }, el('img', { src: a.url, alt: '' })),
            el('div', { class: 'meta' }, el('a', { href: `#/users/${a.userId}`, text: a.username }), el('span', { class: 'muted', text: `${fmtSize(a.size)} · ${fmtDate(a.mtime)}` })),
            el('div', { class: 'foot' }, el('button', { class: 'btn ghost small danger-text', text: 'Remove', onclick: () => confirmBox('Remove this profile photo?', `${a.username}'s photo is replaced by their initial.`, 'Remove', async () => {
              await api(`/users/${a.userId}/avatar`, { method: 'DELETE' });
              toast('Photo removed');
              reload();
            }) })))))
        : el('p', { class: 'muted', text: 'No profile photos.' })),
  );
  render();
}

/* -------------------------- user experience -------------------------- */
const stars = (n) => '★'.repeat(n) + '☆'.repeat(5 - n);
// Big gold stars, the missing ones in gray (easier to read than ★☆ text).
const starRow = (n) => el('span', { class: 'review-stars', title: `${n} of 5 stars`, 'aria-label': `${n} of 5 stars` },
  ...[1, 2, 3, 4, 5].map((i) => el('span', { class: i <= n ? 'on' : 'off', text: '★' })));
let reviewFilter = 0; // 0 = all, 1–5 = that many stars
async function experiencePage(main) {
  const { stats, reviews, feedback } = await api('/reviews');
  const list = el('div', { class: 'reviews' });
  const render = () => {
    const shown = reviews.filter((r) => !reviewFilter || r.rating === reviewFilter);
    list.replaceChildren(...(shown.length ? shown.map(reviewCard) : [el('p', { class: 'muted', text: reviews.length ? 'No reviews with this rating.' : 'No reviews yet.' })]));
  };
  const reviewCard = (r) => el('div', { class: 'review' },
    el('div', { class: 'review-head' },
      starRow(r.rating),
      r.exists ? el('a', { href: `#/users/${r.userId}`, text: r.username }) : el('span', { class: 'muted', text: `${r.username} (deleted)` }),
      el('span', { class: 'spacer' }),
      el('span', { class: 'muted small', text: `${r.source === 'app' ? 'from Settings' : 'from email'} · ${fmtDate(r.updatedAt)}` })),
    r.text ? el('p', { class: 'review-text', text: r.text }) : el('p', { class: 'muted', text: 'No comment, just stars.' }),
    el('div', { class: 'foot' }, el('button', { class: 'btn ghost small danger-text', text: 'Delete', onclick: () => confirmBox('Delete this review?', `${r.username}'s review is removed. They can write a new one.`, 'Delete', async () => {
      await api(`/reviews/${r.userId}`, { method: 'DELETE' });
      toast('Review deleted');
      reload();
    }) })));
  const max = Math.max(1, ...stats.stars);
  const bars = el('div', { class: 'star-bars' }, ...[5, 4, 3, 2, 1].map((n) => el('button', {
    class: `star-bar${reviewFilter === n ? ' active' : ''}`, title: `Show only ${n}-star reviews`,
    onclick: (e) => {
      reviewFilter = reviewFilter === n ? 0 : n;
      $$('.star-bar', bars).forEach((b) => b.classList.remove('active'));
      if (reviewFilter) e.currentTarget.classList.add('active');
      render();
    },
  }, el('span', { class: 'lbl', text: `${n} ★` }), el('span', { class: 'track' }, el('span', { class: 'fill', style: `width:${(stats.stars[n - 1] / max) * 100}%` })), el('span', { class: 'cnt', text: String(stats.stars[n - 1]) }))));
  main.replaceChildren(
    el('div', { class: 'page-head' }, el('h2', { text: 'User experience' }), el('span', { class: 'muted', text: 'Reviews from the "Do you enjoy the app?" email and from Settings → Rate the app' })),
    el('div', { class: 'grid stats' },
      el('div', { class: 'stat' }, el('div', { class: 'n', text: stats.count ? `${stats.average} ★` : '–' }), el('div', { class: 'l', text: 'Average rating' })),
      el('div', { class: 'stat' }, el('div', { class: 'n', text: String(stats.count) }), el('div', { class: 'l', text: 'Reviews' })),
      el('div', { class: `stat ${feedback.enabled ? '' : 'warn'}` }, el('div', { class: 'n', text: feedback.enabled ? 'On' : 'Off' }), el('div', { class: 'l' }, 'Feedback email ', el('a', { href: '#/emails', text: '(change)' })))),
    el('div', { class: 'card' }, el('h3', { text: 'Ratings' }), bars, el('p', { class: 'muted small', text: 'Click a row to show only those reviews.' })),
    el('div', { class: 'card' }, el('h3', { text: 'Reviews' }), list),
  );
  render();
}

/* ------------------------------- start ------------------------------- */
api('/session').then((s) => (s.loggedIn ? startApp(s.username) : showLogin())).catch(showLogin);
