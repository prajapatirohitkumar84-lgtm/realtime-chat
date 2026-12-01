'use strict';

/* ------------------------------------------------------------------ *
 * state
 * ------------------------------------------------------------------ */
const state = {
  me: null,
  rooms: [],
  dms: [],
  users: [],
  active: null,        // { id, kind, name, sub }
  socket: null,
  typingTimers: new Map(),
  online: [],
  authMode: 'login'
};

const $ = (id) => document.getElementById(id);

const els = {
  auth: $('auth'),
  authForm: $('auth-form'),
  authUser: $('auth-username'),
  authPass: $('auth-password'),
  authError: $('auth-error'),
  authSubmit: $('auth-submit'),
  authSub: $('auth-sub'),
  authSwitch: $('auth-switch'),
  authSwitchText: $('auth-switch-text'),
  app: $('app'),
  sidebar: $('sidebar'),
  roomList: $('room-list'),
  dmList: $('dm-list'),
  userPicker: $('user-picker'),
  onlineList: $('online-list'),
  onlineCount: $('online-count'),
  meName: $('me-name'),
  meAvatar: $('me-avatar'),
  chatName: $('chat-name'),
  chatSub: $('chat-sub'),
  messages: $('messages'),
  typing: $('typing'),
  composer: $('composer'),
  input: $('input'),
  send: $('send'),
  build: $('build'),
  scrim: $('scrim')
};

/* ------------------------------------------------------------------ *
 * api helpers
 * ------------------------------------------------------------------ */
async function api(path, options = {}) {
  const res = await fetch(path, {
    credentials: 'same-origin',
    headers: options.body ? { 'Content-Type': 'application/json' } : undefined,
    ...options
  });
  let data = null;
  try { data = await res.json(); } catch { /* no body */ }
  if (!res.ok) {
    const err = new Error((data && data.error) || `Request failed (${res.status})`);
    err.status = res.status;
    throw err;
  }
  return data;
}

/* ------------------------------------------------------------------ *
 * auth screen
 * ------------------------------------------------------------------ */
function setAuthMode(mode) {
  state.authMode = mode;
  const isLogin = mode === 'login';
  els.authSub.textContent = isLogin ? 'Sign in to your account' : 'Create your account';
  els.authSubmit.textContent = isLogin ? 'Sign in' : 'Create account';
  els.authSwitchText.textContent = isLogin ? 'New here?' : 'Already have an account?';
  els.authSwitch.textContent = isLogin ? 'Create an account' : 'Sign in';
  els.authPass.autocomplete = isLogin ? 'current-password' : 'new-password';
  els.authError.hidden = true;
}

function showAuth() {
  els.app.hidden = true;
  els.auth.hidden = false;
  els.authUser.focus();
}

els.authSwitch.addEventListener('click', () => {
  setAuthMode(state.authMode === 'login' ? 'register' : 'login');
});

els.authForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  els.authError.hidden = true;
  els.authSubmit.disabled = true;

  try {
    const body = JSON.stringify({
      username: els.authUser.value.trim(),
      password: els.authPass.value
    });
    await api(state.authMode === 'login' ? '/api/login' : '/api/register', { method: 'POST', body });
    els.authPass.value = '';
    await enterApp();
  } catch (err) {
    els.authError.textContent = err.message;
    els.authError.hidden = false;
  } finally {
    els.authSubmit.disabled = false;
  }
});

/* ------------------------------------------------------------------ *
 * boot
 * ------------------------------------------------------------------ */
async function enterApp() {
  let data;
  try {
    data = await api('/api/bootstrap');
  } catch {
    showAuth();
    return;
  }
  if (!data.user) {
    showAuth();
    return;
  }

  state.me = data.user;
  state.rooms = data.rooms;
  state.dms = data.dms;
  state.users = data.users;

  els.meName.textContent = data.user.username;
  els.meAvatar.textContent = data.user.username.slice(0, 1);
  els.build.textContent = data.build;

  els.auth.hidden = true;
  els.app.hidden = false;

  renderSidebar();
  connectSocket();

  const first = state.rooms[0];
  if (first) openRoom({ id: first.id, kind: 'room', name: first.name });
}

document.addEventListener('DOMContentLoaded', () => {
  setAuthMode('login');
  enterApp();
});

/* ------------------------------------------------------------------ *
 * sidebar rendering
 * ------------------------------------------------------------------ */
function renderSidebar() {
  els.roomList.innerHTML = '';
  for (const room of state.rooms) {
    const li = document.createElement('li');
    li.dataset.id = room.id;
    if (state.active && state.active.kind === 'room' && state.active.id === room.id) li.classList.add('active');

    const tag = document.createElement('span');
    tag.className = 'tag';
    tag.textContent = '#';

    const label = document.createElement('span');
    label.className = 'label';
    label.textContent = room.name;

    li.append(tag, label);
    li.addEventListener('click', () => openRoom({ id: room.id, kind: 'room', name: room.name }));
    els.roomList.append(li);
  }

  els.dmList.innerHTML = '';
  for (const dm of state.dms) {
    const li = document.createElement('li');
    li.dataset.id = dm.id;
    if (state.active && state.active.kind === 'dm' && state.active.id === dm.id) li.classList.add('active');

    const avatar = document.createElement('span');
    avatar.className = 'avatar';
    avatar.textContent = dm.username.slice(0, 1);

    const label = document.createElement('span');
    label.className = 'label';
    label.textContent = dm.username;

    li.append(avatar, label);
    li.addEventListener('click', () => openRoom({ id: dm.id, kind: 'dm', name: dm.username }));
    els.dmList.append(li);
  }

  renderOnline();
}

function renderOnline() {
  els.onlineList.innerHTML = '';
  for (const person of state.online) {
    const li = document.createElement('li');
    li.style.cursor = 'default';

    const dot = document.createElement('span');
    dot.className = 'dot-online';

    const label = document.createElement('span');
    label.className = 'label';
    label.textContent = person.username + (state.me && person.id === state.me.id ? ' (you)' : '');

    li.append(dot, label);
    els.onlineList.append(li);
  }
  els.onlineCount.textContent = `${state.online.length} online`;
}

function renderUserPicker() {
  els.userPicker.innerHTML = '';
  const others = state.users.filter((u) => !state.me || u.id !== state.me.id);
  if (others.length === 0) {
    const li = document.createElement('li');
    li.textContent = 'No other users yet';
    li.style.cursor = 'default';
    els.userPicker.append(li);
  }
  for (const user of others) {
    const li = document.createElement('li');
    li.textContent = '@' + user.username;
    li.addEventListener('click', async () => {
      try {
        const data = await api('/api/dm', { method: 'POST', body: JSON.stringify({ username: user.username }) });
        els.userPicker.hidden = true;
        if (state.socket) state.socket.emit('dm:open');
        if (!state.dms.some((d) => d.id === data.room.id)) {
          state.dms.unshift({ id: data.room.id, username: data.room.username, otherId: data.room.otherId, lastMessage: null });
        }
        renderSidebar();
        openRoom({ id: data.room.id, kind: 'dm', name: data.room.username });
      } catch (err) {
        alert(err.message);
      }
    });
    els.userPicker.append(li);
  }
  els.userPicker.hidden = false;
}

/* ------------------------------------------------------------------ *
 * conversations
 * ------------------------------------------------------------------ */
async function openRoom(target) {
  state.active = target;
  els.chatName.textContent = target.kind === 'room' ? '#' + target.name : target.name;
  els.chatSub.textContent = target.kind === 'room' ? 'Channel' : 'Direct message';
  els.input.disabled = false;
  els.send.disabled = false;
  els.input.placeholder = `Message ${target.kind === 'room' ? '#' + target.name : target.name}`;
  closeSidebar();
  renderSidebar();

  if (state.socket) state.socket.emit('room:join', target.id);

  els.messages.innerHTML = '<p class="empty">Loading messages…</p>';
  try {
    const data = await api(`/api/rooms/${target.id}/messages`);
    renderMessages(data.messages);
  } catch (err) {
    els.messages.innerHTML = '';
    const p = document.createElement('p');
    p.className = 'empty';
    p.textContent = err.message;
    els.messages.append(p);
  }
  els.input.focus();
}

function formatTime(ts) {
  const d = new Date(ts.replace(' ', 'T') + 'Z');
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

function dayKey(ts) {
  return new Date(ts.replace(' ', 'T') + 'Z').toDateString();
}

function dayLabel(ts) {
  const d = new Date(ts.replace(' ', 'T') + 'Z');
  const today = new Date();
  const yesterday = new Date(Date.now() - 86400000);
  if (d.toDateString() === today.toDateString()) return 'Today';
  if (d.toDateString() === yesterday.toDateString()) return 'Yesterday';
  return d.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
}

function nearBottom() {
  return els.messages.scrollHeight - els.messages.scrollTop - els.messages.clientHeight < 120;
}

function scrollToBottom() {
  els.messages.scrollTop = els.messages.scrollHeight;
}

function messageNode(msg) {
  const row = document.createElement('div');
  row.className = 'msg';
  if (state.me && msg.user_id === state.me.id) row.classList.add('mine');

  const avatar = document.createElement('span');
  avatar.className = 'avatar';
  avatar.textContent = String(msg.username || '?').slice(0, 1);

  const body = document.createElement('div');
  body.className = 'msg-body';

  const head = document.createElement('div');
  head.className = 'msg-head';

  const author = document.createElement('span');
  author.className = 'msg-author';
  author.textContent = msg.username;

  const time = document.createElement('span');
  time.className = 'msg-time';
  time.textContent = formatTime(msg.created_at);

  head.append(author, time);

  const text = document.createElement('div');
  text.className = 'msg-text';
  text.textContent = msg.body;   // textContent keeps markup inert

  body.append(head, text);
  row.append(avatar, body);
  return row;
}

function renderMessages(messages) {
  els.messages.innerHTML = '';
  if (!messages.length) {
    const p = document.createElement('p');
    p.className = 'empty';
    p.textContent = 'No messages yet. Say hello.';
    els.messages.append(p);
    return;
  }

  let lastDay = null;
  for (const msg of messages) {
    const day = dayKey(msg.created_at);
    if (day !== lastDay) {
      const divider = document.createElement('div');
      divider.className = 'msg-day';
      divider.textContent = dayLabel(msg.created_at);
      els.messages.append(divider);
      lastDay = day;
    }
    els.messages.append(messageNode(msg));
  }
  scrollToBottom();
}

function appendMessage(msg) {
  const placeholder = els.messages.querySelector('.empty');
  if (placeholder) placeholder.remove();

  const shouldScroll = nearBottom();
  const day = dayKey(msg.created_at);
  const lastDivider = [...els.messages.querySelectorAll('.msg-day')].pop();
  if (!lastDivider || lastDivider.textContent !== dayLabel(msg.created_at)) {
    const divider = document.createElement('div');
    divider.className = 'msg-day';
    divider.textContent = dayLabel(msg.created_at);
    els.messages.append(divider);
  }
  els.messages.append(messageNode(msg));
  if (shouldScroll) scrollToBottom();

  if (msg.room_id !== (state.active && state.active.id)) {
    bumpDmPreview(msg);
  }
}

function bumpDmPreview(msg) {
  const dm = state.dms.find((d) => d.id === msg.room_id);
  if (!dm) return;
  dm.lastMessage = msg.body;
  state.dms.sort((a, b) => (b.lastAt || '').localeCompare(a.lastAt || ''));
  renderSidebar();
}

/* ------------------------------------------------------------------ *
 * composer
 * ------------------------------------------------------------------ */
function autoGrow() {
  els.input.style.height = 'auto';
  els.input.style.height = Math.min(els.input.scrollHeight, 140) + 'px';
}

els.input.addEventListener('input', () => {
  autoGrow();
  if (state.socket && state.active) {
    const now = Date.now();
    if (!state.lastTyping || now - state.lastTyping > 1500) {
      state.lastTyping = now;
      state.socket.emit('typing', { roomId: state.active.id });
    }
  }
});

els.input.addEventListener('keydown', (event) => {
  if (event.key === 'Enter' && !event.shiftKey) {
    event.preventDefault();
    els.composer.requestSubmit();
  }
});

els.composer.addEventListener('submit', (event) => {
  event.preventDefault();
  const body = els.input.value.trim();
  if (!body || !state.active || !state.socket) return;

  els.input.value = '';
  autoGrow();

  state.socket.emit('message:send', { roomId: state.active.id, body }, (res) => {
    if (res && !res.ok) alert(res.error || 'Message could not be sent.');
  });
});

/* ------------------------------------------------------------------ *
 * sockets
 * ------------------------------------------------------------------ */
function connectSocket() {
  if (state.socket) state.socket.disconnect();
  const socket = io({ withCredentials: true });
  state.socket = socket;

  socket.on('message:new', (msg) => {
    if (state.active && msg.room_id === state.active.id) {
      appendMessage(msg);
      clearTyping(msg.user_id);
    } else {
      bumpDmPreview(msg);
    }
  });

  socket.on('dm:new', (dm) => {
    if (!state.dms.some((d) => d.id === dm.id)) {
      state.dms.unshift(dm);
      renderSidebar();
    }
  });

  socket.on('presence', (list) => {
    state.online = list;
    renderOnline();
  });

  socket.on('rooms:changed', (rooms) => {
    state.rooms = rooms;
    renderSidebar();
  });

  socket.on('typing', ({ roomId, userId, username }) => {
    if (!state.active || roomId !== state.active.id) return;
    if (state.me && userId === state.me.id) return;

    els.typing.hidden = false;
    els.typing.textContent = `${username} is typing…`;

    clearTimeout(state.typingTimers.get(userId));
    state.typingTimers.set(userId, setTimeout(() => clearTyping(userId), 3000));
  });

  socket.on('connect_error', (err) => {
    if (err && err.message === 'unauthorized') {
      if (state.socket) state.socket.disconnect();
      state.socket = null;
      showAuth();
    }
  });
}

function clearTyping(userId) {
  clearTimeout(state.typingTimers.get(userId));
  state.typingTimers.delete(userId);
  if (state.typingTimers.size === 0) {
    els.typing.hidden = true;
    els.typing.textContent = '';
  }
}

/* ------------------------------------------------------------------ *
 * sidebar controls
 * ------------------------------------------------------------------ */
$('new-room').addEventListener('click', async () => {
  const name = prompt('New channel name (lowercase, no spaces):');
  if (!name) return;
  try {
    const data = await api('/api/rooms', { method: 'POST', body: JSON.stringify({ name }) });
    if (!state.rooms.some((r) => r.id === data.room.id)) state.rooms.push(data.room);
    state.rooms.sort((a, b) => a.name.localeCompare(b.name));
    renderSidebar();
    openRoom({ id: data.room.id, kind: 'room', name: data.room.name });
  } catch (err) {
    alert(err.message);
  }
});

$('new-dm').addEventListener('click', async () => {
  if (!els.userPicker.hidden) {
    els.userPicker.hidden = true;
    return;
  }
  // Fetch fresh, so people who signed up after this page loaded show up here.
  try {
    const data = await api('/api/users');
    state.users = data.users;
  } catch { /* keep the list we already have */ }
  renderUserPicker();
});

$('logout').addEventListener('click', async () => {
  try { await api('/api/logout', { method: 'POST' }); } catch { /* ignore */ }
  if (state.socket) state.socket.disconnect();
  state.socket = null;
  state.me = null;
  state.active = null;
  els.messages.innerHTML = '';
  showAuth();
});

/* ------------------------------------------------------------------ *
 * mobile drawer
 * ------------------------------------------------------------------ */
function openSidebar() {
  els.app.classList.add('nav-open');
  els.scrim.hidden = false;
}
function closeSidebar() {
  els.app.classList.remove('nav-open');
  els.scrim.hidden = true;
}

$('open-sidebar').addEventListener('click', openSidebar);
$('close-sidebar').addEventListener('click', closeSidebar);
els.scrim.addEventListener('click', closeSidebar);
