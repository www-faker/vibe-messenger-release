// Vibe Messenger — frontend
'use strict';

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v == null || v === false) continue;
    if (k === 'class') node.className = v;
    else if (k === 'text') node.textContent = v;
    else if (k === 'style') node.style.cssText = v; // through the DOM: allowed by the strict security policy
    else if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
    else node.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat()) if (c != null) node.append(c);
  return node;
}

// Phones/tablets: no mouse hover, so message options open from a tap instead.
const touchUI = matchMedia('(hover: none) and (pointer: coarse)');
const narrowScreen = matchMedia('(max-width: 760px)');

function svgIcon(path, size = 20) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('width', size);
  svg.setAttribute('height', size);
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '2');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  const p = document.createElementNS(ns, 'path');
  p.setAttribute('d', path);
  svg.append(p);
  return svg;
}
const ICON_BOOKMARK = 'M19 21l-7-5-7 5V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z';
const ICON_GROUP = 'M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2M9 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM23 21v-2a4 4 0 0 0-3-3.9M16 3.1a4 4 0 0 1 0 7.8';

/* ===================== State ===================== */
const LIMIT_IMAGE = 10 * 1024 * 1024;
const LIMIT_VIDEO = 25 * 1024 * 1024;

function freshState() {
  return {
    me: null,
    chats: new Map(), // id -> chat
    friends: { friends: [], incoming: [], outgoing: [] },
    activeId: null, // open chat
    messages: new Map(), // chatId -> [message]
    hasMore: new Map(), // chatId -> bool
    unread: new Map(), // chatId -> count
    editingId: null,
    drafts: new Map(), // chatId -> text you typed there but haven't sent
    attachments: [], // photos/videos waiting to be sent: { file, url, isImage }
    uploading: false,
    uploadChat: null, // chat whose files are being sent right now
    uploadText: '', // "Sending 1 of 3…"
    avatarVer: new Map(), // userId -> version (cache-buster)
    ws: null,
    wsRetry: 0,
  };
}
const state = freshState();

/* ===================== API ===================== */
// The short-lived JWT access token lives in an HttpOnly cookie (JavaScript can't read it).
// When it expires the server answers 401; we then swap the refresh token for a new one and retry.
let refreshing = null;
let lastRefresh = Date.now();
function refreshTokens() {
  if (!refreshing) {
    refreshing = fetch('/api/auth/refresh', { method: 'POST', credentials: 'same-origin' })
      .then((r) => {
        if (r.ok) lastRefresh = Date.now();
        return r.ok;
      })
      .catch(() => false)
      .finally(() => setTimeout(() => (refreshing = null), 0));
  }
  return refreshing;
}

// Keep the session fresh so photos/videos (loaded by the browser directly) never hit an expired token.
setInterval(() => state.me && refreshTokens(), 10 * 60 * 1000);
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && state.me && Date.now() - lastRefresh > 10 * 60 * 1000) refreshTokens();
});

async function api(path, { method = 'GET', body, raw, contentType } = {}, retried = false) {
  const headers = {};
  if (body) headers['Content-Type'] = 'application/json';
  if (raw) headers['Content-Type'] = contentType;
  const res = await fetch('/api' + path, {
    method,
    headers,
    body: raw || (body ? JSON.stringify(body) : undefined),
    credentials: 'same-origin',
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && !path.startsWith('/auth/')) {
    if (!retried && (await refreshTokens())) return api(path, { method, body, raw, contentType }, true);
    if (state.me) resetToAuth();
  }
  if (res.status === 403 && (data.code === 'banned' || data.code === 'verify_email') && state.me) {
    if (data.code === 'banned') showBanned(data.error);
    else showVerifyGate();
  }
  if (!res.ok) throw Object.assign(new Error(data.error || `Request failed (${res.status})`), { code: data.code });
  return data;
}

/* ===================== Utilities ===================== */
let toastTimer;
function toast(msg, isError = false) {
  const t = $('#toast');
  t.textContent = msg;
  t.classList.toggle('err', isError);
  t.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.add('hidden'), 3500);
}

function colorFor(name) {
  let h = 0;
  for (const ch of name || '?') h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return `hsl(${h % 360}, 58%, 42%)`; // same colour as the server-made picture
}
const avatarUrl = (id) => `/api/avatars/${id}?v=${state.avatarVer.get(id) || 0}`;

// user: {id, username}. Shows the profile photo (or generated initial) for real users.
function avatar(user, cls = '') {
  const name = user?.username || '?';
  const node = el('div', { class: `avatar ${cls}`, text: name.slice(0, 1) });
  node.style.background = colorFor(name);
  if (user?.id) {
    const img = el('img', { src: avatarUrl(user.id), alt: '', 'data-avatar-id': user.id });
    // If the login token had just expired, renew it and try again before giving up.
    img.addEventListener('error', async () => {
      if (!img.dataset.retried && (await refreshTokens())) {
        img.dataset.retried = '1';
        img.src = `${avatarUrl(user.id)}&r=${Date.now()}`;
      } else img.style.visibility = 'hidden'; // keep the element so live photo updates can still reach it
    });
    img.addEventListener('load', () => {
      img.style.visibility = '';
      delete img.dataset.retried;
    });
    node.append(img);
  }
  return node;
}
function iconAvatar(path, cls = '', extra = '') {
  const node = el('div', { class: `avatar ${cls} ${extra}` });
  node.append(svgIcon(path));
  return node;
}

const fmtTime = (ts) => new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
function fmtShort(ts) {
  const d = new Date(ts);
  const today = new Date();
  if (d.toDateString() === today.toDateString()) return fmtTime(ts);
  if ((today - d) / 86400000 < 6) return d.toLocaleDateString([], { weekday: 'short' });
  return d.toLocaleDateString([], { month: 'short', day: 'numeric' });
}
function fmtDay(ts) {
  const d = new Date(ts);
  const today = new Date();
  const yesterday = new Date(Date.now() - 86400000);
  if (d.toDateString() === today.toDateString()) return 'Today';
  if (d.toDateString() === yesterday.toDateString()) return 'Yesterday';
  return d.toLocaleDateString([], {
    weekday: 'long',
    month: 'long',
    day: 'numeric',
    year: d.getFullYear() === today.getFullYear() ? undefined : 'numeric',
  });
}
function fmtSize(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function chatName(chat) {
  if (chat.isSelf) return 'Private chat';
  if (chat.isGroup) return chat.name;
  return chat.members.find((m) => m.id !== state.me.id)?.username || 'Unknown user';
}
function chatAvatar(chat, cls = '') {
  if (chat.isSelf) return iconAvatar(ICON_BOOKMARK, cls, 'self');
  if (chat.isGroup) {
    const node = iconAvatar(ICON_GROUP, cls);
    node.style.background = colorFor(String(chat.id));
    if (chat.photoV) {
      const img = el('img', { src: `/api/chats/${chat.id}/photo?v=${chat.photoV}`, alt: '' });
      img.addEventListener('error', async () => {
        if (!img.dataset.retried && (await refreshTokens())) {
          img.dataset.retried = '1';
          img.src = `/api/chats/${chat.id}/photo?v=${chat.photoV}&r=${Date.now()}`;
        } else img.remove(); // fall back to the group icon
      });
      node.append(img);
    }
    return node;
  }
  return avatar(chat.members.find((m) => m.id !== state.me.id), cls);
}
const chatActivity = (c) => c.lastMessage?.createdAt ?? c.createdAt;

const fmtDuration = (sec) => `${Math.floor(sec / 60)}:${String(Math.floor(sec % 60)).padStart(2, '0')}`;

// "see https://x.org/a)." → the ")." belongs to the sentence; "/Mercury_(planet)" keeps its bracket.
function trimUrl(url) {
  const open = { ')': '(', ']': '[', '}': '{' };
  for (;;) {
    const last = url.at(-1);
    if ('.,;:!?'.includes(last) || (open[last] && url.split(open[last]).length < url.split(last).length)) url = url.slice(0, -1);
    else return url;
  }
}
// Text with clickable links (http/https only). Built from text nodes, so nothing in a message can become HTML.
function linkify(text) {
  const parts = [];
  let last = 0;
  for (const m of text.matchAll(/https?:\/\/[^\s<>"'`]+/gi)) {
    const url = trimUrl(m[0]);
    let ok = false;
    try {
      ok = ['http:', 'https:'].includes(new URL(url).protocol);
    } catch {
      /* not a link */
    }
    if (!ok) continue;
    if (m.index > last) parts.push(text.slice(last, m.index));
    parts.push(el('a', { href: url, target: '_blank', rel: 'noopener noreferrer nofollow', text: url }));
    last = m.index + url.length;
  }
  parts.push(text.slice(last));
  return parts;
}

function messagePreview(m) {
  if (m.deleted) return 'Message deleted';
  if (m.media) {
    const label = { video: '🎬 Video', voice: `🎤 Voice message${m.media.duration ? ` (${fmtDuration(m.media.duration)})` : ''}`, document: `📄 ${m.media.name}` }[m.media.kind] || '📷 Photo';
    return m.content ? `${label} · ${m.content}` : label;
  }
  return m.content;
}

/* ===================== "Are you sure?" dialog ===================== */
// Every important action goes through here: "Are you sure? (Action name)".
const confirmDialog = $('#confirm-dialog');
let confirmHandler = null;

function confirmAction({ action, detail = '', password = false, run, title, cancel = 'Cancel', safe = false }) {
  $('#confirm-title').textContent = title || `Are you sure? (${action})`;
  $('#confirm-cancel').textContent = cancel;
  $('#confirm-ok').classList.toggle('danger-solid', !safe);
  $('#confirm-ok').classList.toggle('primary', safe);
  $('#confirm-detail').textContent = detail;
  $('#confirm-ok').textContent = action;
  $('#confirm-error').textContent = '';
  $('#confirm-password').value = '';
  $('#confirm-password-wrap').classList.toggle('hidden', !password);
  confirmHandler = { run, password };
  confirmDialog.showModal();
  (password ? $('#confirm-password') : $('#confirm-cancel')).focus();
}

$('#confirm-cancel').addEventListener('click', () => confirmDialog.close());
$('#confirm-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  if (!confirmHandler) return;
  const pw = $('#confirm-password').value;
  if (confirmHandler.password && !pw) return ($('#confirm-error').textContent = 'Enter your password');
  const okBtn = $('#confirm-ok');
  okBtn.disabled = true;
  try {
    await confirmHandler.run(pw);
    confirmDialog.close();
  } catch (err) {
    $('#confirm-error').textContent = err.message; // e.g. wrong password: keep the dialog open
  } finally {
    okBtn.disabled = false;
  }
});
confirmDialog.addEventListener('close', () => (confirmHandler = null));

/* ===================== Theme ===================== */
// The theme buttons are handled by /theme.js (it also swaps the moon/sun icon).

/* ===================== Auth ===================== */
let authMode = 'login';
const authForm = $('#auth-form');

function setAuthMode(mode) {
  authMode = mode;
  const reg = mode === 'register';
  $$('.auth-tabs button').forEach((b) => b.classList.toggle('active', b.dataset.mode === mode));
  $('.confirm-field').classList.toggle('hidden', !reg);
  $('.email-field').classList.toggle('hidden', !reg);
  $('#password-hint').classList.toggle('hidden', !reg);
  $('#username-hint').classList.toggle('hidden', !reg);
  updateAuthHints();
  $('#forgot-link').classList.toggle('hidden', reg);
  $('#username-label').textContent = reg ? 'Username' : 'Username or email';
  authForm.username.maxLength = reg ? 20 : 254;
  authForm.password.autocomplete = reg ? 'new-password' : 'current-password';
  $('#auth-submit').textContent = reg ? 'Create account' : 'Log in';
  $('#auth-error').textContent = '';
}
$$('.auth-tabs button').forEach((b) => b.addEventListener('click', () => setAuthMode(b.dataset.mode)));


// Sign-up rules, explained in plain words (the server uses the same wording).
const USERNAME_HINT = '3–20 characters. Only English letters (a–z), numbers (0–9) and _ . No spaces or symbols.';
const PASSWORD_HINT = 'At least 8 characters, with a letter and a number. Spaces and symbols (! @ # $ …) are allowed.';
function usernameProblem(name) {
  if (!name) return 'Choose a username';
  if (/\s/.test(name)) return "Usernames can't have spaces. Use _ instead, for example: john_smith";
  const bad = [...new Set(name.match(/[^a-zA-Z0-9_]/gu) || [])];
  if (bad.length)
    return `Usernames can't contain ${bad.slice(0, 5).map((c) => `"${c}"`).join(' ')}. Use only English letters (a-z), numbers (0-9) and _`;
  if (name.length < 3) return `Usernames need at least 3 characters (yours has ${name.length})`;
  if (name.length > 20) return `Usernames can have at most 20 characters (yours has ${name.length})`;
  return '';
}
function passwordProblem(pw) {
  const missing = [];
  if (pw.length < 8) missing.push('at least 8 characters');
  if (!/[a-zA-Z]/.test(pw)) missing.push('a letter');
  if (!/[0-9]/.test(pw)) missing.push('a number');
  return missing.length ? `Your password still needs ${missing.join(', ')}. Spaces and symbols are allowed` : '';
}
function emailLooksWrong(email) {
  if (!email) return 'Enter your email';
  if (/\s/.test(email)) return "Emails can't contain spaces";
  if (!/^[^@]+@[^@]+\.[a-z]{2,}$/i.test(email)) return 'Enter a full email address, like name@example.com';
  return '';
}

// Live hints while signing up: they turn red and say what's wrong as you type.
function updateAuthHints() {
  const reg = authMode === 'register';
  const name = authForm.username.value.trim();
  const pw = authForm.password.value;
  const nameProblem = reg && name ? usernameProblem(name) : '';
  const pwProblem = reg && pw ? passwordProblem(pw) : '';
  $('#username-hint').textContent = nameProblem || USERNAME_HINT;
  $('#username-hint').classList.toggle('bad', !!nameProblem);
  $('#username-hint').classList.toggle('good', reg && !!name && !nameProblem);
  $('#password-hint').textContent = pwProblem || PASSWORD_HINT;
  $('#password-hint').classList.toggle('bad', !!pwProblem);
  $('#password-hint').classList.toggle('good', reg && !!pw && !pwProblem);
}
authForm.username.addEventListener('input', updateAuthHints);
authForm.password.addEventListener('input', updateAuthHints);

authForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  const username = authForm.username.value.trim();
  const email = authForm.email.value.trim();
  const password = authForm.password.value;
  const errEl = $('#auth-error');
  errEl.textContent = '';
  const reg = authMode === 'register';
  if (!username || !password) return (errEl.textContent = reg ? 'Fill in every field' : 'Enter your username or email and password');
  if (reg) {
    const problem =
      usernameProblem(username) ||
      emailLooksWrong(email) ||
      passwordProblem(password) ||
      (password !== authForm.confirm.value ? "The two passwords don't match" : '');
    if (problem) return (errEl.textContent = problem);
  }

  const btn = $('#auth-submit');
  btn.disabled = true;
  try {
    const body = reg ? { username, email, password } : { identifier: username, password };
    const { user } = await api('/auth/' + authMode, { method: 'POST', body });
    authForm.reset();
    await startApp(user);
  } catch (err) {
    errEl.textContent = err.message;
  } finally {
    btn.disabled = false;
  }
});

function showAuth() {
  $('#app-view').classList.add('hidden');
  $('#gate-view').classList.add('hidden');
  stopGateWatch();
  $('#auth-view').classList.remove('hidden');
  document.title = 'Vibe Messenger';
  setTimeout(() => authForm.username.focus(), 0);
}

function resetToAuth() {
  const ws = state.ws;
  state.ws = null;
  ws?.close();
  $$('dialog[open]').forEach((d) => d.close());
  Object.assign(state, freshState());
  input.value = '';
  clearAttachment();
  showView('empty');
  showAuth();
}

async function startApp(user) {
  // The login answer only has the basics: load the whole account (pins, about me, photo…) like a page reload does.
  if (user.emailVerified !== false && !('pinnedChats' in user)) {
    try {
      user = (await api('/me')).user;
    } catch {
      /* keep the basics */
    }
  }
  state.me = user;
  lastRefresh = Date.now();
  if (user.emailVerified === false) return showVerifyGate();
  stopGateWatch();
  $('#gate-view').classList.add('hidden');
  $('#auth-view').classList.add('hidden');
  $('#app-view').classList.remove('hidden');
  renderMe();
  applyBackground();
  await Promise.all([loadChats(), loadFriends()]);
  if (![...state.chats.values()].some((c) => c.isSelf)) {
    // Every user gets a private chat with themselves.
    try {
      const { chat } = await api('/chats/self', { method: 'POST' });
      state.chats.set(chat.id, chat);
      renderChatList();
    } catch {
      /* not critical */
    }
  }
  connectWs();
  setUpAndroidPush();
  loadChangelog();
  const openId = Number(new URLSearchParams(location.search).get('chat'));
  if (openId) {
    history.replaceState(null, '', location.pathname); // opened from a notification
    openChat(openId);
  }
}

function renderMe() {
  $('#me-name').textContent = state.me.username;
  $('#me-avatar-wrap').replaceChildren(avatar(state.me));
}

/* ===================== Version, update log, "What's new" ===================== */
let changelog = null;
async function loadChangelog() {
  try {
    changelog = await api('/changelog');
  } catch {
    return;
  }
  $('#app-version').textContent = `v${changelog.version}`;
  // After an update: show what's new once (closing it is remembered on the server, for all your devices).
  const latest = changelog.entries[0];
  if (latest && state.me && state.me.seenVersion !== latest.version) showChangelog(true);
}
function changelogEntry(e, isNew) {
  const when = e.date ? new Date(`${e.date}T12:00:00`).toLocaleDateString(undefined, { day: 'numeric', month: 'long', year: 'numeric' }) : 'Not released yet (stage)';
  return el('section', {},
    el('h5', {}, `Version ${e.version}`, isNew ? el('span', { class: 'whats-new-tag', text: 'NEW' }) : null),
    el('div', { class: 'muted', text: when }),
    el('ul', {}, ...e.changes.map((c) => el('li', { text: c }))));
}
function showChangelog(whatsNew = false) {
  if (!changelog) return;
  const [latest] = changelog.entries;
  $('#changelog-title').textContent = whatsNew ? "✨ What's new" : '📜 Update log';
  $('#changelog-body').replaceChildren(...(whatsNew ? [changelogEntry(latest, true)] : changelog.entries.map((e, i) => changelogEntry(e, i === 0))));
  $('#changelog-actions').classList.toggle('hidden', !whatsNew);
  const dlg = $('#changelog-dialog');
  if (whatsNew) dlg.dataset.whatsNew = latest.version; // kept when you switch to "See all updates"
  if (!dlg.open) dlg.showModal();
}
$('#changelog-btn').addEventListener('click', () => showChangelog(false));
$('#changelog-all').addEventListener('click', () => showChangelog(false));
$('#changelog-dialog').addEventListener('close', () => {
  const version = $('#changelog-dialog').dataset.whatsNew;
  $('#changelog-dialog').dataset.whatsNew = '';
  if (!version || !state.me || state.me.seenVersion === version) return;
  state.me.seenVersion = version;
  api('/me/seen-version', { method: 'PUT', body: { version } }).catch(() => {});
});

/* ===================== Sidebar tabs ===================== */
function setTab(tab) {
  $$('.side-tabs button').forEach((b) => b.classList.toggle('active', b.dataset.tab === tab));
  for (const t of ['chats', 'friends']) $(`#tab-${t}`).classList.toggle('hidden', tab !== t);
  syncBackStep();
}
$$('.side-tabs button').forEach((b) => b.addEventListener('click', () => setTab(b.dataset.tab)));

// Which panel is shown on the right: 'empty' | 'chat'
function showView(view) {
  $('#empty-state').classList.toggle('hidden', view !== 'empty');
  $('#chat-view').classList.toggle('hidden', view !== 'chat');
  $('#app-view').classList.toggle('chat-open', view !== 'empty');
  // On phones, an open chat is a "back step": Back returns to the list.
  if (view !== 'empty') ensureBackStep();
  else setTimeout(dropBackStep, 0);
}

/* ---------- Back button / gesture: always one step back ----------
   Whatever is open on top (a menu, settings, the photo viewer, a chat on a phone) is closed first.
   Browsers: while something is open there is exactly one extra history entry, so Back closes it.
   Android app: the app calls window.vmBack() and only leaves the app when it returns false. */
const dialogStack = []; // in the order they were opened
const topDialog = () => dialogStack.findLast((d) => d.open);
const inSubList = () => !!state.me && !$('#app-view').classList.contains('hidden') && (state.showArchived || !$('#tab-friends').classList.contains('hidden'));
const layersOpen = () => !!topDialog() || !!(state.activeId && narrowScreen.matches) || inSubList();
let droppingStep = false;
const syncBackStep = () => setTimeout(() => (layersOpen() ? ensureBackStep() : dropBackStep()), 0);
function ensureBackStep() {
  if (layersOpen() && !history.state?.vmBack) history.pushState({ vmBack: true }, '');
}
function dropBackStep() {
  // Two things can close at once: go back only one step for them, never out of the app.
  if (!droppingStep && history.state?.vmBack && !layersOpen()) {
    droppingStep = true;
    history.back();
  }
}
// Closes the top thing. Returns false when there was nothing left to close (the app may then exit).
window.vmBack = () => {
  const dlg = topDialog();
  if (dlg) {
    dlg.close();
    return true;
  }
  if (state.activeId && narrowScreen.matches) {
    leaveRecording(closeChat);
    return true;
  }
  if (!state.me || $('#app-view').classList.contains('hidden')) return false;
  if (state.showArchived) {
    state.showArchived = false;
    renderChatList();
    return true;
  }
  if (!$('#tab-friends').classList.contains('hidden')) {
    setTab('chats');
    return true;
  }
  return false;
};
window.addEventListener('popstate', () => {
  if (droppingStep) {
    droppingStep = false;
    ensureBackStep(); // something was opened while we were going back
    return;
  }
  window.vmBack();
  ensureBackStep(); // something is still open: keep one step for it
});
// Every dialog (menus, settings, photo viewer…) is a back step too.
const nativeShowModal = HTMLDialogElement.prototype.showModal;
HTMLDialogElement.prototype.showModal = function showModal() {
  nativeShowModal.call(this);
  const i = dialogStack.indexOf(this);
  if (i >= 0) dialogStack.splice(i, 1);
  dialogStack.push(this);
  ensureBackStep();
};
document.addEventListener('close', (e) => {
  if (e.target instanceof HTMLDialogElement) setTimeout(dropBackStep, 0);
}, true);

/* ===================== Chats ===================== */
async function loadChats() {
  const { chats } = await api('/chats');
  state.chats = new Map(chats.map((c) => [c.id, c]));
  const looking = document.hidden ? null : state.activeId;
  state.unread = new Map(chats.filter((c) => c.unread && c.id !== looking).map((c) => [c.id, c.unread]));
  if (state.activeId && !state.chats.has(state.activeId)) closeChat();
  renderChatList();
  if (state.activeId) renderChatHeader();
}

function renderChatList() {
  if (!state.me) return;
  syncBackStep(); // the archive is a back step
  const list = $('#chat-list');
  // Your private chat is always on top, then the chats you pinned (newest pin first), then the rest by latest activity.
  const pins = pinnedIds();
  const archived = archivedIds();
  if (!archived.length) state.showArchived = false;
  const pinRank = (c) => (c.isSelf ? -1 : pins.includes(c.id) ? pins.indexOf(c.id) : Infinity);
  const chats = [...state.chats.values()]
    .filter((c) => archived.includes(c.id) === !!state.showArchived)
    .sort((a, b) => pinRank(a) - pinRank(b) || chatActivity(b) - chatActivity(a));
  // Top row: "Archived (n)" in the normal list, or "← Back to chats" inside the archive.
  let head = null;
  if (state.showArchived) {
    head = el('li', { class: 'archive-row back', onclick: () => { state.showArchived = false; renderChatList(); } },
      el('span', { class: 'archive-icon', text: '←' }),
      el('span', { class: 'archive-name', text: 'Archived' }),
      el('span', { class: 'small-text', text: '🔕 quiet' }));
  } else if (archived.length) {
    const unreadChats = archived.filter((id) => state.unread.get(id)).length;
    head = el('li', { class: 'archive-row', onclick: () => { state.showArchived = true; renderChatList(); $('#chat-list').scrollTop = 0; } },
      el('span', { class: 'archive-icon', text: '🗄️' }),
      el('span', { class: 'archive-name', text: 'Archived' }),
      unreadChats ? el('span', { class: 'archive-count unread', text: String(unreadChats) }) : el('span', { class: 'archive-count', text: String(archived.length) }));
  }
  if (!chats.length) {
    list.replaceChildren(head || '', el('li', { class: 'empty', text: 'No chats yet. Add a friend, then message them or start a group!' }));
  } else {
    list.replaceChildren(
      ...(head ? [head] : []),
      ...chats.map((chat) => {
        const last = chat.lastMessage;
        let preview = chat.isSelf ? 'Messages, photos and files just for you' : chat.isGroup ? `${chat.members.length} members` : 'Say hi 👋';
        if (last) {
          const who = last.senderId === state.me.id ? 'You' : last.sender;
          preview = chat.isGroup || (last.senderId === state.me.id && !chat.isSelf) ? `${who}: ${messagePreview(last)}` : messagePreview(last);
        }
        const unread = state.unread.get(chat.id) || 0;
        return el(
          'li',
          {
            class: `chat-item${chat.id === state.activeId ? ' active' : ''}${unread ? ' unread' : ''}`,
            onclick: () => openChat(chat.id),
            // Right-click (computer) or long-press (phone): pin / unpin.
            oncontextmenu: (e) => {
              if (chat.isSelf) return;
              e.preventDefault();
              openSheet(chatName(chat), [pinMenuItem(chat), archiveMenuItem(chat)]);
            },
          },
          chatAvatar(chat),
          el(
            'div',
            { class: 'info' },
            el('div', { class: 'top' },
              el('span', { class: 'name', text: chatName(chat) }),
              el('span', { class: 'time' },
                pins.includes(chat.id) ? el('span', { class: 'pin', title: 'Pinned', text: '📌' }) : null,
                last || !chat.isSelf ? fmtShort(chatActivity(chat)) : '')),
            el('div', { class: 'bottom' },
              el('span', { class: 'preview', text: preview.replace(/\s+/g, ' ') }),
              unread ? el('span', { class: 'badge', text: String(unread) }) : null),
          ),
        );
      }),
    );
  }
  updateTitle();
}

/* ---------- pinned chats ---------- */
function pinnedIds() {
  return (state.me?.pinnedChats || []).filter((id) => state.chats.has(id));
}
function pinMenuItem(chat) {
  const pinned = pinnedIds().includes(chat.id);
  return [pinned ? '📌 Unpin chat' : '📌 Pin chat', () => setPinned(chat.id, !pinned)];
}
async function setPinned(chatId, pinned) {
  try {
    const r = await api(`/me/pins/${chatId}`, { method: 'PUT', body: { pinned } });
    state.me.pinnedChats = r.pinnedChats;
    state.me.archivedChats = r.archivedChats;
    renderChatList();
    toast(pinned ? 'Chat pinned to the top' : 'Chat unpinned');
  } catch (err) {
    toast(err.message, true);
  }
}

/* ---------- archived chats ---------- */
function archivedIds() {
  return (state.me?.archivedChats || []).filter((id) => state.chats.has(id));
}
const isArchived = (chatId) => archivedIds().includes(chatId);
function archiveMenuItem(chat) {
  const archived = isArchived(chat.id);
  return [archived ? '📤 Unarchive chat' : '🗄️ Archive chat', () => setArchived(chat.id, !archived)];
}
async function setArchived(chatId, archived) {
  try {
    const r = await api(`/me/archive/${chatId}`, { method: 'PUT', body: { archived } });
    state.me.pinnedChats = r.pinnedChats;
    state.me.archivedChats = r.archivedChats;
    // On a phone, archiving the open chat takes you back to the list.
    if (archived && state.activeId === chatId && narrowScreen.matches) closeChat();
    renderChatList();
    if (state.activeId) renderChatHeader();
    toast(archived ? 'Chat archived. Find it under "Archived" at the top.' : 'Chat unarchived');
  } catch (err) {
    toast(err.message, true);
  }
}

function updateTitle() {
  // Archived chats are quiet: they don't count in the tab title.
  const total = [...state.unread].filter(([id]) => !isArchived(id)).reduce((a, [, n]) => a + n, 0);
  document.title = total ? `(${total}) Vibe Messenger` : 'Vibe Messenger';
}

function renderChatHeader() {
  const chat = state.chats.get(state.activeId);
  if (!chat) return;
  $('#chat-title').textContent = chatName(chat);
  $('#chat-avatar-wrap').replaceChildren(chatAvatar(chat));
  $('#chat-sub').textContent = chat.isSelf
    ? 'Only you can see this chat'
    : chat.isGroup
      ? `${chat.members.length} members · ${chat.members.map((m) => (m.id === state.me.id ? 'you' : m.username)).join(', ')}`
      : 'Direct message';

  // Click the name or picture at the top: someone's profile, or the group's info.
  $('#chat-header-who').classList.add('clickable');
  $('#chat-header-who').title = chat.isGroup ? 'Group info' : chat.isSelf ? 'View your profile' : `View ${chatName(chat)}'s profile`;
  if ($('#group-info-dialog').open && state.giChatId === chat.id) renderGroupInfo();
}

function headerProfileTarget() {
  const chat = state.chats.get(state.activeId);
  if (!chat || chat.isGroup) return null;
  return chat.isSelf ? state.me.id : chat.members.find((m) => m.id !== state.me.id)?.id;
}

// The ⋮ button at the top right of a chat.
$('#chat-menu-btn').addEventListener('click', () => {
  const chat = state.chats.get(state.activeId);
  if (!chat) return;
  if (chat.isGroup) {
    openSheet(chat.name, [
      pinMenuItem(chat),
      archiveMenuItem(chat),
      ['🗂️ Media, files & links', () => openShared(chat.id)],
      ['ℹ️ Group info', () => openGroupInfo(chat.id)],
      ['🖼️ Change group photo', () => pickGroupPhoto(chat.id)],
      ['✎ Rename group', () => openGroupInfo(chat.id, 'name')],
      ['+ Add member', () => openAddMember(chat.id)],
      ['🚪 Leave group', () => leaveGroup(chat.id), 'danger'],
    ]);
  } else {
    const other = chat.members.find((m) => m.id !== state.me.id);
    if (chat.isSelf) return openSheet(chatName(chat), [['🗂️ Media, files & links', () => openShared(chat.id)]]);
    openSheet(chatName(chat), [pinMenuItem(chat), archiveMenuItem(chat), ['🗂️ Media, files & links', () => openShared(chat.id)], ['👤 View profile', () => openProfile(other?.id)]]);
  }
});

async function openChat(id) {
  if (!state.chats.has(id)) return;
  if (state.activeId !== id && recording()) return leaveRecording(() => openChat(id));
  if (state.activeId !== id) {
    stopRecording(true);
    cancelEdit();
    clearAttachment();
    keepDraft();
    state.activeId = id;
    input.value = state.drafts.get(id) || '';
    renderAttachments();
  }
  state.unread.delete(id);
  markRead(id);
  androidApp?.clearChat?.(id); // remove this chat's notifications from the phone
  showView('chat');
  autosize(); // only works once the box is on screen
  renderChatHeader();
  renderChatList();

  if (state.messages.has(id)) {
    renderMessages('bottom');
  } else {
    $('#message-list').replaceChildren(el('p', { class: 'muted center-note', text: 'Loading…' }));
    $('#load-more').classList.add('hidden');
    try {
      await loadMessages(id);
    } catch (err) {
      toast(err.message, true);
    }
  }
  if (matchMedia('(min-width: 761px)').matches) $('#composer-input').focus();
}

// The message box belongs to one chat at a time.
function keepDraft() {
  if (state.activeId) state.drafts.set(state.activeId, input.value);
}
// Tell the server you've seen this chat, so the unread number stays gone after a reload.
function markRead(chatId) {
  api(`/chats/${chatId}/read`, { method: 'PUT' }).catch(() => {});
}

function closeChat() {
  stopRecording(true);
  cancelEdit();
  clearAttachment();
  keepDraft();
  input.value = '';
  state.activeId = null;
  showView('empty');
  if (state.me) renderChatList();
}

$$('.back-btn').forEach((b) =>
  b.addEventListener('click', () => {
    leaveRecording(closeChat);
  }),
);

/* ===================== Messages ===================== */
function mergeMessages(chatId, incoming) {
  const map = new Map((state.messages.get(chatId) || []).map((m) => [m.id, m]));
  for (const m of incoming) map.set(m.id, m);
  state.messages.set(chatId, [...map.values()].sort((a, b) => a.id - b.id));
}

async function loadMessages(chatId, older = false) {
  const existing = state.messages.get(chatId) || [];
  const before = older && existing.length ? `?before=${existing[0].id}` : '';
  const data = await api(`/chats/${chatId}/messages${before}`);
  if (!older && !existing.length) state.messages.set(chatId, []);
  mergeMessages(chatId, data.messages);
  if (older || !state.hasMore.has(chatId) || !existing.length) state.hasMore.set(chatId, data.hasMore);
  if (state.activeId === chatId) renderMessages(older ? 'older' : 'bottom');
}

$('#load-more').addEventListener('click', async (e) => {
  e.target.disabled = true;
  try {
    await loadMessages(state.activeId, true);
  } catch (err) {
    toast(err.message, true);
  } finally {
    e.target.disabled = false;
  }
});

// mode: 'bottom' (scroll to end), 'auto' (stick to bottom if near it), 'older' (keep position), 'keep'
function renderMessages(mode = 'auto') {
  const box = $('#messages');
  const chat = state.chats.get(state.activeId);
  if (!chat) return;
  const msgs = state.messages.get(state.activeId) || [];
  const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 120;
  const prevHeight = box.scrollHeight;
  const prevTop = box.scrollTop;

  const nodes = [];
  let lastDay = null;
  let lastSender = null;
  let lastTime = 0;
  for (const m of groupMessages(msgs)) {
    const day = new Date(m.createdAt).toDateString();
    if (day !== lastDay) {
      nodes.push(el('div', { class: 'day-sep' }, el('span', { text: fmtDay(m.createdAt) })));
      lastDay = day;
      lastSender = null;
    }
    const mine = m.senderId === state.me.id;
    const first = m.senderId !== lastSender || m.createdAt - lastTime > 5 * 60 * 1000;
    lastSender = m.senderId;
    lastTime = m.createdAt;
    nodes.push(m.album ? renderAlbum(m, mine, first, chat.isGroup) : renderMessage(m, mine, first, chat.isGroup));
  }
  if (!msgs.length) {
    const hint = chat.isSelf
      ? 'This is your private chat. Save messages, photos and videos here. Nobody else can see them. 🔒'
      : 'No messages yet. Say hello! 👋';
    nodes.push(el('p', { class: 'muted center-note spaced', text: hint }));
  }
  $('#message-list').replaceChildren(...nodes);
  $('#load-more').classList.toggle('hidden', !state.hasMore.get(state.activeId));

  if (mode === 'bottom' || (mode === 'auto' && nearBottom)) box.scrollTop = box.scrollHeight;
  else if (mode === 'older') box.scrollTop = box.scrollHeight - prevHeight + prevTop;
}

// Photos/videos sent together (same album id, same person) become one album item.
// Several deleted messages in a row from one person become one "deleted" line.
function groupMessages(msgs) {
  const out = [];
  for (const m of msgs) {
    const prev = out[out.length - 1];
    const albumId = !m.deleted && m.media?.album;
    if (albumId && prev && prev.senderId === m.senderId && (prev.album?.id === albumId || prev.media?.album === albumId)) {
      if (!prev.album) out[out.length - 1] = { ...prev, album: { id: albumId, items: [prev] } };
      const a = out[out.length - 1];
      a.album.items.push(m);
      a.createdAt = m.createdAt; // the album shows the time of its last photo
      continue;
    }
    if (m.deleted && prev?.deleted && prev.senderId === m.senderId && m.createdAt - prev.createdAt < 60_000) {
      out[out.length - 1] = { ...prev, deletedCount: (prev.deletedCount || 1) + 1, createdAt: m.createdAt };
      continue;
    }
    out.push(m);
  }
  return out;
}

// What the full-screen viewer can show: photos and videos.
const viewable = (m) => !m.deleted && (m.media?.kind === 'image' || m.media?.kind === 'video');

function mediaElement(m, gallery) {
  const { media } = m;
  if (media.kind === 'voice') return voicePlayer(m);
  if (media.kind === 'document') return documentCard(m);
  if (media.kind === 'video') {
    const v = el('video', { class: 'media-video', src: media.url, controls: true, preload: 'metadata', playsinline: true });
    retryOnAuthError(v);
    return v;
  }
  const img = el('img', { class: 'media-img', src: media.url, alt: media.name || 'Photo', loading: 'lazy' });
  img.addEventListener('load', () => {
    // keep the view pinned to the bottom when images finish loading
    const box = $('#messages');
    if (box.scrollHeight - box.scrollTop - box.clientHeight < 400) box.scrollTop = box.scrollHeight;
  });
  img.addEventListener('click', () => {
    const items = gallery || [m];
    openViewer(items, items.indexOf(m));
  });
  retryOnAuthError(img);
  return img;
}

// If a photo/video fails because the session token expired, refresh it once and retry.
function retryOnAuthError(node) {
  node.addEventListener(
    'error',
    async () => {
      if (await refreshTokens()) node.src = node.getAttribute('src') + '?r=' + Date.now();
    },
    { once: true },
  );
}

/* ---------- documents ---------- */
const DOC_ICONS = { pdf: '📕', doc: '📘', docx: '📘', odt: '📘', rtf: '📘', xls: '📗', xlsx: '📗', ods: '📗', csv: '📗', ppt: '📙', pptx: '📙', odp: '📙', zip: '🗜️' };
const docExt = (name) => (/\.([a-z0-9]+)$/i.exec(name || '')?.[1] || '').toLowerCase();
function documentCard(m) {
  const { media } = m;
  const ext = docExt(media.name);
  return el('a', {
    class: 'doc-card', href: media.url, download: media.name, title: `Download ${media.name}`,
    onclick: (e) => downloadDocument(e, m.chatId, media),
  },
  el('span', { class: 'doc-icon', text: DOC_ICONS[ext] || '📄' }),
  el('span', { class: 'doc-info' }, el('span', { class: 'doc-name', text: media.name }), el('span', { class: 'doc-size', text: `${ext.toUpperCase() || 'FILE'} · ${fmtSize(media.size)}` })),
  el('span', { class: 'doc-dl', 'aria-hidden': 'true', text: '⬇' }));
}
// In the Android app the phone's browser does the download, with a short-lived link (it isn't logged in).
async function downloadDocument(e, chatId, media) {
  if (!appUa) return; // browsers: the normal download link works
  e.preventDefault();
  try {
    const file = media.url.split('/').pop();
    const { url } = await api(`/media-link/${chatId}/${encodeURIComponent(file)}`);
    location.href = url;
  } catch (err) {
    toast(err.message, true);
  }
}

/* ---------- voice messages ---------- */
let playingAudio = null;
function voicePlayer(m) {
  const { media } = m;
  const audio = el('audio', { src: media.url, preload: 'none' });
  retryOnAuthError(audio);
  const total = media.duration || 0;
  const btn = el('button', { type: 'button', class: 'voice-play', 'aria-label': 'Play voice message', text: '▶' });
  const fill = el('span', { class: 'voice-fill' });
  const track = el('span', { class: 'voice-track' }, fill);
  const time = el('span', { class: 'voice-time', text: fmtDuration(total) });
  const known = () => (Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : total);
  const update = () => {
    const d = known();
    fill.style.width = d ? `${Math.min(100, (audio.currentTime / d) * 100)}%` : '0%';
    time.textContent = audio.paused && !audio.currentTime ? fmtDuration(total) : fmtDuration(audio.currentTime);
  };
  btn.addEventListener('click', (e) => {
    e.stopPropagation();
    if (audio.paused) {
      if (playingAudio && playingAudio !== audio) playingAudio.pause(); // one at a time
      playingAudio = audio;
      audio.play().catch(() => toast("Couldn't play this voice message", true));
    } else audio.pause();
  });
  track.addEventListener('click', (e) => {
    e.stopPropagation();
    const d = known();
    if (!d) return;
    const r = track.getBoundingClientRect();
    audio.currentTime = Math.max(0, Math.min(d, ((e.clientX - r.left) / r.width) * d));
    update();
  });
  audio.addEventListener('play', () => { btn.textContent = '❚❚'; btn.setAttribute('aria-label', 'Pause'); });
  audio.addEventListener('pause', () => { btn.textContent = '▶'; btn.setAttribute('aria-label', 'Play voice message'); });
  audio.addEventListener('ended', () => { audio.currentTime = 0; update(); });
  audio.addEventListener('timeupdate', update);
  return el('div', { class: 'voice' }, btn, track, time, audio);
}

/* ---------- albums: several photos/videos sent together ---------- */
function renderAlbum(a, mine, first, isGroup) {
  const items = a.album.items;
  const shown = items.slice(0, 4);
  const captionMsg = items.find((m) => m.content) || items[0];
  const grid = el('div', { class: `album n${shown.length}` },
    ...shown.map((m, i) => {
      const tile = el('button', { type: 'button', class: 'album-tile', 'aria-label': `Open ${m.media.kind === 'video' ? 'video' : 'photo'} ${i + 1} of ${items.length}` });
      if (m.media.kind === 'video') {
        tile.append(el('video', { src: m.media.url, preload: 'metadata', muted: true, playsinline: true }), el('span', { class: 'attach-play', text: '▶' }));
      } else {
        const img = el('img', { src: m.media.url, alt: '', loading: 'lazy' });
        retryOnAuthError(img);
        tile.append(img);
      }
      if (i === 3 && items.length > 4) tile.append(el('span', { class: 'album-more', text: `+${items.length - 4}` }));
      tile.addEventListener('click', (e) => {
        e.stopPropagation();
        openViewer(items, i);
      });
      return tile;
    }));
  // The rest of the bubble (caption, time, menu) works like a normal message, for the caption message.
  const node = renderMessage({ ...captionMsg, createdAt: a.createdAt, media: null, albumGrid: grid, albumItems: items }, mine, first, isGroup);
  return node;
}

function renderMessage(m, mine, first, isGroup) {
  const meta = fmtTime(m.createdAt) + (m.editedAt && !m.deleted ? ' · edited' : '');
  const bubble = el(
    'div',
    { class: `bubble${m.media || m.albumGrid ? ' has-media' : ''}${m.media ? ` kind-${m.media.kind}` : ''}`, title: new Date(m.createdAt).toLocaleString() },
    m.albumGrid || (m.media ? mediaElement(m, viewableIn(m.chatId)) : null),
    m.deleted
      ? el('div', { class: 'text deleted', text: m.deletedCount > 1 ? `🚫 ${m.deletedCount} messages were deleted` : '🚫 This message was deleted' })
      : m.content
        ? el('div', { class: 'text' }, ...linkify(m.content))
        : null,
    el('div', { class: 'meta', text: meta }),
  );
  if (!m.deleted) {
    // Right-click (desktop) or long-press (Android) opens the message menu; on phones a simple tap does too.
    bubble.addEventListener('contextmenu', (e) => {
      if (e.target.closest('img, video, audio')) return;
      e.preventDefault();
      openMessageSheet(m, mine);
    });
    bubble.addEventListener('click', (e) => {
      if (touchUI.matches && !e.target.closest('img, video, a, button')) openMessageSheet(m, mine);
    });
  }
  const actions =
    mine && !m.deleted
      ? el(
          'div',
          { class: 'msg-actions' },
          m.media?.kind === 'voice' ? null : el('button', { title: m.media || m.albumItems ? 'Edit caption' : 'Edit', 'aria-label': 'Edit message', text: '✎', onclick: () => startEdit(m) }),
          el('button', { class: 'del', title: 'Delete', 'aria-label': 'Delete message', text: '🗑', onclick: () => removeMessage(m) }),
        )
      : null;
  let side = null;
  if (isGroup && !mine) {
    if (first) {
      side = avatar({ id: m.senderId, username: m.sender }, 'xs msg-avatar clickable');
      side.title = `View ${m.sender}'s profile`;
      side.addEventListener('click', () => openProfile(m.senderId));
    } else side = el('div', { class: 'msg-avatar-spacer' });
  }
  return el(
    'div',
    { class: `msg${mine ? ' mine' : ''}${first ? ' first' : ''}${state.editingId === m.id ? ' editing' : ''}`, 'data-id': m.id },
    first && isGroup && !mine
      ? el('button', { type: 'button', class: 'sender', text: m.sender, title: `View ${m.sender}'s profile`, onclick: () => openProfile(m.senderId) })
      : null,
    el('div', { class: 'bubble-row' }, side, bubble, actions),
  );
}

function openMessageSheet(m, mine) {
  const items = [];
  if (m.content) {
    items.push(['📋 Copy text', async () => {
      try {
        await navigator.clipboard.writeText(m.content);
        toast('Copied');
      } catch {
        toast("Couldn't copy the text", true);
      }
    }]);
  }
  if (m.media?.kind === 'document') items.push(['⬇ Download', () => {
    const a = documentCard(m);
    a.click();
  }]);
  if (mine) {
    if (m.media?.kind !== 'voice') items.push([m.media || m.albumItems ? '✎ Edit caption' : '✎ Edit', () => startEdit(m)]);
    items.push([m.albumItems ? `🗑 Delete all ${m.albumItems.length}` : '🗑 Delete', () => removeMessage(m), 'danger']);
  }
  if (!items.length) return;
  openSheet(m.content || (m.albumItems ? `🖼️ ${m.albumItems.length} photos/videos` : messagePreview(m)), items);
}

// Bottom menu (centred on big screens). items: [label, action, 'danger'?]
function openSheet(title, items) {
  const sheet = $('#msg-sheet');
  $('#sheet-preview').textContent = title;
  $('#sheet-actions').replaceChildren(
    ...items.map(([label, run, cls]) =>
      el('button', { type: 'button', class: `sheet-btn${cls ? ' ' + cls : ''}`, text: label, onclick: () => { sheet.close(); run(); } }),
    ),
  );
  sheet.showModal();
}
$('#sheet-cancel').addEventListener('click', () => $('#msg-sheet').close());
$('#msg-sheet').addEventListener('click', (e) => {
  if (e.target.id === 'msg-sheet') $('#msg-sheet').close(); // tap outside the menu
});

// Apply a new/edited/deleted message coming from the server.
function applyMessage(msg, isNew = false) {
  const chat = state.chats.get(msg.chatId);
  if (!chat) {
    loadChats().catch(() => {});
    return;
  }
  if (state.messages.has(msg.chatId)) mergeMessages(msg.chatId, [msg]);
  if (!chat.lastMessage || msg.id >= chat.lastMessage.id) chat.lastMessage = msg;

  const viewing = state.activeId === msg.chatId && !document.hidden;
  if (isNew && msg.senderId !== state.me.id && !viewing) {
    state.unread.set(msg.chatId, (state.unread.get(msg.chatId) || 0) + 1);
  }
  // In the Android app in the background the phone's notification already makes a sound.
  if (isNew && msg.senderId !== state.me.id && !isArchived(msg.chatId) && !(appUa && document.hidden)) playSound(viewing ? 'soft' : 'chime');
  if (isNew && viewing && msg.senderId !== state.me.id) markRead(msg.chatId);
  if (state.activeId === msg.chatId) renderMessages(isNew && msg.senderId === state.me.id ? 'bottom' : 'auto');
  if (state.editingId === msg.id && msg.deleted) cancelEdit();
  renderChatList();
}

document.addEventListener('visibilitychange', () => {
  if (document.hidden || !state.activeId) return;
  androidApp?.clearChat?.(state.activeId); // its notification may have arrived while you were away
  if (state.unread.has(state.activeId)) {
    state.unread.delete(state.activeId);
    markRead(state.activeId);
    renderChatList();
  }
});

/* ---------- full-screen viewer: swipe / arrows between photos & videos ---------- */
// All photos/videos of a chat that are loaded, oldest first (single photos open inside this list).
function viewableIn(chatId) {
  return (state.messages.get(chatId) || []).filter(viewable);
}
const viewer = { items: [], i: 0 };
function openViewer(items, index) {
  viewer.items = items.filter(viewable);
  viewer.i = Math.max(0, viewer.items.indexOf(items[index]));
  showViewerItem();
  if (!$('#lightbox').open) $('#lightbox').showModal();
}
function showViewerItem() {
  const m = viewer.items[viewer.i];
  if (!m) return;
  const stage = $('#viewer-stage');
  stage.querySelector('video')?.pause();
  const node = m.media.kind === 'video'
    ? el('video', { src: m.media.url, controls: true, autoplay: true, playsinline: true })
    : el('img', { src: m.media.url, alt: m.content || 'Photo' });
  retryOnAuthError(node);
  stage.replaceChildren(node, m.content ? el('div', { class: 'viewer-caption', text: m.content }) : '');
  const many = viewer.items.length > 1;
  $('#viewer-count').textContent = many ? `${viewer.i + 1} / ${viewer.items.length}` : '';
  $('#viewer-prev').classList.toggle('hidden', !many || viewer.i === 0);
  $('#viewer-next').classList.toggle('hidden', !many || viewer.i === viewer.items.length - 1);
}
function stepViewer(d) {
  const next = viewer.i + d;
  if (next < 0 || next >= viewer.items.length) return;
  viewer.i = next;
  showViewerItem();
}
$('#viewer-prev').addEventListener('click', () => stepViewer(-1));
$('#viewer-next').addEventListener('click', () => stepViewer(1));
$('#lightbox').addEventListener('keydown', (e) => {
  if (e.key === 'ArrowLeft') stepViewer(-1);
  else if (e.key === 'ArrowRight') stepViewer(1);
});
$('#lightbox').addEventListener('click', (e) => {
  if (e.target.id === 'lightbox' || e.target.id === 'viewer-stage') $('#lightbox').close();
});
$('#lightbox').addEventListener('close', () => {
  $('#viewer-stage video')?.pause();
  $('#viewer-stage').replaceChildren();
});
// Swipe left/right on phones.
let swipeX = null;
$('#viewer-stage').addEventListener('touchstart', (e) => { swipeX = e.touches.length === 1 ? e.touches[0].clientX : null; }, { passive: true });
$('#viewer-stage').addEventListener('touchend', (e) => {
  if (swipeX == null) return;
  const dx = e.changedTouches[0].clientX - swipeX;
  swipeX = null;
  if (Math.abs(dx) > 50) stepViewer(dx < 0 ? 1 : -1);
}, { passive: true });

/* ---------- composer: send, edit, attachments ---------- */
const composer = $('#composer');
const input = $('#composer-input');

function autosize() {
  input.style.height = 'auto';
  if (input.scrollHeight) input.style.height = Math.min(input.scrollHeight, 160) + 'px'; // 0 = hidden
}
input.addEventListener('input', autosize);

input.addEventListener('keydown', (e) => {
  // On phones Enter makes a new line; the Send button sends.
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && !touchUI.matches) {
    e.preventDefault();
    composer.requestSubmit();
  } else if (e.key === 'Escape') {
    if (state.editingId) cancelEdit();
    else if (state.attachments.length) clearAttachment();
  } else if (e.key === 'ArrowUp' && !input.value && !state.editingId && !state.attachments.length) {
    // Quick-edit your last message
    const mine = (state.messages.get(state.activeId) || []).filter((m) => m.senderId === state.me.id && !m.deleted);
    if (mine.length) {
      e.preventDefault();
      startEdit(mine[mine.length - 1]);
    }
  }
});

composer.addEventListener('submit', async (e) => {
  e.preventDefault();
  if (!state.activeId || (state.uploading && state.activeId === state.uploadChat)) return;
  const text = input.value.trim();
  const chatId = state.activeId;
  const sendBtn = $('#send-btn');

  if (shownAttachments().length) return state.uploading ? toast('Wait until the other upload finishes', true) : sendAttachments(chatId, text);
  if (!text && !state.editingId) return;

  sendBtn.disabled = true;
  try {
    if (state.editingId) {
      const { message } = await api(`/messages/${state.editingId}`, { method: 'PATCH', body: { content: text } });
      cancelEdit();
      applyMessage(message);
    } else {
      input.value = '';
      autosize();
      try {
        const { message } = await api(`/chats/${chatId}/messages`, { method: 'POST', body: { content: text } });
        applyMessage(message, true);
      } catch (err) {
        // Put the text back where you wrote it, even if you've opened another chat meanwhile.
        if (state.activeId !== chatId) state.drafts.set(chatId, text);
        else if (!input.value) {
          input.value = text;
          autosize();
        }
        throw err;
      }
    }
  } catch (err) {
    toast(err.message, true);
  } finally {
    sendBtn.disabled = false;
    input.focus();
  }
});

function startEdit(m) {
  clearAttachment();
  state.editingId = m.id;
  input.value = m.content;
  autosize();
  $('#edit-banner').classList.remove('hidden');
  $('#edit-banner span').textContent = m.media ? '✎ Editing caption' : '✎ Editing message';
  $('#send-btn').textContent = 'Save';
  $('#attach-btn').disabled = true;
  input.focus();
  input.setSelectionRange(input.value.length, input.value.length);
  renderMessages('keep');
}

function cancelEdit() {
  if (!state.editingId) return;
  state.editingId = null;
  input.value = '';
  autosize();
  $('#edit-banner').classList.add('hidden');
  $('#send-btn').textContent = 'Send';
  $('#attach-btn').disabled = false;
  if (state.activeId) renderMessages('keep');
}
$('#cancel-edit').addEventListener('click', cancelEdit);

function removeMessage(m) {
  const all = m.albumItems || [m];
  const what = m.albumItems ? `All ${all.length} photos/videos` : m.media ? { voice: 'The voice message', document: 'The document' }[m.media.kind] || 'The photo/video' : 'The message';
  confirmAction({
    action: m.albumItems ? 'Delete album' : 'Delete message',
    detail: `${what} will be deleted for everyone in this chat.`,
    run: async () => {
      for (const x of all) {
        const { message } = await api(`/messages/${x.id}`, { method: 'DELETE' });
        applyMessage(message);
      }
    },
  });
}

/* ---------- attachments: up to 10 photos/videos/documents per send ---------- */
const DOC_EXTS = ['pdf', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'odt', 'ods', 'odp', 'rtf', 'zip', 'txt', 'csv', 'md'];
const LIMIT_DOC = 25 * 1024 * 1024;
const MAX_FILES = 10;
// In the Android app 📎 asks first: the photo picker (gallery + Google Photos) or the file picker (documents).
$('#attach-btn').addEventListener('click', () => {
  if (!appUa) return $('#file-input').click();
  openSheet('Send…', [
    ['🖼️ Photos & videos', () => $('#photo-input').click()],
    ['📄 Files & documents', () => $('#file-input').click()],
  ]);
});
for (const id of ['#file-input', '#photo-input']) {
  $(id).addEventListener('change', (e) => {
    const files = [...e.target.files];
    e.target.value = '';
    addAttachments(files);
  });
}
$('#attach-remove').addEventListener('click', clearAttachment);

// Paste screenshots straight into the message box.
input.addEventListener('paste', (e) => {
  const files = [...(e.clipboardData?.files || [])];
  if (files.length) {
    e.preventDefault();
    addAttachments(files);
  }
});

// Drag & drop onto the chat.
const chatView = $('#chat-view');
let dragDepth = 0;
chatView.addEventListener('dragenter', (e) => {
  if (![...e.dataTransfer.types].includes('Files')) return;
  dragDepth++;
  $('#drop-overlay').classList.remove('hidden');
});
chatView.addEventListener('dragleave', () => {
  if (--dragDepth <= 0) {
    dragDepth = 0;
    $('#drop-overlay').classList.add('hidden');
  }
});
chatView.addEventListener('dragover', (e) => e.preventDefault());
chatView.addEventListener('drop', (e) => {
  e.preventDefault();
  dragDepth = 0;
  $('#drop-overlay').classList.add('hidden');
  addAttachments([...e.dataTransfer.files]);
});

function addAttachments(files) {
  if (!files.length) return;
  if (state.uploading) return toast('Wait until the other upload finishes', true);
  cancelEdit();
  for (const file of files) {
    if (state.attachments.length >= MAX_FILES) {
      toast(`You can send up to ${MAX_FILES} files at once`, true);
      break;
    }
    const isImage = file.type.startsWith('image/');
    const isVideo = file.type.startsWith('video/');
    const name = file.name || (isImage ? 'Photo' : 'File');
    const isDoc = !isImage && !isVideo && DOC_EXTS.includes(docExt(name));
    if (!isImage && !isVideo && !isDoc) {
      toast(`"${name}" can't be sent. Photos, videos and documents (PDF, Word, Excel, PowerPoint, TXT, CSV, ZIP…) work.`, true);
      continue;
    }
    if (isDoc && file.size > LIMIT_DOC) {
      toast(`Documents can be at most 25 MB ("${name}" is ${fmtSize(file.size)})`, true);
      continue;
    }
    if (isDoc) {
      state.attachments.push({ file, url: '', isImage: false, isDoc: true });
      continue;
    }
    if (isVideo && file.size > LIMIT_VIDEO) {
      toast(`Videos can be at most 25 MB ("${name}" is ${fmtSize(file.size)})`, true);
      continue;
    }
    if (isImage && file.size > 40 * 1024 * 1024) {
      toast(`"${name}" is too big`, true);
      continue;
    }
    state.attachments.push({ file, url: URL.createObjectURL(file), isImage });
  }
  renderAttachments();
  if (state.attachments.length && !touchUI.matches) input.focus();
}

function removeAttachment(item) {
  if (state.uploading) return;
  if (item.url) URL.revokeObjectURL(item.url);
  state.attachments = state.attachments.filter((a) => a !== item);
  renderAttachments();
}

// While files are being sent, they are shown only in the chat they are going to.
const uploadElsewhere = () => state.uploading && state.uploadChat !== null && state.uploadChat !== state.activeId;
const shownAttachments = () => (uploadElsewhere() ? [] : state.attachments);
function syncComposerBusy() {
  const here = state.uploading && state.uploadChat === state.activeId;
  $('#send-btn').disabled = here;
  $('#attach-remove').disabled = here;
  $('#attach-btn').disabled = here || !!state.editingId;
}
function renderAttachments() {
  const list = shownAttachments();
  syncComposerBusy();
  $('#attach-preview').classList.toggle('hidden', !list.length);
  input.placeholder = list.length ? 'Add a caption…' : 'Write a message…';
  autosize();
  $('#attach-thumb').replaceChildren(
    ...list.map((a) =>
      el(
        'div',
        { class: 'attach-item' },
        a.isDoc ? el('span', { class: 'attach-doc', title: a.file.name }, el('span', { text: DOC_ICONS[docExt(a.file.name)] || '📄' }), el('small', { text: docExt(a.file.name).toUpperCase() }))
          : a.isImage ? el('img', { src: a.url, alt: '' }) : el('video', { src: a.url, muted: true, preload: 'metadata' }),
        a.isImage || a.isDoc ? null : el('span', { class: 'attach-play', text: '▶' }),
        el('button', {
          type: 'button', class: 'attach-x', title: 'Remove', 'aria-label': 'Remove', text: '×',
          disabled: state.uploading, onclick: () => removeAttachment(a),
        }),
      ),
    ),
  );
  if (!list.length) return;
  const photos = list.filter((a) => a.isImage).length;
  const docs = list.filter((a) => a.isDoc).length;
  const videos = list.length - photos - docs;
  const parts = [];
  if (photos) parts.push(`${photos} photo${photos > 1 ? 's' : ''}`);
  if (videos) parts.push(`${videos} video${videos > 1 ? 's' : ''}`);
  if (docs) parts.push(docs === 1 ? list.find((a) => a.isDoc).file.name : `${docs} documents`);
  $('#attach-name').textContent = parts.join(' + ');
  const total = list.reduce((n, a) => n + a.file.size, 0);
  $('#attach-size').textContent = state.uploading ? state.uploadText : `${fmtSize(total)}${list.length < MAX_FILES ? ' · 📎 to add more' : ''}`;
}

function clearAttachment() {
  if (state.uploading) return;
  for (const a of state.attachments) if (a.url) URL.revokeObjectURL(a.url);
  state.attachments = [];
  $('#upload-progress').classList.add('hidden');
  renderAttachments();
}

// Big photos are shrunk to max 2560 px before upload (saves storage and data).
async function prepareImage(file) {
  if (!/^image\/(jpeg|png|webp)$/.test(file.type)) return file; // GIFs etc. stay untouched
  let bmp;
  try {
    bmp = await createImageBitmap(file);
  } catch {
    return file;
  }
  const scale = Math.min(1, 2560 / Math.max(bmp.width, bmp.height));
  if (scale === 1 && file.size <= 3 * 1024 * 1024) {
    bmp.close();
    return file;
  }
  const c = document.createElement('canvas');
  c.width = Math.round(bmp.width * scale);
  c.height = Math.round(bmp.height * scale);
  const g = c.getContext('2d');
  g.fillStyle = '#fff';
  g.fillRect(0, 0, c.width, c.height);
  g.imageSmoothingQuality = 'high';
  g.drawImage(bmp, 0, 0, c.width, c.height);
  bmp.close();
  const blob = await new Promise((r) => c.toBlob(r, 'image/jpeg', 0.85));
  if (!blob || blob.size >= file.size) return file;
  return new File([blob], (file.name || 'photo').replace(/\.\w+$/, '') + '.jpg', { type: 'image/jpeg' });
}

function xhrUpload(url, formData, onProgress) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', url);
    xhr.withCredentials = true;
    xhr.responseType = 'json';
    xhr.upload.onprogress = (e) => e.lengthComputable && onProgress(e.loaded / e.total);
    xhr.onload = () => resolve({ status: xhr.status, data: xhr.response || {} });
    xhr.onerror = () => reject(new Error('Upload failed. Check your connection.'));
    xhr.send(formData);
  });
}

// Upload one file as one message. Returns the message, or null if the login ended.
// extra: { album } for photos/videos sent together, { kind: 'voice', duration } for voice messages.
async function uploadOne(chatId, file, caption, onProgress, extra = {}) {
  if (file.type.startsWith('image/')) file = await prepareImage(file);
  if (file.type.startsWith('image/') && file.size > LIMIT_IMAGE) throw new Error('Photos can be at most 10 MB');
  const form = () => {
    const f = new FormData();
    f.append('caption', caption);
    for (const [k, v] of Object.entries(extra)) f.append(k, String(v));
    f.append('file', file, file.name || 'upload'); // last: the server reads the other fields first
    return f;
  };
  const url = `/api/chats/${chatId}/media`;
  let res = await xhrUpload(url, form(), onProgress);
  if (res.status === 401 && (await refreshTokens())) res = await xhrUpload(url, form(), onProgress);
  if (res.status === 401) {
    resetToAuth();
    return null;
  }
  if (res.status >= 400) throw new Error(res.data?.error || `Upload failed (${res.status})`);
  return res.data.message;
}

// Sends each file as its own message, in order. The caption goes with the first one.
// Two or more photos/videos share an album id, so they show as one album.
async function sendAttachments(chatId, caption) {
  const items = [...state.attachments];
  const visual = items.filter((a) => !a.isDoc);
  const album = visual.length > 1 ? crypto.randomUUID() : null;
  state.uploading = true;
  state.uploadChat = chatId;
  state.uploadText = 'Sending…';
  renderAttachments(); // greys out the buttons
  $('#upload-progress').classList.remove('hidden');
  const bar = $('#upload-bar');
  bar.style.width = '0%';
  let sent = 0;
  try {
    for (const [i, a] of items.entries()) {
      state.uploadText = items.length > 1 ? `Sending ${i + 1} of ${items.length}…` : 'Sending…';
      if (!uploadElsewhere()) $('#attach-size').textContent = state.uploadText;
      const message = await uploadOne(chatId, a.file, sent === 0 ? caption : '', (p) => {
        bar.style.width = `${Math.round(((i + p) / items.length) * 100)}%`;
      }, album && !a.isDoc ? { album } : {});
      if (!message) return;
      sent++;
      if (a.url) URL.revokeObjectURL(a.url);
      state.attachments = state.attachments.filter((x) => x !== a);
      if (sent === 1) {
        if (state.activeId === chatId) {
          input.value = '';
          autosize();
        } else if (state.drafts.get(chatId)?.trim() === caption) state.drafts.delete(chatId); // the caption went
      }
      applyMessage(message, true);
    }
  } catch (err) {
    const rest = state.activeId === chatId ? 'the rest are still here' : 'send the rest again';
    toast(sent ? `${err.message} (${sent} of ${items.length} sent, ${rest})` : err.message, true);
  } finally {
    state.uploading = false;
    state.uploadChat = null;
    $('#upload-progress').classList.add('hidden');
    // Unsent files never follow you into another chat.
    if (state.activeId !== chatId) clearAttachment();
    else renderAttachments();
  }
}

/* ---------- voice messages: 🎤 → record → Send ---------- */
const MAX_VOICE_SEC = 5 * 60;
const rec = { recorder: null, stream: null, chunks: [], start: 0, timer: null, cancelled: false, chatId: null };
function voiceMime() {
  for (const t of ['audio/webm;codecs=opus', 'audio/ogg;codecs=opus', 'audio/mp4', 'audio/webm'])
    if (window.MediaRecorder?.isTypeSupported?.(t)) return t;
  return '';
}
function showRecording(on) {
  $('#rec-bar').classList.toggle('hidden', !on);
  composer.classList.toggle('hidden', on);
}
async function startRecording() {
  if (rec.recorder || rec.starting || state.uploading || !state.activeId) return;
  if (!navigator.mediaDevices?.getUserMedia || !window.MediaRecorder) return toast("This browser can't record voice messages", true);
  const chatId = state.activeId;
  let stream;
  rec.starting = true; // a double tap must not start a second recorder
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
  } catch (err) {
    const denied = err?.name === 'NotAllowedError' || err?.name === 'SecurityError';
    return toast(denied ? 'Allow the microphone to record voice messages (in the browser or phone settings)' : 'No microphone found', true);
  } finally {
    rec.starting = false;
  }
  if (state.activeId !== chatId) return stream.getTracks().forEach((t) => t.stop()); // left while it was asking
  rec.stream = stream;
  const mimeType = voiceMime();
  rec.recorder = new MediaRecorder(rec.stream, mimeType ? { mimeType, audioBitsPerSecond: 32000 } : undefined);
  rec.chunks = [];
  rec.cancelled = false;
  rec.chatId = chatId;
  rec.recorder.addEventListener('dataavailable', (e) => e.data.size && rec.chunks.push(e.data));
  rec.recorder.addEventListener('stop', finishRecording);
  rec.recorder.start(1000);
  rec.start = Date.now();
  $('#rec-time').textContent = '0:00';
  rec.timer = setInterval(() => {
    const sec = (Date.now() - rec.start) / 1000;
    $('#rec-time').textContent = fmtDuration(sec);
    if (sec >= MAX_VOICE_SEC) stopRecording(false); // max length: sends what you have
  }, 250);
  showRecording(true);
}
const recording = () => !!rec.recorder && !rec.cancelled;
// Leaving the chat would throw the recording away, so ask first.
function leaveRecording(then) {
  if (!recording()) return then();
  confirmAction({
    title: 'Delete this recording?',
    detail: 'You are still recording a voice message. Leaving the chat throws it away.',
    action: 'Delete',
    cancel: 'Keep recording',
    run: async () => {
      stopRecording(true);
      then();
    },
  });
}
function stopRecording(cancel) {
  if (!rec.recorder) return;
  rec.cancelled = cancel;
  clearInterval(rec.timer);
  if (rec.recorder.state !== 'inactive') rec.recorder.stop();
}
async function finishRecording() {
  const duration = Math.round((Date.now() - rec.start) / 1000);
  const type = rec.recorder.mimeType || 'audio/webm';
  rec.stream?.getTracks().forEach((t) => t.stop());
  const { chunks, cancelled, chatId } = rec;
  Object.assign(rec, { recorder: null, stream: null, chunks: [], timer: null });
  showRecording(false);
  if (cancelled) return;
  if (duration < 1 || !chunks.length) return toast('Hold on a little longer: that recording was too short', true);
  const ext = type.includes('mp4') ? 'm4a' : type.includes('ogg') ? 'ogg' : 'weba';
  const file = new File(chunks, `voice-message.${ext}`, { type: type.split(';')[0] });
  try {
    await sendVoice(chatId, file, duration);
  } catch (err) {
    // Keep the recording: offer to send it again.
    confirmAction({
      title: 'Voice message not sent',
      action: 'Send again',
      cancel: 'Delete recording',
      safe: true,
      detail: `Your ${fmtDuration(duration)} voice message was not sent. ${err.message}`,
      run: () => sendVoice(chatId, file, duration),
    });
  }
}
async function sendVoice(chatId, file, duration) {
  state.uploading = true;
  state.uploadChat = null; // a voice message has no file preview
  $('#voice-btn').disabled = true;
  try {
    const message = await uploadOne(chatId, file, '', () => {}, { kind: 'voice', duration });
    if (message) applyMessage(message, true);
  } finally {
    state.uploading = false;
    $('#voice-btn').disabled = false;
  }
}
$('#voice-btn').addEventListener('click', startRecording);
$('#rec-send').addEventListener('click', () => stopRecording(false));
$('#rec-cancel').addEventListener('click', () => stopRecording(true));

/* ===================== Friends ===================== */
async function loadFriends() {
  state.friends = await api('/friends');
  renderFriends();
}

function personRow(user, ...buttons) {
  const who = el(
    'button',
    { type: 'button', class: 'person-who', title: `View ${user.username}'s profile`, onclick: () => openProfile(user.id) },
    avatar(user, 'sm'),
    el('span', { class: 'pname', text: user.username }),
  );
  return el('li', { class: 'person' }, who, el('div', { class: 'acts' }, buttons));
}

function smallBtn(label, onclick, extra = '') {
  return el('button', { class: `btn ghost small ${extra}`, text: label, onclick });
}

const friendBusy = new Set(); // a double tap must not send the same request twice
async function friendAction(userId, fn) {
  if (friendBusy.has(userId)) return;
  friendBusy.add(userId);
  try {
    await fn();
    await loadFriends();
  } catch (err) {
    toast(err.message, true);
    throw err;
  } finally {
    friendBusy.delete(userId);
  }
}

function renderFriends() {
  if (!state.friends) return;
  const searching = !!$('#friend-search').value.trim();
  const friends = state.friends.friends.filter(friendMatch);
  const incoming = state.friends.incoming.filter(friendMatch);
  const outgoing = state.friends.outgoing.filter(friendMatch);
  const emptyLi = (text) => el('li', { class: 'empty', text: searching ? 'Nobody with that name' : text });
  $('#friend-search').classList.toggle('hidden', state.friends.friends.length + state.friends.incoming.length + state.friends.outgoing.length < 2);

  $('#incoming-list').replaceChildren(
    ...(incoming.length
      ? incoming.map((u) =>
          personRow(
            u,
            el('button', { class: 'btn primary small', text: 'Accept', onclick: () => friendAction(u.id, () => api(`/friends/${u.id}/accept`, { method: 'POST' })).catch(() => {}) }),
            smallBtn('Decline', () => friendAction(u.id, () => api(`/friends/${u.id}`, { method: 'DELETE' })).catch(() => {})),
          ),
        )
      : [emptyLi('No pending requests')]),
  );

  $('#outgoing-list').replaceChildren(
    ...(outgoing.length
      ? outgoing.map((u) => personRow(u, smallBtn('Cancel', () => friendAction(u.id, () => api(`/friends/${u.id}`, { method: 'DELETE' })).catch(() => {}))))
      : [emptyLi('No sent requests')]),
  );

  $('#friend-list').replaceChildren(
    ...(friends.length
      ? friends.map((u) =>
          personRow(
            u,
            el('button', { class: 'btn primary small', text: 'Message', onclick: () => startDirect(u.id) }),
            smallBtn(
              'Remove',
              () =>
                confirmAction({
                  action: 'Remove friend',
                  detail: `${u.username} will be removed from your friends. You won't be able to message each other until you're friends again.`,
                  run: () => friendAction(u.id, () => api(`/friends/${u.id}`, { method: 'DELETE' })),
                }),
              'danger',
            ),
          ),
        )
      : [emptyLi('No friends yet. Add someone by their username above.')]),
  );

  const badge = $('#req-badge');
  badge.textContent = String(incoming.length);
  badge.classList.toggle('hidden', !incoming.length);
}

$('#add-friend-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const form = e.target;
  const msg = $('#friend-msg');
  const username = form.username.value.trim();
  const button = form.querySelector('[type=submit], button');
  if (!username || button.disabled) return;
  button.disabled = true;
  msg.classList.remove('err');
  try {
    const res = await api('/friends/request', { method: 'POST', body: { username } });
    msg.textContent = res.status === 'accepted' ? `You and ${res.user.username} are now friends! 🎉` : `Friend request sent to ${res.user.username}`;
    form.reset();
    await loadFriends();
  } catch (err) {
    msg.textContent = err.message;
    msg.classList.add('err');
  } finally {
    button.disabled = false;
  }
});

async function startDirect(userId) {
  try {
    const { chat } = await api('/chats/direct', { method: 'POST', body: { userId } });
    state.chats.set(chat.id, chat);
    setTab('chats');
    openChat(chat.id);
  } catch (err) {
    toast(err.message, true);
  }
}

/* ===================== Group dialogs ===================== */
const groupDialog = $('#group-dialog');
const memberDialog = $('#member-dialog');
$$('[data-close]').forEach((b) => b.addEventListener('click', () => b.closest('dialog').close()));

$('#new-group-btn').addEventListener('click', () => {
  const form = $('#group-form');
  form.reset();
  $('#group-error').textContent = '';
  const { friends } = state.friends;
  $('#group-friends').replaceChildren(
    ...(friends.length
      ? friends.map((u) => el('label', {}, el('input', { type: 'checkbox', value: u.id }), avatar(u, 'sm'), u.username))
      : [el('div', { class: 'empty', text: 'Add some friends first to create a group.' })]),
  );
  groupDialog.showModal();
  form.name.focus();
});

$('#group-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const form = e.target;
  const name = form.name.value.trim();
  const memberIds = $$('#group-friends input:checked').map((i) => Number(i.value));
  const err = $('#group-error');
  if (!name) return (err.textContent = 'Give your group a name');
  if (!memberIds.length) return (err.textContent = 'Pick at least one friend');
  const button = form.querySelector('[type=submit]');
  if (button.disabled) return;
  button.disabled = true;
  try {
    const { chat } = await api('/chats/group', { method: 'POST', body: { name, memberIds } });
    state.chats.set(chat.id, chat);
    groupDialog.close();
    setTab('chats');
    openChat(chat.id);
  } catch (ex) {
    err.textContent = ex.message;
  } finally {
    button.disabled = false;
  }
});

function openAddMember(chatId) {
  const chat = state.chats.get(chatId);
  if (!chat) return;
  const inChat = new Set(chat.members.map((m) => m.id));
  const candidates = state.friends.friends.filter((f) => !inChat.has(f.id));
  $('#member-error').textContent = '';
  $('#member-candidates').replaceChildren(
    ...(candidates.length
      ? candidates.map((u) =>
          el(
            'li',
            { class: 'person' },
            avatar(u, 'sm'),
            el('span', { class: 'pname', text: u.username }),
            el('button', {
              class: 'btn primary small',
              text: 'Add',
              onclick: async (ev) => {
                ev.target.disabled = true;
                try {
                  const { chat: updated } = await api(`/chats/${chat.id}/members`, { method: 'POST', body: { userId: u.id } });
                  state.chats.set(updated.id, updated);
                  renderChatHeader();
                  renderChatList();
                  ev.target.closest('li').remove();
                  toast(`${u.username} was added to the group`);
                } catch (err) {
                  $('#member-error').textContent = err.message;
                  ev.target.disabled = false;
                }
              },
            }),
          ),
        )
      : [el('li', { class: 'empty', text: 'All your friends are already in this group.' })]),
  );
  memberDialog.showModal();
}

function leaveGroup(chatId) {
  const chat = state.chats.get(chatId);
  if (!chat) return;
  confirmAction({
    action: 'Leave group',
    detail: `You'll leave "${chat.name}" and stop getting its messages. A friend in the group can add you back.`,
    run: async () => {
      await api(`/chats/${chat.id}/leave`, { method: 'POST' });
      $('#group-info-dialog').close();
      removeChat(chat.id);
    },
  });
}

/* ---------- Group info ---------- */
function openGroupInfo(chatId, focus) {
  const chat = state.chats.get(chatId);
  if (!chat?.isGroup) return;
  state.giChatId = chatId;
  $('#gi-name').value = chat.name;
  $('#gi-about').value = chat.about || '';
  renderGroupInfo();
  $('#group-info-dialog').showModal();
  if (focus === 'name') {
    $('#gi-name').focus();
    $('#gi-name').select();
  }
}

function renderGroupInfo() {
  const chat = state.chats.get(state.giChatId);
  if (!chat) return $('#group-info-dialog').close();
  $('#gi-photo').replaceChildren(chatAvatar(chat, 'xl'));
  $('#gi-photo-remove').classList.toggle('hidden', !chat.photoV);
  // Only overwrite the fields if the user isn't editing them.
  if (!giDirty()) {
    $('#gi-name').value = chat.name;
    $('#gi-about').value = chat.about || '';
  }
  updateGroupInfoForm();
  const iAmAdmin = chat.createdBy === state.me.id;
  $('#gi-members-title').textContent = `${chat.members.length} member${chat.members.length === 1 ? '' : 's'}`;
  $('#gi-members').replaceChildren(
    ...chat.members.map((u) => {
      const tags = [];
      if (u.id === chat.createdBy) tags.push(el('span', { class: 'tag', text: 'Admin' }));
      if (u.id === state.me.id) tags.push(el('span', { class: 'tag muted-tag', text: 'You' }));
      const remove =
        iAmAdmin && u.id !== state.me.id
          ? smallBtn('Remove', () =>
              confirmAction({
                action: 'Remove from group',
                detail: `${u.username} will be removed from "${chat.name}". They can be added back later.`,
                run: async () => {
                  const { chat: updated } = await api(`/chats/${chat.id}/remove`, { method: 'POST', body: { userId: u.id } });
                  applyChat(updated);
                },
              }), 'danger')
          : null;
      return personRow(u, ...tags, remove);
    }),
  );
  $('#gi-created').textContent = `Created ${new Date(chat.createdAt).toLocaleDateString(undefined, { day: 'numeric', month: 'long', year: 'numeric' })}`;
}

function giDirty() {
  const chat = state.chats.get(state.giChatId);
  return !!chat && ($('#gi-name').value.trim() !== chat.name || $('#gi-about').value.trim() !== (chat.about || ''));
}
function updateGroupInfoForm() {
  const len = [...$('#gi-about').value].length;
  $('#gi-count').textContent = `${len} / 300`;
  $('#gi-count').classList.toggle('over', len > 300);
  $('#gi-save').disabled = !giDirty() || !$('#gi-name').value.trim() || len > 300;
}
$('#gi-name').addEventListener('input', updateGroupInfoForm);
$('#gi-about').addEventListener('input', updateGroupInfoForm);

function applyChat(chat) {
  const prev = state.chats.get(chat.id);
  if (prev?.lastMessage && (!chat.lastMessage || prev.lastMessage.id > chat.lastMessage.id)) chat.lastMessage = prev.lastMessage;
  state.chats.set(chat.id, chat);
  renderChatList();
  if (state.activeId === chat.id) renderChatHeader();
  if ($('#group-info-dialog').open && state.giChatId === chat.id) renderGroupInfo();
}

$('#gi-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const chat = state.chats.get(state.giChatId);
  if (!chat || $('#gi-save').disabled) return;
  $('#gi-save').disabled = true;
  try {
    const { chat: updated } = await api(`/chats/${chat.id}`, {
      method: 'PATCH',
      body: { name: $('#gi-name').value, about: $('#gi-about').value },
    });
    $('#gi-name').value = updated.name;
    $('#gi-about').value = updated.about || '';
    applyChat(updated);
    toast('Group info saved');
  } catch (err) {
    toast(err.message, true);
    updateGroupInfoForm();
  }
});

function pickGroupPhoto(chatId) {
  state.giChatId = chatId;
  $('#gi-photo-input').click();
}
$('#gi-photo-btn').addEventListener('click', () => $('#gi-photo-input').click());
$('#gi-photo-input').addEventListener('change', async (e) => {
  const file = e.target.files[0];
  e.target.value = '';
  const chatId = state.giChatId;
  if (!file || !chatId) return;
  const btn = $('#gi-photo-btn');
  btn.disabled = true;
  try {
    const blob = await makeAvatar(file); // cropped to a square, 125x125
    const { chat } = await api(`/chats/${chatId}/photo`, { method: 'PUT', raw: blob, contentType: 'image/jpeg' });
    applyChat(chat);
    toast('Group photo updated');
  } catch (err) {
    toast(err.message, true);
  } finally {
    btn.disabled = false;
  }
});
$('#gi-photo-remove').addEventListener('click', () => {
  const chatId = state.giChatId;
  confirmAction({
    action: 'Remove group photo',
    detail: 'The group photo will be replaced by the group icon for everyone.',
    run: async () => applyChat((await api(`/chats/${chatId}/photo`, { method: 'DELETE' })).chat),
  });
});
$('#gi-add').addEventListener('click', () => openAddMember(state.giChatId));
$('#gi-leave').addEventListener('click', () => leaveGroup(state.giChatId));

function removeChat(id) {
  if (state.giChatId === id) $('#group-info-dialog').close();
  state.chats.delete(id);
  state.messages.delete(id);
  state.unread.delete(id);
  if (state.activeId === id) closeChat();
  renderChatList();
}

/* ===================== Settings ===================== */
const settingsDialog = $('#settings-dialog');

function renderSettingsProfile() {
  $('#settings-avatar-wrap').replaceChildren(avatar(state.me, 'xl'));
  $('#settings-username').textContent = state.me.username;
  $('#settings-email').textContent = state.me.email || '';
  $('#about-input').value = state.me.about || '';
  updateAboutCounter();
  renderEmailSettings();
  // "Remove photo" only makes sense when you uploaded one.
  const removeBtn = $('#remove-avatar-btn');
  removeBtn.disabled = !state.me.hasAvatar;
  removeBtn.title = state.me.hasAvatar ? '' : "You haven't added a photo yet";
  renderUsernameForm();
  renderBackgroundOptions();
  $('#sound-toggle').checked = soundOn();
}

/* ---------- About me ---------- */
const MAX_ABOUT = 300;
function updateAboutCounter() {
  const text = $('#about-input').value;
  const len = [...text].length;
  $('#about-count').textContent = `${len} / ${MAX_ABOUT}`;
  $('#about-count').classList.toggle('over', len > MAX_ABOUT);
  $('#about-save').disabled = text.trim() === (state.me.about || '') || len > MAX_ABOUT;
}
$('#about-input').addEventListener('input', updateAboutCounter);
$('#about-save').addEventListener('click', async () => {
  const btn = $('#about-save');
  btn.disabled = true;
  try {
    const { about } = await api('/me/about', { method: 'PUT', body: { about: $('#about-input').value } });
    state.me.about = about;
    $('#about-input').value = about;
    toast('"About me" saved');
  } catch (err) {
    toast(err.message, true);
  }
  updateAboutCounter();
});

/* ---------- Profile card ---------- */
let profileShownId = null;
async function openProfile(userId) {
  if (!userId) return;
  const dialog = $('#profile-dialog');
  profileShownId = userId;
  let profile;
  try {
    ({ profile } = await api(`/users/${userId}/profile`));
  } catch (err) {
    if (dialog.open && profileShownId === userId) dialog.close(); // the account is gone
    toast(err.message, true);
    return;
  }
  if (profileShownId !== userId) return; // another profile was opened meanwhile
  $('#profile-avatar').replaceChildren(avatar(profile, 'xl'));
  $('#profile-name').textContent = profile.username;
  const since = new Date(profile.memberSince).toLocaleDateString(undefined, { year: 'numeric', month: 'long' });
  $('#profile-tag').textContent = `${profile.isMe ? 'This is you · ' : profile.isFriend ? 'Friend · ' : ''}Member since ${since}`;
  const aboutEl = $('#profile-about');
  aboutEl.textContent = profile.about || (profile.isMe ? "You haven't written anything yet." : `${profile.username} hasn't written anything yet.`);
  aboutEl.classList.toggle('empty', !profile.about);
  $('#profile-groups').textContent = profile.sharedGroups.length
    ? `Groups you're both in: ${profile.sharedGroups.join(', ')}`
    : '';

  const actions = [];
  if (profile.isMe) {
    actions.push(el('button', { type: 'button', class: 'btn primary', text: '✎ Edit my profile', onclick: () => {
      dialog.close();
      renderSettingsProfile();
      settingsDialog.showModal();
      $('#about-input').focus();
    } }));
  } else if (profile.isFriend) {
    const inThisDm = (() => {
      const chat = state.chats.get(state.activeId);
      return chat && !chat.isGroup && !chat.isSelf && chat.members.some((m) => m.id === profile.id);
    })();
    if (!inThisDm)
      actions.push(el('button', { type: 'button', class: 'btn primary', text: '💬 Message', onclick: () => {
        dialog.close();
        startDirect(profile.id);
      } }));
  } else {
    const pending = state.friends?.outgoing?.some((u) => u.id === profile.id);
    const incoming = state.friends?.incoming?.some((u) => u.id === profile.id);
    actions.push(el('button', {
      type: 'button', class: 'btn primary', disabled: pending,
      text: pending ? 'Friend request sent' : incoming ? '✓ Accept friend request' : '+ Add friend',
      onclick: async (e) => {
        const button = e.currentTarget;
        button.disabled = true;
        try {
          const res = await api('/friends/request', { method: 'POST', body: { username: profile.username } });
          toast(res.status === 'accepted' ? `You and ${profile.username} are now friends! 🎉` : `Friend request sent to ${profile.username}`);
          await loadFriends();
          openProfile(profile.id);
        } catch (err) {
          toast(err.message, true);
          button.disabled = false;
        }
      },
    }));
  }
  $('#profile-actions').replaceChildren(...actions);
  if (!dialog.open) dialog.showModal();
}
$('#profile-dialog').addEventListener('close', () => (profileShownId = null));
$('#profile-dialog').addEventListener('click', (e) => {
  if (e.target.id === 'profile-dialog') $('#profile-dialog').close(); // click outside the card
});
$('#chat-header-who').addEventListener('click', () => {
  const chat = state.chats.get(state.activeId);
  if (chat?.isGroup) openGroupInfo(chat.id);
  else openProfile(headerProfileTarget());
});
$('#me-who').addEventListener('click', () => openProfile(state.me.id));

$('#settings-btn').addEventListener('click', async () => {
  try {
    Object.assign(state.me, (await api('/me')).user);
  } catch {
    /* ignore */
  }
  renderSettingsProfile();
  settingsDialog.showModal();
});

/* ---------- avatar: cropped to a square and scaled to 125x125 automatically ---------- */
async function makeAvatar(file) {
  let bmp;
  try {
    bmp = await createImageBitmap(file);
  } catch {
    throw new Error("Couldn't read that image. Try a JPG or PNG.");
  }
  const s = Math.min(bmp.width, bmp.height);
  const sx = (bmp.width - s) / 2;
  const sy = (bmp.height - s) / 2;
  // Halve the size step by step for a sharper, smoother result.
  let src = null;
  let size = s;
  while (size / 2 > 125) {
    const c = document.createElement('canvas');
    c.width = c.height = Math.round(size / 2);
    const g = c.getContext('2d');
    g.imageSmoothingQuality = 'high';
    if (src) g.drawImage(src, 0, 0, c.width, c.height);
    else g.drawImage(bmp, sx, sy, s, s, 0, 0, c.width, c.height);
    src = c;
    size = c.width;
  }
  const out = document.createElement('canvas');
  out.width = out.height = 125;
  const g = out.getContext('2d');
  g.fillStyle = '#fff';
  g.fillRect(0, 0, 125, 125);
  g.imageSmoothingQuality = 'high';
  if (src) g.drawImage(src, 0, 0, 125, 125);
  else g.drawImage(bmp, sx, sy, s, s, 0, 0, 125, 125);
  bmp.close();
  return new Promise((res, rej) => out.toBlob((b) => (b ? res(b) : rej(new Error('Could not process image'))), 'image/jpeg', 0.9));
}

function bumpAvatar(userId, v) {
  state.avatarVer.set(userId, v);
  $$(`img[data-avatar-id="${userId}"]`).forEach((img) => (img.src = avatarUrl(userId)));
}

$('#change-avatar-btn').addEventListener('click', () => $('#avatar-input').click());
$('#avatar-input').addEventListener('change', async (e) => {
  const file = e.target.files[0];
  e.target.value = '';
  if (!file) return;
  const btn = $('#change-avatar-btn');
  btn.disabled = true;
  try {
    const blob = await makeAvatar(file);
    const { v } = await api('/me/avatar', { method: 'PUT', raw: blob, contentType: 'image/jpeg' });
    state.me.hasAvatar = true;
    bumpAvatar(state.me.id, v);
    renderMe();
    renderSettingsProfile();
    toast('Profile photo updated');
  } catch (err) {
    toast(err.message, true);
  } finally {
    btn.disabled = false;
  }
});

$('#remove-avatar-btn').addEventListener('click', () =>
  confirmAction({
    action: 'Remove photo',
    detail: 'Your profile photo will be replaced by your initial.',
    run: async () => {
      const { v } = await api('/me/avatar', { method: 'DELETE' });
      state.me.hasAvatar = false;
      bumpAvatar(state.me.id, v);
      renderMe();
      renderSettingsProfile();
    },
  }),
);

/* ---------- log out / delete account ---------- */
$('#logout-btn').addEventListener('click', () =>
  confirmAction({
    action: 'Log out',
    detail: "You'll need your username or email and password to log back in.",
    run: async () => {
      try {
        await forgetAndroidPush();
        await api('/auth/logout', { method: 'POST' });
      } catch {
        /* log out locally anyway */
      }
      resetToAuth();
    },
  }),
);

$('#delete-account-btn').addEventListener('click', () =>
  confirmAction({
    action: 'Delete account',
    detail:
      'This permanently deletes your account, your messages, photos, videos, direct chats and friends. This cannot be undone.',
    password: true,
    run: async (password) => {
      await api('/me/delete', { method: 'POST', body: { password } });
      resetToAuth();
      toast('Your account was deleted. Bye! 👋');
    },
  }),
);

/* ===================== Real-time (WebSocket) ===================== */
function setConn(online) {
  $('#conn-dot').classList.toggle('on', online);
  $('#conn-text').textContent = online ? 'Online' : 'Reconnecting…';
}

function connectWs() {
  if (!state.me) return;
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  const ws = new WebSocket(`${proto}://${location.host}/ws`);
  state.ws = ws;

  ws.addEventListener('open', () => {
    const wasReconnect = state.wsRetry > 0;
    state.wsRetry = 0;
    setConn(true);
    if (wasReconnect) resync();
  });

  ws.addEventListener('message', (e) => {
    if (e.data === 'pong') return;
    let ev;
    try {
      ev = JSON.parse(e.data);
    } catch {
      return;
    }
    handleEvent(ev);
  });

  ws.addEventListener('close', (e) => {
    if (state.ws !== ws || !state.me) return;
    if (e.code === 4001) {
      resetToAuth(); // account deleted on another device
      return;
    }
    if (e.code === 4003) {
      showBanned('This account was blocked by the admin.');
      api('/me').catch(() => {}); // the server answers with the full message (and reason)
      return;
    }
    setConn(false);
    if (state.wsRetry >= 4) goHomeIfServerMoved();
    const delay = Math.min(30000, 1000 * 2 ** state.wsRetry++);
    setTimeout(async () => {
      if (state.ws !== ws || !state.me) return;
      try {
        await api('/me'); // refreshes the token, or logs out if the session is gone
        connectWs();
      } catch {
        if (state.me) connectWs();
      }
    }, delay);
  });
}

// The server gets a new *.trycloudflare.com address after a restart: the old one never comes back,
// so go to the permanent link (it forwards to the new address, or says "offline" and keeps checking).
async function goHomeIfServerMoved() {
  const home = changelog?.home;
  if (!home || !location.hostname.endsWith('.trycloudflare.com') || !navigator.onLine) return;
  try {
    if ((await fetch('/theme.js', { method: 'HEAD', cache: 'no-store', signal: AbortSignal.timeout(8000) })).ok) return;
  } catch {
    /* unreachable */
  }
  location.replace(home);
}

setInterval(() => {
  if (state.ws?.readyState === WebSocket.OPEN) state.ws.send('ping');
}, 25000);

async function resync() {
  try {
    await Promise.all([loadChats(), loadFriends()]);
    // Drop all cached history (more than a page may have arrived meanwhile) and load the open chat again.
    state.messages.clear();
    state.hasMore.clear();
    if (state.activeId) {
      await loadMessages(state.activeId);
      if (!document.hidden) markRead(state.activeId);
    }
  } catch {
    /* will retry on next reconnect */
  }
}

function handleEvent(ev) {
  switch (ev.type) {
    case 'message:new':
      applyMessage(ev.message, true);
      break;
    case 'message:edit':
    case 'message:delete':
      applyMessage(ev.message);
      break;
    case 'chat:upsert': {
      applyChat(ev.chat); // keeps our newer lastMessage if the event carries an older one
      break;
    }
    case 'chat:remove':
      removeChat(ev.chatId);
      break;
    case 'chat:read': // seen on another of your devices
      if (state.unread.delete(ev.chatId)) renderChatList();
      break;
    case 'friends:update':
      loadFriends()
        .then(() => {
          if (profileShownId && $('#profile-dialog').open) openProfile(profileShownId); // may be changed or deleted
        })
        .catch(() => {});
      break;
    case 'avatar:update':
      bumpAvatar(ev.userId, ev.v);
      if (ev.userId === state.me.id) refreshMe(); // changed on another device or by the admin
      break;
    case 'account:update':
      refreshMe();
      break;
    case 'pins:update':
      if (state.me) {
        state.me.pinnedChats = ev.pinnedChats || [];
        if (ev.archivedChats) state.me.archivedChats = ev.archivedChats;
        renderChatList();
      }
      break;
    case 'user:renamed':
      applyRename(ev.userId, ev.username);
      break;
    case 'background:update':
      state.me.chatBackground = ev.background;
      state.bgVersion = ev.v;
      applyBackground();
      if (settingsDialog.open) renderBackgroundOptions();
      break;
    case 'profile:update':
      if (ev.userId === state.me.id) api('/me').then(({ user }) => (state.me.about = user.about)).catch(() => {});
      if (profileShownId === ev.userId && $('#profile-dialog').open) openProfile(ev.userId);
      break;
  }
}


/* ===================== Confirm your email / banned ===================== */
let gateTimer = null;
function stopGateWatch() {
  clearInterval(gateTimer);
  gateTimer = null;
  window.removeEventListener('focus', checkVerified);
}
function gateCommon(kind) {
  const ws = state.ws;
  state.ws = null;
  ws?.close();
  $$('dialog[open]').forEach((d) => d.close());
  $('#app-view').classList.add('hidden');
  $('#auth-view').classList.add('hidden');
  const same = !$('#gate-view').classList.contains('hidden') && !$(`#gate-${kind}`).classList.contains('hidden');
  $('#gate-view').classList.remove('hidden');
  $('#gate-verify').classList.toggle('hidden', kind !== 'verify');
  $('#gate-banned').classList.toggle('hidden', kind !== 'banned');
  if (!same) $('#gate-error').textContent = ''; // checking again every few seconds keeps your error visible
}
function showVerifyGate() {
  gateCommon('verify');
  $('#gate-logo').textContent = '✉️';
  $('#gate-title').textContent = 'Confirm your email';
  $('#gate-email').textContent = state.me.email || 'your email';
  $('#gate-pending').classList.toggle('hidden', !state.me.pendingEmail);
  $('#gate-pending').textContent = state.me.pendingEmail ? `A link was also sent to ${state.me.pendingEmail} (the new email you asked for).` : '';
  document.title = 'Confirm your email · Vibe Messenger';
  // Opening the link (in this or another tab) confirms it: notice that automatically.
  if (!gateTimer) {
    gateTimer = setInterval(checkVerified, 6000);
    window.addEventListener('focus', checkVerified);
  }
}
function showBanned(message) {
  stopGateWatch();
  gateCommon('banned');
  $('#gate-logo').textContent = '⛔';
  $('#gate-title').textContent = 'Account blocked';
  $('#gate-ban-text').textContent = message || 'This account was blocked by the admin.';
  document.title = 'Vibe Messenger';
}
async function checkVerified(manual) {
  if (!state.me || $('#gate-view').classList.contains('hidden')) return stopGateWatch();
  try {
    const { user } = await api('/me');
    if (user.emailVerified) {
      stopGateWatch();
      await startApp(user);
      toast('Email confirmed. Welcome! 🎉');
    } else {
      state.me = user;
      if (manual === true) $('#gate-error').textContent = "Not confirmed yet: open the link in the email we sent you.";
      showVerifyGate();
    }
  } catch (err) {
    if (manual === true && !state.me) return;
    if (manual === true) $('#gate-error').textContent = err.message;
  }
}
$('#gate-resend').addEventListener('click', async (e) => {
  e.currentTarget.disabled = true;
  try {
    const r = await api('/me/verify/resend', { method: 'POST' });
    if (r.alreadyVerified) return checkVerified(true);
    $('#gate-error').textContent = '';
    toast(`Sent again to ${r.email}`);
  } catch (err) {
    $('#gate-error').textContent = err.message;
  } finally {
    e.currentTarget.disabled = false;
  }
});
$('#gate-change').addEventListener('click', () => {
  $('#gate-email-form').classList.toggle('hidden');
  $('#gate-email-form').email.focus();
});
$('#gate-email-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = e.target;
  try {
    const r = await api('/me/email', { method: 'POST', body: { email: f.email.value.trim(), password: f.password.value } });
    f.reset();
    f.classList.add('hidden');
    state.me.pendingEmail = r.pendingEmail;
    showVerifyGate();
    toast(`Link sent to ${r.pendingEmail}`);
  } catch (err) {
    $('#gate-error').textContent = err.message;
  }
});
$('#gate-logout').addEventListener('click', async () => {
  try {
    await forgetAndroidPush();
    await api('/auth/logout', { method: 'POST' });
  } catch {
    /* log out locally anyway */
  }
  resetToAuth();
});

/* ---------- Settings: email ---------- */
// The "Change email" buttons only work once a different, real-looking email and the password are typed in.
const EMAIL_SHAPE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
function emailFormReady(form) {
  const email = form.email.value.trim().toLowerCase();
  return EMAIL_SHAPE.test(email) && email !== (state.me?.email || '').toLowerCase() &&
    email !== (state.me?.pendingEmail || '').toLowerCase() && form.password.value.length > 0;
}
for (const [formSel, btnSel] of [['#email-form', '#email-submit'], ['#gate-email-form', '#gate-email-submit']]) {
  const form = $(formSel);
  const update = () => ($(btnSel).disabled = !emailFormReady(form));
  form.addEventListener('input', update);
  form.addEventListener('reset', () => setTimeout(update, 0));
}
function renderEmailSettings() {
  $('#settings-email-2').textContent = state.me.email || '';
  const pending = state.me.pendingEmail;
  $('#email-pending').classList.toggle('hidden', !pending);
  $('#email-pending-text').textContent = pending ? `Waiting for you to open the link sent to ${pending}` : '';
  $('#email-optout').checked = !!state.me.emailOptOut;
  $('#email-submit').disabled = !emailFormReady($('#email-form'));
}
$('#email-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = e.target;
  const btn = f.querySelector('button[type=submit]');
  if (!emailFormReady(f)) return;
  btn.disabled = true;
  try {
    const r = await api('/me/email', { method: 'POST', body: { email: f.email.value.trim(), password: f.password.value } });
    f.reset();
    state.me.pendingEmail = r.pendingEmail;
    renderEmailSettings();
    toast(`Link sent to ${r.pendingEmail}. Open it to finish.`);
  } catch (err) {
    toast(err.message, true);
  } finally {
    btn.disabled = !emailFormReady(f);
  }
});
$('#email-pending-cancel').addEventListener('click', async () => {
  try {
    await api('/me/email/pending', { method: 'DELETE' });
    state.me.pendingEmail = null;
    renderEmailSettings();
    toast('Email change cancelled');
  } catch (err) {
    toast(err.message, true);
  }
});
$('#email-optout').addEventListener('change', async (e) => {
  try {
    const r = await api('/me/email-prefs', { method: 'PUT', body: { optOut: e.target.checked } });
    state.me.emailOptOut = r.emailOptOut;
    toast(r.emailOptOut ? "OK, we won't send you those emails" : 'Feedback emails turned on');
  } catch (err) {
    e.target.checked = !e.target.checked;
    toast(err.message, true);
  }
});
async function refreshMe() {
  try {
    const { user } = await api('/me');
    Object.assign(state.me, user);
    if (user.emailVerified === false) return showVerifyGate();
    renderMe();
    if (settingsDialog.open) {
      renderSettingsProfile();
    }
  } catch {
    /* ignore */
  }
}

/* ===================== Sounds (made in the browser, no sound files) ===================== */
const soundOn = () => localStorage.getItem('vm-sound') !== 'off';
let audioCtx = null;
function getAudio() {
  if (!audioCtx) {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return null;
    audioCtx = new AC();
  }
  if (audioCtx.state === 'suspended') audioCtx.resume().catch(() => {});
  return audioCtx;
}
// Browsers only allow sound after you've touched the page once.
['pointerdown', 'keydown'].forEach((t) => document.addEventListener(t, () => getAudio(), { once: true, capture: true }));
function tone(ctx, freq, start, length, volume) {
  const osc = ctx.createOscillator();
  const gain = ctx.createGain();
  osc.type = 'sine';
  osc.frequency.setValueAtTime(freq, start);
  gain.gain.setValueAtTime(0.0001, start);
  gain.gain.exponentialRampToValueAtTime(volume, start + 0.015);
  gain.gain.exponentialRampToValueAtTime(0.0001, start + length);
  osc.connect(gain).connect(ctx.destination);
  osc.start(start);
  osc.stop(start + length + 0.05);
}
// 'chime': a new message in another chat (two notes going up). 'soft': in the chat you're looking at.
function playSound(kind) {
  if (!soundOn()) return;
  const ctx = getAudio();
  if (!ctx || ctx.state !== 'running') return;
  const t = ctx.currentTime + 0.01;
  if (kind === 'chime') {
    tone(ctx, 880, t, 0.22, 0.16);
    tone(ctx, 1318.5, t + 0.11, 0.32, 0.13);
  } else {
    tone(ctx, 660, t, 0.12, 0.07);
  }
}
$('#sound-toggle').addEventListener('change', (e) => {
  localStorage.setItem('vm-sound', e.target.checked ? 'on' : 'off');
  if (e.target.checked) playSound('chime'); // a preview
});

/* ===================== Search your friends ===================== */
$('#friend-search').addEventListener('input', () => renderFriends());
const friendMatch = (u) => {
  const qy = $('#friend-search').value.trim().toLowerCase();
  return !qy || u.username.toLowerCase().includes(qy);
};

/* ===================== Change your username ===================== */
const USERNAME_DAYS = 30;
function nextUsernameChange() {
  const at = state.me?.usernameChangedAt;
  return at ? at + USERNAME_DAYS * 24 * 60 * 60 * 1000 : 0;
}
function renderUsernameForm() {
  const f = $('#username-form');
  const wait = nextUsernameChange() > Date.now();
  $('#username-change-hint').textContent = wait
    ? `You changed your username recently. Next change possible on ${new Date(nextUsernameChange()).toLocaleDateString()}.`
    : `Your friends and chats stay the same. You can change it once every ${USERNAME_DAYS} days.`;
  f.username.disabled = f.password.disabled = wait;
  if (!f.username.value) f.username.placeholder = state.me.username;
  updateUsernameButton();
}
function updateUsernameButton() {
  const f = $('#username-form');
  const name = f.username.value.trim();
  $('#username-submit').disabled =
    nextUsernameChange() > Date.now() || !/^[a-zA-Z0-9_]{3,20}$/.test(name) || name === state.me.username || !f.password.value;
}
$('#username-form').addEventListener('input', () => {
  $('#username-error').textContent = '';
  updateUsernameButton();
});
$('#username-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = e.target;
  updateUsernameButton();
  if ($('#username-submit').disabled) return;
  const username = f.username.value.trim();
  confirmAction({
    action: 'Change username',
    detail: `Your username becomes "${username}". You can't change it again for ${USERNAME_DAYS} days. Your friends and chats stay the same.`,
    run: async () => {
      try {
        const { user } = await api('/me/username', { method: 'POST', body: { username, password: f.password.value } });
        f.reset();
        Object.assign(state.me, user, { usernameChangedAt: Date.now() });
        applyRename(state.me.id, user.username);
        renderSettingsProfile();
        toast(`You're now ${user.username} ✨`);
      } catch (err) {
        $('#username-error').textContent = err.message;
      }
    },
  });
});
// Someone (maybe you) has a new name: update everything already on screen.
function applyRename(userId, username) {
  if (state.me.id === userId) {
    state.me.username = username;
    renderMe();
  }
  for (const chat of state.chats.values()) for (const m of chat.members || []) if (m.id === userId) m.username = username;
  for (const list of state.messages.values()) for (const m of list) if (m.senderId === userId) m.sender = username;
  for (const chat of state.chats.values()) if (chat.lastMessage?.senderId === userId) chat.lastMessage.sender = username;
  for (const k of ['friends', 'incoming', 'outgoing']) for (const u of state.friends?.[k] || []) if (u.id === userId) u.username = username;
  renderChatList();
  renderFriends();
  if (state.activeId) {
    renderChatHeader();
    renderMessages('keep');
  }
}

/* ===================== Chat background ===================== */
const BACKGROUNDS = [
  ['default', 'Default'], ['dots', 'Dots'], ['sunset', 'Sunset'], ['ocean', 'Ocean'], ['mint', 'Mint'],
  ['bubbles', 'Bubbles'], ['grid', 'Grid'], ['night', 'Night sky'], ['lavender', 'Lavender'],
];
function applyBackground() {
  const bg = state.me?.chatBackground || 'default';
  const box = $('#messages');
  box.className = `messages bg-${bg}`;
  box.style.backgroundImage = bg === 'custom' ? `url("/api/me/background/photo?v=${state.bgVersion || 1}")` : '';
}
function renderBackgroundOptions() {
  const current = state.me.chatBackground || 'default';
  const swatch = (id, label, extra = {}) =>
    el('button', {
      type: 'button', role: 'radio', 'aria-checked': String(current === id), title: label,
      class: `bg-swatch bg-${id}${current === id ? ' active' : ''}`, ...extra,
    }, el('span', { class: 'bg-label', text: label }));
  $('#bg-options').replaceChildren(
    ...BACKGROUNDS.map(([id, label]) => swatch(id, label, { onclick: () => setBackground(id) })),
    swatch('custom', current === 'custom' ? 'Your photo ✎' : '＋ Your photo', {
      onclick: () => $('#bg-input').click(),
      style: current === 'custom' ? `background-image:url("/api/me/background/photo?v=${state.bgVersion || 1}")` : '',
    }),
  );
}
async function setBackground(id) {
  try {
    const { background } = await api('/me/background', { method: 'PUT', body: { background: id } });
    state.me.chatBackground = background;
    applyBackground();
    renderBackgroundOptions();
  } catch (err) {
    toast(err.message, true);
  }
}
// Your own photo: made smaller (max 1600 px) in the browser, then uploaded.
$('#bg-input').addEventListener('change', async (e) => {
  const file = e.target.files[0];
  e.target.value = '';
  if (!file) return;
  try {
    const bmp = await createImageBitmap(file);
    const scale = Math.min(1, 1600 / Math.max(bmp.width, bmp.height));
    const c = document.createElement('canvas');
    c.width = Math.round(bmp.width * scale);
    c.height = Math.round(bmp.height * scale);
    c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height);
    bmp.close();
    let blob = await new Promise((r) => c.toBlob(r, 'image/jpeg', 0.82));
    if (blob && blob.size > 1.4 * 1024 * 1024) blob = await new Promise((r) => c.toBlob(r, 'image/jpeg', 0.6));
    const { background, v } = await api('/me/background/photo', { method: 'PUT', raw: blob, contentType: 'image/jpeg' });
    state.me.chatBackground = background;
    state.bgVersion = v;
    applyBackground();
    renderBackgroundOptions();
    toast('Background updated');
  } catch (err) {
    toast(err.message || "Couldn't use that picture", true);
  }
});

/* ===================== Media, files & links of a chat ===================== */
let sharedData = null;
let sharedTab = 'media';
async function openShared(chatId) {
  const chat = state.chats.get(chatId);
  $('#shared-title').textContent = `Shared in ${chat ? chatName(chat) : 'this chat'}`;
  $('#shared-body').replaceChildren(el('p', { class: 'muted center-note', text: 'Loading…' }));
  $('#shared-dialog').showModal();
  try {
    sharedData = { chatId, ...(await api(`/chats/${chatId}/shared`)) };
    renderShared();
  } catch (err) {
    $('#shared-body').replaceChildren(el('p', { class: 'error', text: err.message }));
  }
}
$$('#shared-tabs button').forEach((b) => b.addEventListener('click', () => {
  sharedTab = b.dataset.shared;
  $$('#shared-tabs button').forEach((x) => x.classList.toggle('active', x === b));
  renderShared();
}));
function renderShared() {
  if (!sharedData) return;
  for (const b of $$('#shared-tabs button')) {
    const n = sharedData[b.dataset.shared].length;
    b.textContent = `${{ media: 'Photos & videos', documents: 'Documents', voice: 'Voice', links: 'Links' }[b.dataset.shared]} (${n})`;
  }
  const list = sharedData[sharedTab];
  const body = $('#shared-body');
  const empty = { media: 'No photos or videos yet.', documents: 'No documents yet.', voice: 'No voice messages yet.', links: 'No links yet.' }[sharedTab];
  if (!list.length) return body.replaceChildren(el('p', { class: 'muted center-note spaced', text: empty }));
  const who = (x) => `${x.senderId === state.me.id ? 'You' : x.sender} · ${fmtShort(x.createdAt)}`;
  if (sharedTab === 'media') {
    // Oldest first in the viewer, like in the chat.
    const asMessages = [...list].reverse().map((x) => ({ id: x.messageId, chatId: sharedData.chatId, senderId: x.senderId, media: x.media, content: x.caption, deleted: false }));
    body.replaceChildren(el('div', { class: 'shared-grid' }, ...list.map((x) => {
      const m = asMessages.find((y) => y.id === x.messageId);
      const tile = el('button', { type: 'button', class: 'album-tile', title: who(x), onclick: () => openViewer(asMessages, asMessages.indexOf(m)) });
      if (x.media.kind === 'video') tile.append(el('video', { src: x.media.url, preload: 'metadata', muted: true }), el('span', { class: 'attach-play', text: '▶' }));
      else tile.append(el('img', { src: x.media.url, alt: '', loading: 'lazy' }));
      return tile;
    })));
  } else if (sharedTab === 'documents') {
    body.replaceChildren(el('ul', { class: 'shared-list' }, ...list.map((x) =>
      el('li', {}, documentCard({ chatId: sharedData.chatId, media: x.media }), el('span', { class: 'muted small-text', text: who(x) })))));
  } else if (sharedTab === 'voice') {
    body.replaceChildren(el('ul', { class: 'shared-list' }, ...list.map((x) =>
      el('li', {}, voicePlayer({ media: x.media }), el('span', { class: 'muted small-text', text: who(x) })))));
  } else {
    body.replaceChildren(el('ul', { class: 'shared-list' }, ...list.map((x) =>
      el('li', { class: 'shared-link' },
        el('a', { href: x.url, target: '_blank', rel: 'noopener noreferrer nofollow', text: x.url }),
        el('span', { class: 'muted small-text', text: who(x) })))));
  }
}
$('#shared-dialog').addEventListener('close', () => $$('#shared-body audio, #shared-body video').forEach((m) => m.pause()));

/* ===================== Rate the app ===================== */
$('#rate-btn').addEventListener('click', async () => {
  try {
    const { url } = await api('/me/review-link');
    location.href = `${url}&from=app`;
  } catch (err) {
    toast(err.message, true);
  }
});

/* ===================== Android app: notifications ===================== */
// Inside the Android app, window.VibeAndroid is the app's bridge (push token, notification permission).
const androidApp = window.VibeAndroid || null;
let pushTokenSent = null;
async function setUpAndroidPush() {
  if (!androidApp || !state.me) return;
  try {
    if (!androidApp.notificationsAllowed()) androidApp.requestNotifications();
    await reportAppDevice(true);
  } catch {
    /* tried again at the next start */
  }
}
// Tells the server this phone's token + app version + whether notifications are allowed (shown in the admin center).
let deviceReportedAt = 0;
async function reportAppDevice(force = false) {
  if (!androidApp || !state.me) return;
  const token = androidApp.getPushToken();
  if (!token || (!force && token === pushTokenSent && Date.now() - deviceReportedAt < 10 * 60 * 1000)) return;
  await api('/me/push', { method: 'POST', body: { token, notifications: !!androidApp.notificationsAllowed() } });
  pushTokenSent = token;
  deviceReportedAt = Date.now();
}
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') reportAppDevice().catch(() => {});
});
// The app tells the page when Firebase gives it a (new) token, and when a notification is tapped.
window.addEventListener('vibe-push-token', () => setUpAndroidPush());
window.vibeOpenChat = (id) => {
  if (state.me && state.chats.has(Number(id))) openChat(Number(id));
};
async function forgetAndroidPush() {
  const token = androidApp?.getPushToken?.();
  if (token) await api('/me/push', { method: 'DELETE', body: { token } }).catch(() => {});
  pushTokenSent = null;
}

/* ===================== Android app: "A new version came out" ===================== */
// The app adds "VibeMessengerAndroid/<name>" (and, since this feature, "VibeMessengerCode/<number>") to its user agent.
const appUa = navigator.userAgent.match(/VibeMessengerAndroid\/(\S+)(?:.*VibeMessengerCode\/(\d+))?/);
let updateDismissed = false;
async function checkAppUpdate() {
  if (!appUa || updateDismissed) return;
  try {
    const res = await fetch(`/download/app-version.json${/stage/.test(appUa[1]) ? '?app=stage' : ''}`, { cache: 'no-store' });
    if (!res.ok) return;
    const latest = await res.json();
    const myCode = Number(appUa[2]) || 0;
    // Older apps don't send their number: compare the version names instead.
    const outdated = myCode ? myCode < latest.versionCode : appUa[1] !== latest.versionName;
    $('#update-link').href = latest.downloadUrl;
    $('#update-bar').classList.toggle('hidden', !outdated);
  } catch {
    /* offline: try again later */
  }
}
$('#update-later').addEventListener('click', () => {
  updateDismissed = true; // until the app is opened again
  $('#update-bar').classList.add('hidden');
});
checkAppUpdate();
document.addEventListener('visibilitychange', () => document.visibilityState === 'visible' && checkAppUpdate());

/* ===================== Android app download ===================== */
// Shown when the server has the app, except inside the app itself and on iPhones/iPads.
(function offerAndroidApp() {
  const ua = navigator.userAgent;
  if (/VibeMessengerAndroid/.test(ua) || /iPhone|iPad|iPod/.test(ua)) return;
  const show = () => $$('.get-app-link, .get-app-section').forEach((n) => n.classList.remove('hidden'));
  // Stage (the PC) offers "Vibe Stage", the test app that opens the stage server.
  fetch('/api/changelog', { cache: 'no-store' }).then((r) => r.json()).then(({ apps = {} }) => {
    if (apps.stage) {
      $$('.get-app-link, .get-app-section a').forEach((a) => (a.href = '/download/VibeStage.apk'));
      $('.get-app-link').textContent = '🧪 Get the stage test app (Vibe Stage)';
      $('.get-app-section h4').textContent = '🧪 Stage test app';
      $('.get-app-section p').textContent = 'Vibe Stage is a separate test app (orange icon) that opens this stage server. It can be installed next to the normal Vibe Messenger.';
      $('.get-app-section a').textContent = 'Download Vibe Stage';
      return show();
    }
    if (apps.normal) show();
  }).catch(() => {});
})();

/* ===================== Boot ===================== */
(async function boot() {
  // Old-style reset link (#reset=...): send it to the reset page.
  const m = location.hash.match(/^#reset=([\w.-]+)$/);
  if (m) return location.replace(`/reset-password#token=${m[1]}`);
  try {
    const { user } = await api('/me');
    await startApp(user);
  } catch {
    showAuth();
  }
})();
