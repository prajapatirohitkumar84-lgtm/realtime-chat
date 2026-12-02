'use strict';

/* ------------------------------------------------------------------ *
 * state
 * ------------------------------------------------------------------ */
const state = {
  me: null,
  rooms: [],
  dms: [],
  users: [],
  active: null,          // { id, kind, name, otherId }
  socket: null,
  typingTimers: new Map(),
  online: [],
  authMode: 'login',
  otherLastRead: 0,      // for DM read receipts
  lastTyping: 0,
  call: null,            // { pc, otherId, stream, video, incoming }
  pendingIce: [],
  searchTimer: null,
  section: 'chat',
  readReceipts: true,
  calls: [],
  activity: [],
  files: []
};

const $ = (id) => document.getElementById(id);

const els = {
  auth: $('auth'), authForm: $('auth-form'), authUser: $('auth-username'), authPass: $('auth-password'),
  authError: $('auth-error'), authSubmit: $('auth-submit'), authSub: $('auth-sub'),
  authSwitch: $('auth-switch'), authSwitchText: $('auth-switch-text'),
  app: $('app'), sidebar: $('sidebar'), roomList: $('room-list'), dmList: $('dm-list'),
  userPicker: $('user-picker'), onlineList: $('online-list'), onlineCount: $('online-count'),
  meName: $('me-name'), meAvatar: $('me-avatar'), chatName: $('chat-name'), chatSub: $('chat-sub'),
  messages: $('messages'), typing: $('typing'), composer: $('composer'), input: $('input'),
  send: $('send'), build: $('build'), scrim: $('scrim'),
  search: $('search'), searchResults: $('search-results'),
  attach: $('attach'), fileInput: $('file-input'), suggest: $('suggest'), suggestions: $('suggestions'),
  notifyBtn: $('notify-btn'), adminBtn: $('admin-btn'),
  adminModal: $('admin-modal'), adminBody: $('admin-body'), adminClose: $('admin-close'),
  callAudio: $('call-audio'), callVideo: $('call-video'),
  callModal: $('call-modal'), callTitle: $('call-title'), callStatus: $('call-status'),
  callTiles: $('call-tiles'), callInvite: $('call-invite'), inviteList: $('invite-list'),
  callSound: $('call-sound'), callSinks: $('call-sinks'), callDiag: $('call-diag'),
  callMute: $('call-mute'), callCam: $('call-cam'), callEnd: $('call-end'),
  localVideo: $('local-video'), remoteVideo: $('remote-video'), remoteHint: $('remote-hint'),
  callShare: $('call-share'),
  panelBody: $('panel-body'), panelTitle: $('panel-title'), panelActions: $('panel-actions'),
  searchWrap: $('search-wrap'), profileBtn: $('profile-btn'), profileMenu: $('profile-menu'),
  themeToggle: $('theme-toggle'), themeMenu: $('theme-menu'), meRole: $('me-role'),
  receiptsBtn: $('receipts-btn'),
  badgeChat: $('badge-chat'), badgeActivity: $('badge-activity'),
  lightbox: $('lightbox'), lightboxImg: $('lightbox-img')
};

/* ------------------------------------------------------------------ *
 * api helpers
 * ------------------------------------------------------------------ */
async function api(path, options = {}) {
  const res = await fetch(path, {
    credentials: 'same-origin',
    headers: options.body && !(options.body instanceof FormData) ? { 'Content-Type': 'application/json' } : undefined,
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
  if (data.rtc && Array.isArray(data.rtc.iceServers) && data.rtc.iceServers.length) {
    RTC_CONFIG.iceServers = data.rtc.iceServers;
  }
  state.rooms = data.rooms;
  state.dms = data.dms;
  state.users = data.users;

  els.meName.textContent = data.user.username;
  els.meAvatar.textContent = data.user.username.slice(0, 1);
  els.build.textContent = data.build;
  els.meRole.textContent = data.user.role === 'admin' ? 'Admin' : 'Member';
  els.profileBtn.textContent = data.user.username.slice(0, 1);
  state.readReceipts = data.user.readReceipts !== false;
  paintReceiptsButton();
  els.adminBtn.hidden = data.user.role !== 'admin';
  applyTheme(localStorage.getItem('chat-theme') || 'dark');
  loadActivity();
  els.notifyBtn.hidden = !('Notification' in window) || Notification.permission !== 'default';

  els.auth.hidden = true;
  els.app.hidden = false;

  renderSidebar();
  connectSocket();

  // Land on the newest chat, the way a messaging app does.
  if (state.dms.length) {
    const dm = state.dms[0];
    openRoom({ id: dm.id, kind: 'dm', name: dm.username, otherId: dm.otherId });
  } else if (state.rooms[0]) {
    openRoom({ id: state.rooms[0].id, kind: 'room', name: state.rooms[0].name });
  }
}

document.addEventListener('DOMContentLoaded', () => {
  setAuthMode('login');
  enterApp();
});

/* ------------------------------------------------------------------ *
 * sidebar
 * ------------------------------------------------------------------ */
function renderSidebar() {
  const body = els.panelBody;
  if (!body) return;

  els.panelTitle.textContent = SECTIONS[state.section].title;
  els.panelActions.innerHTML = '';
  els.searchWrap.hidden = state.section !== 'chat';
  els.searchResults.hidden = true;
  body.innerHTML = '';

  if (state.section === 'chat') renderChatPanel(body);
  else if (state.section === 'teams') renderTeamsPanel(body);
  else if (state.section === 'calls') renderCallsPanel(body);
  else if (state.section === 'activity') renderActivityPanel(body);
  else renderFilesPanel(body);
}

const SECTIONS = {
  chat: { title: 'Chat' },
  calls: { title: 'Calls' },
  activity: { title: 'Activity' },
  teams: { title: 'Channels' },
  files: { title: 'Files' }
};

// WhatsApp-style member line under a channel name.
function memberLine(room) {
  const members = (room && room.members) || [];
  if (!members.length) return 'No members yet';
  const names = members.map((name) => (state.me && name === state.me.username ? 'You' : name));
  const shown = names.slice(0, 4);
  const rest = names.length - shown.length;
  return shown.join(', ') + (rest > 0 ? `, +${rest}` : '');
}

function sectionTitle(text, action) {
  const row = document.createElement('div');
  row.className = 'nav-title';
  const span = document.createElement('span');
  span.textContent = text;
  row.append(span);

  if (action) {
    const btn = document.createElement('button');
    btn.className = 'icon-btn';
    if (action.id) btn.id = action.id;
    btn.title = action.title;
    btn.setAttribute('aria-label', action.title);
    btn.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M12 5v14M5 12h14"/></svg>';
    btn.addEventListener('click', action.onClick);
    row.append(btn);
  }
  return row;
}

function emptyRow(text) {
  const li = document.createElement('li');
  li.className = 'muted';
  li.style.cursor = 'default';
  li.textContent = text;
  return li;
}

function renderChatPanel(body) {
  body.append(sectionTitle('Direct messages', {
    id: 'new-dm', title: 'New direct message', onClick: toggleDmPicker
  }));

  const dmList = document.createElement('ul');
  dmList.className = 'list';
  dmList.id = 'dm-list';
  for (const dm of state.dms) {
    const li = document.createElement('li');
    li.dataset.id = dm.id;
    li.classList.add('room-row');
    if (state.active && state.active.kind === 'dm' && state.active.id === dm.id) li.classList.add('active');

    const avatar = document.createElement('span');
    avatar.className = 'room-avatar';
    avatar.textContent = dm.username.slice(0, 1);

    const dot = document.createElement('span');
    dot.className = 'presence-dot' + (isOnline(dm.otherId) ? ' online' : '');
    dot.title = isOnline(dm.otherId) ? 'Online' : 'Offline';
    avatar.append(dot);

    const text = document.createElement('span');
    text.className = 'room-text';

    const label = document.createElement('span');
    label.className = 'label';
    label.textContent = dm.username;

    const sub = document.createElement('span');
    sub.className = 'room-sub';
    sub.textContent = isOnline(dm.otherId) ? 'Online' : (dm.lastMessage || 'Tap to start chatting');

    text.append(label, sub);
    li.append(avatar, text);
    li.addEventListener('click', () => openRoom({
      id: dm.id, kind: 'dm', name: dm.username, otherId: dm.otherId
    }));
    dmList.append(li);
  }
  if (!state.dms.length) dmList.append(emptyRow('No chats yet. Tap + to message someone.'));

  body.append(dmList);

  const picker = document.createElement('ul');
  picker.className = 'list users';
  picker.id = 'user-picker';
  picker.hidden = true;
  body.append(picker);

  body.append(sectionTitle('Online'));

  const online = document.createElement('ul');
  online.className = 'list online';
  online.id = 'online-list';
  body.append(online);

  renderOnline();
}

function renderTeamsPanel(body) {
  body.append(sectionTitle('Your channels', { id: 'new-room', title: 'New channel', onClick: promptNewRoom }));

  const list = document.createElement('ul');
  list.className = 'list cards';
  list.id = 'room-list';

  for (const room of state.rooms) {
    const li = document.createElement('li');
    li.className = 'card-row';
    if (state.active && state.active.kind === 'room' && state.active.id === room.id) li.classList.add('active');

    const badge = document.createElement('span');
    badge.className = 'card-icon';
    badge.textContent = '#';

    const text = document.createElement('span');
    text.className = 'card-text';

    const name = document.createElement('strong');
    name.textContent = room.name;

    const sub = document.createElement('span');
    sub.className = 'muted';
    sub.textContent = memberLine(room);

    text.append(name, sub);
    li.append(badge, text);
    li.addEventListener('click', () => openRoom({ id: room.id, kind: 'room', name: room.name }));
    list.append(li);
  }
  body.append(list);
}

function renderCallsPanel(body) {
  const list = document.createElement('ul');
  list.className = 'list cards';
  list.id = 'call-list';

  if (!state.calls.length) {
    list.append(emptyRow('No calls yet. Open a direct message and press the phone icon.'));
  }

  for (const call of state.calls) {
    const li = document.createElement('li');
    li.className = 'card-row';

    const badge = document.createElement('span');
    badge.className = 'card-icon ' + (call.status === 'missed' ? 'missed' : call.direction);
    badge.textContent = call.kind === 'video' ? '🎥' : '📞';

    const text = document.createElement('span');
    text.className = 'card-text';

    const name = document.createElement('strong');
    name.textContent = call.peerName;

    const sub = document.createElement('span');
    sub.className = 'muted';
    sub.textContent = callSubtitle(call);

    text.append(name, sub);
    li.append(badge, text);
    li.addEventListener('click', () => openDmWith(call.peerId, call.peerName));
    list.append(li);
  }
  body.append(list);
}

function callSubtitle(call) {
  const parts = [];
  parts.push(call.direction === 'outgoing' ? 'Outgoing' : 'Incoming');
  if (call.status === 'missed') parts.push('missed');
  else if (call.duration > 0) parts.push(formatDuration(call.duration));
  else if (call.status === 'ringing' || call.status === 'answered') parts.push('not ended');
  parts.push(relativeTime(call.startedAt));
  return parts.join(' · ');
}

function formatDuration(seconds) {
  const m = Math.floor(seconds / 60);
  const sec = seconds % 60;
  return m > 0 ? `${m}m ${sec}s` : `${sec}s`;
}

function relativeTime(ts) {
  const d = new Date(String(ts).replace(' ', 'T') + 'Z');
  const diff = (Date.now() - d.getTime()) / 1000;
  if (diff < 60) return 'just now';
  if (diff < 3600) return `${Math.floor(diff / 60)}m ago`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}h ago`;
  return d.toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
}

function renderActivityPanel(body) {
  const list = document.createElement('ul');
  list.className = 'list cards';
  list.id = 'activity-list';

  if (!state.activity.length) {
    list.append(emptyRow('Nothing new. Unread direct messages and missed calls appear here.'));
  }

  for (const item of state.activity) {
    const li = document.createElement('li');
    li.className = 'card-row';

    const badge = document.createElement('span');
    badge.className = 'card-icon ' + (item.type === 'call' ? 'missed' : 'incoming');
    badge.textContent = item.type === 'call' ? '📞' : '💬';

    const text = document.createElement('span');
    text.className = 'card-text';

    const name = document.createElement('strong');
    name.textContent = item.title;

    const sub = document.createElement('span');
    sub.className = 'muted';
    sub.textContent = `${item.body} · ${relativeTime(item.at)}`;

    text.append(name, sub);
    li.append(badge, text);
    li.addEventListener('click', () => openRoomById(item.roomId));
    list.append(li);
  }
  body.append(list);
}

function renderFilesPanel(body) {
  const list = document.createElement('ul');
  list.className = 'list cards';
  list.id = 'file-list';

  if (!state.files.length) {
    list.append(emptyRow('No files shared yet. Attach one from any conversation.'));
  }

  for (const file of state.files) {
    const li = document.createElement('li');
    li.className = 'card-row';

    const badge = document.createElement('span');
    badge.className = 'card-icon';
    badge.textContent = /^image\//.test(file.mime) ? '🖼️' : '📎';

    const text = document.createElement('span');
    text.className = 'card-text';

    const name = document.createElement('strong');
    name.textContent = file.name;

    const sub = document.createElement('span');
    sub.className = 'muted';
    sub.textContent = `${file.username} · ${file.roomName} · ${fileSize(file.size)} · ${relativeTime(file.at)}`;

    text.append(name, sub);
    li.append(badge, text);
    li.addEventListener('click', () => openRoomById(file.roomId));
    list.append(li);
  }
  body.append(list);
}

async function openRoomById(roomId) {
  const dm = state.dms.find((d) => d.id === roomId);
  if (dm) {
    openRoom({ id: dm.id, kind: 'dm', name: dm.username, otherId: dm.otherId });
    return;
  }
  const room = state.rooms.find((r) => r.id === roomId);
  if (room) openRoom({ id: room.id, kind: 'room', name: room.name });
}

async function openDmWith(peerId, peerName) {
  try {
    const data = await api('/api/dm', { method: 'POST', body: JSON.stringify({ username: peerName }) });
    if (!state.dms.some((d) => d.id === data.room.id)) {
      state.dms.unshift({
        id: data.room.id, username: data.room.username, otherId: data.room.otherId,
        lastMessage: null, otherLastRead: 0
      });
    }
    if (state.socket) state.socket.emit('dm:open');
    renderSidebar();
    openRoom({ id: data.room.id, kind: 'dm', name: data.room.username, otherId: data.room.otherId });
  } catch (err) {
    alert(err.message);
  }
}

function renderOnline() {
  const list = $('online-list');
  if (list) {
    list.innerHTML = '';
    for (const person of state.online) {
      const li = document.createElement('li');
      li.style.cursor = 'default';

      const dot = document.createElement('span');
      dot.className = 'dot-online';

      const label = document.createElement('span');
      label.className = 'label';
      label.textContent = person.username + (state.me && person.id === state.me.id ? ' (you)' : '');

      li.append(dot, label);
      list.append(li);
    }
  }
  const count = $('online-count');
  if (count) count.textContent = `${state.online.length} online`;
}

function toggleDmPicker() {
  const picker = $('user-picker');
  if (!picker) return;
  if (!picker.hidden) {
    picker.hidden = true;
    return;
  }
  api('/api/users')
    .then((data) => {
      state.users = data.users;
      renderUserPicker();
    })
    .catch(() => renderUserPicker());
}

function renderUserPicker() {
  const picker = $('user-picker');
  if (!picker) return;
  picker.innerHTML = '';

  const others = state.users.filter((u) => !state.me || u.id !== state.me.id);
  if (others.length === 0) picker.append(emptyRow('No other users yet'));

  for (const user of others) {
    const li = document.createElement('li');

    const dot = document.createElement('span');
    dot.className = 'presence-dot' + (isOnline(user.id) ? ' online' : '');

    const name = document.createElement('span');
    name.className = 'label';
    name.textContent = '@' + user.username + (user.banned ? ' (suspended)' : '') +
      (isOnline(user.id) ? ' · online' : ' · offline');

    li.append(dot, name);
    li.addEventListener('click', () => {
      picker.hidden = true;
      openDmWith(user.id, user.username);
    });
    picker.append(li);
  }
  picker.hidden = false;
}

async function promptNewRoom() {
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
}

/* ------------------------------------------------------------------ *
 * conversations
 * ------------------------------------------------------------------ */
async function openRoom(target) {
  state.active = target;
  state.otherLastRead = 0;
  els.chatName.textContent = target.kind === 'room' ? '#' + target.name : target.name;
  if (target.kind === 'room') {
    const known = state.rooms.find((r) => r.id === target.id);
    els.chatSub.textContent = known ? memberLine(known) : 'Channel';
  } else {
    els.chatSub.textContent = 'Direct message';
  }
  els.input.disabled = false;
  els.send.disabled = false;
  els.input.placeholder = `Message ${target.kind === 'room' ? '#' + target.name : target.name}`;
  // Call buttons are always visible; in a channel they are disabled, because
  // calls are 1-to-1. Hidden buttons made people think the feature was gone.
  const isDm = target.kind === 'dm';
  els.callAudio.hidden = false;
  els.callVideo.hidden = false;
  els.callAudio.disabled = !isDm;
  els.callVideo.disabled = !isDm;
  els.callAudio.title = isDm ? 'Start a voice call' : 'Calls work in direct messages';
  els.callVideo.title = isDm ? 'Start a video call' : 'Calls work in direct messages';
  els.suggestions.hidden = true;
  els.searchResults.hidden = true;
  els.search.value = '';
  closeSidebar();
  renderSidebar();

  if (state.socket) state.socket.emit('room:join', target.id);

  els.messages.innerHTML = '<p class="empty">Loading messages…</p>';
  try {
    const data = await api(`/api/rooms/${target.id}/messages`);
    if (data.reads && data.reads.length) state.otherLastRead = data.reads[0].lastReadId || 0;

    // Opening a channel joins it, so refresh the member line.
    if (data.room && data.room.kind === 'room' && data.room.members) {
      const known = state.rooms.find((r) => r.id === data.room.id);
      if (known) {
        known.members = data.room.members;
        els.chatSub.textContent = memberLine(known);
        renderSidebar();
      }
    }

    renderMessages(data.messages);
    markRead();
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

function fileSize(bytes) {
  if (bytes < 1024) return bytes + ' B';
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(0) + ' KB';
  return (bytes / 1024 / 1024).toFixed(1) + ' MB';
}

function messageNode(msg) {
  const row = document.createElement('div');
  row.className = 'msg';
  row.dataset.id = msg.id;
  const mine = state.me && msg.user_id === state.me.id;
  if (mine) row.classList.add('mine');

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

  if (msg.kind === 'image') {
    const img = document.createElement('img');
    img.className = 'msg-image';
    img.src = `/api/files/${msg.file_id}`;
    img.alt = msg.file_name || 'Shared image';
    img.loading = 'lazy';
    img.addEventListener('click', () => {
      els.lightboxImg.src = img.src;
      els.lightbox.hidden = false;
    });
    body.append(head, img);
  } else if (msg.kind === 'file') {
    const link = document.createElement('a');
    link.className = 'msg-file';
    link.href = `/api/files/${msg.file_id}`;
    link.setAttribute('download', msg.file_name || 'file');
    link.textContent = `📎 ${msg.file_name || 'file'} · ${fileSize(msg.file_size || 0)}`;
    body.append(head, link);
  } else {
    const text = document.createElement('div');
    text.className = 'msg-text';
    text.textContent = msg.body;   // textContent keeps markup inert
    body.append(head, text);
  }

  row.append(avatar, body);

  if (mine) {
    const ticks = document.createElement('span');
    ticks.className = 'ticks';
    ticks.dataset.id = msg.id;
    row.append(ticks);
    paintTicks(ticks, msg.id);
  }

  const del = document.createElement('button');
  del.className = 'msg-del';
  del.title = 'Delete message';
  del.textContent = '×';
  del.addEventListener('click', async () => {
    if (!confirm('Delete this message?')) return;
    try { await api(`/api/messages/${msg.id}`, { method: 'DELETE' }); } catch (err) { alert(err.message); }
  });
  row.append(del);

  return row;
}

// ✓ = sent, ✓✓ (blue) = the other person has read it. DMs only.
function paintTicks(el, messageId) {
  if (!state.active || state.active.kind !== 'dm') {
    el.textContent = '';
    return;
  }
  const read = state.otherLastRead >= messageId;
  el.textContent = read ? '✓✓' : '✓';
  el.classList.toggle('read', read);
}

function repaintTicks() {
  for (const el of els.messages.querySelectorAll('.ticks')) {
    paintTicks(el, Number(el.dataset.id));
  }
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
  const lastDivider = [...els.messages.querySelectorAll('.msg-day')].pop();
  if (!lastDivider || lastDivider.textContent !== dayLabel(msg.created_at)) {
    const divider = document.createElement('div');
    divider.className = 'msg-day';
    divider.textContent = dayLabel(msg.created_at);
    els.messages.append(divider);
  }
  els.messages.append(messageNode(msg));
  if (shouldScroll) scrollToBottom();
}

function bumpDmPreview(msg) {
  const dm = state.dms.find((d) => d.id === msg.room_id);
  if (!dm) return;
  dm.lastMessage = msg.kind === 'text' ? msg.body : msg.kind === 'image' ? '📷 Photo' : '📎 File';
  dm.lastAt = msg.created_at;
  state.dms.sort((a, b) => (b.lastAt || '').localeCompare(a.lastAt || ''));
  renderSidebar();
}

// Tell the server how far this person has read, so the sender sees ✓✓.
function markRead() {
  if (!state.active || !state.socket) return;
  if (!state.readReceipts) return;
  const rows = els.messages.querySelectorAll('.msg');
  if (!rows.length) return;
  const lastId = Number(rows[rows.length - 1].dataset.id);
  if (!lastId) return;
  state.socket.emit('read:set', { roomId: state.active.id, messageId: lastId });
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
  els.suggestions.hidden = true;

  state.socket.emit('message:send', { roomId: state.active.id, body }, (res) => {
    if (res && !res.ok) alert(res.error || 'Message could not be sent.');
  });
});

/* ------------------------------------------------------------------ *
 * attachments
 * ------------------------------------------------------------------ */
els.attach.addEventListener('click', () => els.fileInput.click());

els.fileInput.addEventListener('change', async () => {
  const file = els.fileInput.files && els.fileInput.files[0];
  els.fileInput.value = '';
  if (!file || !state.active) return;

  if (file.size > 10 * 1024 * 1024) {
    alert('File is too big. Maximum is 10 MB.');
    return;
  }

  const form = new FormData();
  form.append('file', file);

  els.chatSub.textContent = `Uploading ${file.name}…`;
  try {
    await api(`/api/rooms/${state.active.id}/upload`, { method: 'POST', body: form });
  } catch (err) {
    alert(err.message);
  } finally {
    els.chatSub.textContent = state.active.kind === 'dm' ? 'Direct message' : 'Channel';
  }
});

/* ------------------------------------------------------------------ *
 * smart replies
 * ------------------------------------------------------------------ */
els.suggest.addEventListener('click', async () => {
  if (!state.active) return;
  if (!els.suggestions.hidden) {
    els.suggestions.hidden = true;
    return;
  }
  els.suggestions.hidden = false;
  els.suggestions.innerHTML = '<span class="chip muted">Thinking…</span>';

  try {
    const data = await api('/api/ai/suggest', {
      method: 'POST',
      body: JSON.stringify({ roomId: state.active.id })
    });
    els.suggestions.innerHTML = '';
    const tag = document.createElement('span');
    tag.className = 'chip muted';
    tag.textContent = data.source === 'ai' ? 'AI:' : 'Quick replies:';
    els.suggestions.append(tag);

    for (const text of data.suggestions) {
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = 'chip';
      chip.textContent = text;
      chip.addEventListener('click', () => {
        els.input.value = text;
        els.suggestions.hidden = true;
        els.input.focus();
        autoGrow();
      });
      els.suggestions.append(chip);
    }
  } catch (err) {
    els.suggestions.innerHTML = '';
    const chip = document.createElement('span');
    chip.className = 'chip muted';
    chip.textContent = err.message;
    els.suggestions.append(chip);
  }
});

/* ------------------------------------------------------------------ *
 * search
 * ------------------------------------------------------------------ */
els.search.addEventListener('input', () => {
  clearTimeout(state.searchTimer);
  const term = els.search.value.trim();
  if (term.length < 2) {
    els.searchResults.hidden = true;
    return;
  }
  state.searchTimer = setTimeout(async () => {
    try {
      const data = await api(`/api/search?q=${encodeURIComponent(term)}`);
      els.searchResults.innerHTML = '';
      if (!data.results.length) {
        const li = document.createElement('li');
        li.className = 'muted';
        li.style.cursor = 'default';
        li.textContent = 'No matches';
        els.searchResults.append(li);
      }
      for (const hit of data.results) {
        const li = document.createElement('li');
        const room = document.createElement('span');
        room.className = 'tag';
        room.textContent = hit.roomName;
        const text = document.createElement('span');
        text.className = 'label';
        text.textContent = `${hit.username}: ${hit.body}`;
        li.append(room, text);
        li.addEventListener('click', () => {
          const dm = state.dms.find((d) => d.id === hit.roomId);
          if (dm) openRoom({ id: dm.id, kind: 'dm', name: dm.username, otherId: dm.otherId });
          else {
            const r = state.rooms.find((x) => x.id === hit.roomId);
            if (r) openRoom({ id: r.id, kind: 'room', name: r.name });
          }
        });
        els.searchResults.append(li);
      }
      els.searchResults.hidden = false;
    } catch { /* ignore */ }
  }, 300);
});

/* ------------------------------------------------------------------ *
 * admin panel
 * ------------------------------------------------------------------ */
async function openAdmin() {
  els.adminModal.hidden = false;
  els.adminBody.innerHTML = '<p class="muted">Loading…</p>';
  try {
    const data = await api('/api/admin/overview');
    renderAdmin(data);
  } catch (err) {
    els.adminBody.innerHTML = '';
    const p = document.createElement('p');
    p.className = 'muted';
    p.textContent = err.message;
    els.adminBody.append(p);
  }
}

function statCard(label, value) {
  const div = document.createElement('div');
  div.className = 'stat';
  const v = document.createElement('strong');
  v.textContent = String(value);
  const l = document.createElement('span');
  l.textContent = label;
  div.append(v, l);
  return div;
}

function renderAdmin(data) {
  els.adminBody.innerHTML = '';

  const stats = document.createElement('div');
  stats.className = 'stats';
  stats.append(
    statCard('Users', data.users),
    statCard('Messages', data.messages),
    statCard('Today', data.messagesToday),
    statCard('Channels', data.rooms),
    statCard('Files', data.files),
    statCard('Storage', fileSize(data.fileBytes))
  );
  els.adminBody.append(stats);

  const h = document.createElement('h3');
  h.textContent = 'People';
  els.adminBody.append(h);

  const table = document.createElement('div');
  table.className = 'admin-users';

  for (const user of data.usersList) {
    const row = document.createElement('div');
    row.className = 'admin-row';

    const name = document.createElement('span');
    name.className = 'admin-name';
    name.textContent = user.username + (user.role === 'admin' ? ' · admin' : '') + (user.banned ? ' · suspended' : '');

    const actions = document.createElement('span');
    actions.className = 'admin-actions';

    if (user.role !== 'admin') {
      const banBtn = document.createElement('button');
      banBtn.className = 'btn small';
      banBtn.textContent = user.banned ? 'Unsuspend' : 'Suspend';
      banBtn.addEventListener('click', async () => {
        await api(`/api/admin/users/${user.id}/ban`, {
          method: 'POST',
          body: JSON.stringify({ banned: !user.banned })
        });
        openAdmin();
      });
      actions.append(banBtn);

      const adminBtn = document.createElement('button');
      adminBtn.className = 'btn small';
      adminBtn.textContent = 'Make admin';
      adminBtn.addEventListener('click', async () => {
        await api(`/api/admin/users/${user.id}/role`, {
          method: 'POST',
          body: JSON.stringify({ role: 'admin' })
        });
        openAdmin();
      });
      actions.append(adminBtn);
    }

    row.append(name, actions);
    table.append(row);
  }

  if (data.topUsers.length) {
    const h2 = document.createElement('h3');
    h2.textContent = 'Most active';
    table.append(h2);
    for (const t of data.topUsers) {
      const row = document.createElement('div');
      row.className = 'admin-row';
      const name = document.createElement('span');
      name.className = 'admin-name';
      name.textContent = t.username;
      const count = document.createElement('span');
      count.className = 'muted';
      count.textContent = `${t.messages} messages`;
      row.append(name, count);
      table.append(row);
    }
  }

  els.adminBody.append(table);
}

els.adminBtn.addEventListener('click', openAdmin);
els.adminClose.addEventListener('click', () => { els.adminModal.hidden = true; });

/* ------------------------------------------------------------------ *
 * notifications
 * ------------------------------------------------------------------ */
els.notifyBtn.addEventListener('click', async () => {
  const permission = await Notification.requestPermission();
  els.notifyBtn.hidden = permission !== 'default';
});

function notify(msg) {
  if (!('Notification' in window) || Notification.permission !== 'granted') return;
  if (!document.hidden) return;
  if (state.me && msg.user_id === state.me.id) return;
  try {
    const n = new Notification(`${msg.username}${state.active && msg.room_id === state.active.id ? '' : ' · new message'}`, {
      body: msg.kind === 'text' ? msg.body.slice(0, 120) : msg.kind === 'image' ? '📷 Photo' : '📎 File',
      tag: 'chat-' + msg.room_id
    });
    n.onclick = () => { window.focus(); n.close(); };
  } catch { /* notifications blocked */ }
}

/* ------------------------------------------------------------------ *
 * voice / video calls — mesh WebRTC, floating window, invites
 * ------------------------------------------------------------------ */
const RTC_CONFIG = {
  iceServers: [{ urls: 'stun:stun.l.google.com:19302' }]
};

function isOnline(userId) {
  return state.online.some((p) => p.id === Number(userId));
}

function nameOf(userId) {
  const person = state.online.find((p) => p.id === Number(userId));
  if (person) return person.username;
  const dm = state.dms.find((d) => d.otherId === Number(userId));
  if (dm) return dm.username;
  const user = state.users.find((u) => u.id === Number(userId));
  return user ? user.username : 'Someone';
}

function newCallId() {
  return 'c' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
}

function currentPeerId() {
  if (!state.active || state.active.kind !== 'dm') return null;
  if (state.active.otherId) return state.active.otherId;
  const dm = state.dms.find((d) => d.id === state.active.id);
  return dm ? dm.otherId : null;
}

function setCallStatus(text) {
  if (els.callStatus) els.callStatus.textContent = text;
}

async function getMedia(video) {
  return navigator.mediaDevices.getUserMedia({
    audio: true,
    video: video ? { width: { ideal: 640 }, height: { ideal: 480 } } : false
  });
}

function signalTo(to, type, data) {
  if (!state.socket || !state.call) return;
  state.socket.emit('call:signal', { to, type, data, callId: state.call.id });
}

/* --- tiles ---------------------------------------------------------- */
function tileFor(peerId, name, stream, isLocal) {
  let tile = els.callTiles.querySelector(`[data-peer="${peerId}"]`);
  if (!tile) {
    tile = document.createElement('div');
    tile.className = 'call-tile';
    tile.dataset.peer = String(peerId);

    const video = document.createElement('video');
    video.autoplay = true;
    video.playsInline = true;
    video.dataset.local = isLocal ? 'true' : 'false';
    video.dataset.peer = String(peerId);
    if (isLocal) video.muted = true;

    const label = document.createElement('span');
    label.className = 'tile-name';

    tile.append(video, label);
    els.callTiles.append(tile);
  }

  const video = tile.querySelector('video');
  if (!isLocal) {
    video.muted = false;
    video.volume = 1;
  }
  if (video.srcObject !== stream) {
    video.srcObject = stream || null;
    video.play().catch(() => showSoundHint());
  }

  const label = tile.querySelector('.tile-name');
  const hasVideo = !!(stream && stream.getVideoTracks().length);
  label.textContent = (name || 'Someone') + (isLocal ? ' (you)' : '');

  const off = tile.querySelector('.tile-off');
  if (hasVideo) {
    if (off) off.remove();
  } else if (!off) {
    const hint = document.createElement('span');
    hint.className = 'tile-off';
    hint.textContent = 'Camera off';
    tile.append(hint);
  }

  return tile;
}

// Some browsers refuse to play an unmuted <video> until it is tapped, and a
// hidden tile can be paused. A plain <audio> element per peer carries the sound
// regardless, which is what actually makes the call audible.
function ensureAudioSink(peerId, stream) {
  if (!els.callSinks) return;
  let sink = els.callSinks.querySelector(`[data-peer="${peerId}"]`);
  if (!sink) {
    sink = document.createElement('audio');
    sink.autoplay = true;
    sink.dataset.peer = String(peerId);
    els.callSinks.append(sink);
  }
  sink.muted = false;
  sink.volume = 1;
  if (sink.srcObject !== stream) {
    sink.srcObject = stream;
    sink.play().catch(() => showSoundHint());
  }
}

let audioCtx = null;
function analyserFor(stream) {
  if (!stream || !stream.getAudioTracks().length) return null;
  try {
    if (!audioCtx) audioCtx = new (window.AudioContext || window.webkitAudioContext)();
    const source = audioCtx.createMediaStreamSource(stream);
    const analyser = audioCtx.createAnalyser();
    analyser.fftSize = 512;
    source.connect(analyser);
    return analyser;
  } catch {
    return null;
  }
}

function levelOf(analyser) {
  if (!analyser) return 0;
  const data = new Uint8Array(analyser.frequencyBinCount);
  analyser.getByteTimeDomainData(data);
  let peak = 0;
  for (const v of data) peak = Math.max(peak, Math.abs(v - 128));
  return peak;
}

function bars(level) {
  const filled = Math.min(5, Math.round((level / 40) * 5));
  return '▮'.repeat(filled) + '▯'.repeat(5 - filled);
}

function startMeters() {
  stopMeters();
  state.meterTimer = setInterval(() => {
    const call = state.call;
    if (!call || !els.callDiag) return;

    if (!call.micAnalyser && call.stream) call.micAnalyser = analyserFor(call.stream);

    const mine = levelOf(call.micAnalyser);
    const parts = [`Mic ${bars(mine)}`];

    for (const peer of call.peers.values()) {
      if (!peer.analyser) peer.analyser = analyserFor(peer.stream);
      const lvl = levelOf(peer.analyser);
      parts.push(`${peer.name} ${bars(lvl)}`);
      // Sound is arriving but the element is paused: resume it.
      if (lvl > 6) {
        const sink = els.callSinks && els.callSinks.querySelector(`[data-peer="${peer.id}"]`);
        if (sink && sink.paused) sink.play().catch(() => {});
      }
    }

    const states = [...call.peers.values()].map((p) => p.pc.connectionState).join(', ');
    els.callDiag.textContent = parts.join(' · ') + (states ? ` · ${states}` : '');
  }, 500);
}

function stopMeters() {
  if (state.meterTimer) clearInterval(state.meterTimer);
  state.meterTimer = null;
}

function showSoundHint() {
  if (els.callSound) els.callSound.hidden = false;
}

function clearSoundHint() {
  if (els.callSound) els.callSound.hidden = true;
}

function renderTiles() {
  const call = state.call;
  if (!call || !els.callTiles) return;

  const live = new Set();
  tileFor('me', (state.me && state.me.username) || 'You', call.stream, true);
  live.add('me');

  for (const peer of call.peers.values()) {
    tileFor(peer.id, peer.name, peer.stream, false);
    live.add(String(peer.id));
  }

  for (const tile of [...els.callTiles.children]) {
    if (!live.has(tile.dataset.peer)) tile.remove();
  }

  const count = els.callTiles.children.length;
  for (const tile of els.callTiles.children) {
    tile.classList.toggle('solo', count === 1);
  }
}

/* --- panel ---------------------------------------------------------- */
function showCallPanel(title) {
  els.callTitle.textContent = title;
  els.callModal.hidden = false;
  els.callModal.classList.remove('minimised');
  renderTiles();
}

function hideCallPanel() {
  els.callModal.hidden = true;
  if (els.callInvite) els.callInvite.hidden = true;
  els.callTiles.innerHTML = '';
}

/* --- peers ---------------------------------------------------------- */
function peerConnection(peerId, name) {
  const call = state.call;
  const pc = new RTCPeerConnection(RTC_CONFIG);
  const peer = { id: peerId, name, pc, stream: new MediaStream(), connected: false, queue: [] };
  call.peers.set(peerId, peer);

  pc.onicecandidate = (event) => {
    if (event.candidate) signalTo(peerId, 'ice', event.candidate);
  };

  pc.ontrack = (event) => {
    const incoming = event.streams && event.streams[0]
      ? event.streams[0]
      : new MediaStream([event.track]);

    for (const track of incoming.getTracks()) {
      if (!peer.stream.getTracks().includes(track)) peer.stream.addTrack(track);
    }

    peer.connected = true;
    ensureAudioSink(peerId, peer.stream);
    renderTiles();
    if (pc.connectionState === 'connected') setCallStatus('Connected');
  };

  pc.onnegotiationneeded = async () => {
    if (!peer.started || state.call !== call) return;
    try {
      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      signalTo(peerId, 'offer', offer);
    } catch { /* ignore */ }
  };

  pc.onconnectionstatechange = () => {
    const state = pc.connectionState;
    if (state === 'connected') {
      call.mediaLive = true;
      clearTimeout(call.watchdog);
      setCallStatus('Connected');
      for (const p of call.peers.values()) ensureAudioSink(p.id, p.stream);
      resumeAudio();
    } else if (state === 'failed') {
      setCallStatus('Could not connect — network is blocking the audio');
    } else if (state === 'disconnected') {
      setCallStatus('Reconnecting…');
    }
  };

  if (call.stream) {
    for (const track of call.stream.getTracks()) pc.addTrack(track, call.stream);
  }

  // If no media arrives in time, say so instead of showing a green "Connected".
  if (!call.watchdog) {
    call.watchdog = setTimeout(() => {
      if (!state.call || state.call !== call) return;
      if (call.mediaLive) return;
      setCallStatus('No audio — this network is blocking the call. Try the same WiFi, or add a TURN server.');
    }, 15000);
  }

  return peer;
}

function closePeer(peerId) {
  const call = state.call;
  if (!call) return;
  const peer = call.peers.get(peerId);
  if (peer) {
    try { peer.pc.close(); } catch { /* ignore */ }
    call.peers.delete(peerId);
  }
  const tile = els.callTiles.querySelector(`[data-peer="${peerId}"]`);
  if (tile) tile.remove();
  renderTiles();
}

/* --- starting a call ------------------------------------------------ */
async function startCall(video) {
  if (state.call) {
    alert('You are already in a call.');
    return;
  }
  const peerId = currentPeerId();
  if (!peerId) {
    alert('Start a call from a direct message.');
    return;
  }

  const kind = video ? 'video' : 'audio';
  state.call = {
    id: newCallId(), kind, peers: new Map(), stream: null,
    sharing: false, muted: false, camOff: !video
  };

  try {
    state.call.stream = await getMedia(video);
  } catch (err) {
    state.call = null;
    alert('Could not access camera or microphone: ' + err.message);
    return;
  }

  showCallPanel(video ? 'Video call' : 'Voice call');
  startMeters();
  setCallStatus('Ringing…');
  els.callCam.textContent = video ? 'Camera off' : 'Camera on';

  state.socket.emit('call:start', { callId: state.call.id, kind, peers: [peerId] });

  const peer = peerConnection(peerId, nameOf(peerId));
  const offer = await peer.pc.createOffer();
  await peer.pc.setLocalDescription(offer);
  peer.started = true;
  signalTo(peerId, 'offer', offer);
}

/* --- incoming ------------------------------------------------------- */
let pendingInvite = null;

function showIncoming(invite) {
  pendingInvite = invite;
  els.callTiles.innerHTML = '';
  els.callModal.hidden = false;
  els.callModal.classList.remove('minimised');
  els.callTitle.textContent = invite.invited ? 'Group call invite' : 'Incoming call';
  setCallStatus(`${invite.username} is calling…`);

  const controls = document.querySelector('.call-controls');
  controls.innerHTML = '';

  const accept = document.createElement('button');
  accept.className = 'btn primary';
  accept.textContent = 'Accept';
  accept.addEventListener('click', () => {
    controls.innerHTML = DEFAULT_CONTROLS;
    bindControls();
    acceptIncoming(invite);
  });

  const decline = document.createElement('button');
  decline.className = 'btn danger';
  decline.textContent = 'Decline';
  decline.addEventListener('click', () => {
    if (invite.callId) {
      state.socket.emit('call:signal', { to: invite.from, type: 'decline', data: null, callId: invite.callId });
      state.socket.emit('call:leave', { callId: invite.callId });
    }
    pendingInvite = null;
    hideCallPanel();
  });

  controls.append(accept, decline);
}

async function acceptIncoming(invite) {
  const kind = invite.video ? 'video' : 'audio';
  state.call = {
    id: invite.callId || newCallId(), kind, peers: new Map(), stream: null,
    sharing: false, muted: false, camOff: !invite.video
  };

  try {
    state.call.stream = await getMedia(invite.video);
  } catch (err) {
    state.call = null;
    hideCallPanel();
    alert('Could not access camera or microphone: ' + err.message);
    return;
  }

  showCallPanel(invite.video ? 'Video call' : 'Voice call');
  startMeters();
  setCallStatus('Connecting…');
  els.callCam.textContent = invite.video ? 'Camera off' : 'Camera on';

  state.socket.emit('call:join', { callId: state.call.id });

  if (invite.data) {
    const peer = peerConnection(invite.from, invite.username);
    await peer.pc.setRemoteDescription(new RTCSessionDescription(invite.data));
    const answer = await peer.pc.createAnswer();
    await peer.pc.setLocalDescription(answer);
    peer.started = true;
    signalTo(invite.from, 'answer', answer);
    for (const candidate of peer.queue) {
      try { await peer.pc.addIceCandidate(candidate); } catch { /* ignore */ }
    }
    peer.queue = [];
  }
  pendingInvite = null;
  renderTiles();
}

/* --- signalling ----------------------------------------------------- */
function hasVideo(data) {
  return !!(data && data.sdp && String(data.sdp).includes('m=video'));
}

async function handleSignal(signal) {
  const call = state.call;

  if (signal.type === 'offer') {
    if (call && (!signal.callId || signal.callId === call.id)) {
      const existing = call.peers.get(signal.from);

      // A peer we are already connected to sent a new offer: they turned the
      // camera on or started sharing. Answer it instead of ignoring it.
      if (existing) {
        try {
          await existing.pc.setRemoteDescription(new RTCSessionDescription(signal.data));
          const reAnswer = await existing.pc.createAnswer();
          await existing.pc.setLocalDescription(reAnswer);
          signalTo(signal.from, 'answer', reAnswer);
          for (const candidate of existing.queue) {
            try { await existing.pc.addIceCandidate(candidate); } catch { /* ignore */ }
          }
          existing.queue = [];
          renderTiles();
        } catch { /* ignore */ }
        return;
      }

      const peer = peerConnection(signal.from, signal.username);
      await peer.pc.setRemoteDescription(new RTCSessionDescription(signal.data));
      const answer = await peer.pc.createAnswer();
      await peer.pc.setLocalDescription(answer);
      peer.started = true;
      signalTo(signal.from, 'answer', answer);
      for (const candidate of peer.queue) {
        try { await peer.pc.addIceCandidate(candidate); } catch { /* ignore */ }
      }
      peer.queue = [];
      renderTiles();
      return;
    }

    if (call) {
      signalTo(signal.from, 'busy', null);
      return;
    }

    showIncoming({
      from: signal.from,
      username: signal.username,
      callId: signal.callId || newCallId(),
      data: signal.data,
      video: hasVideo(signal.data),
      invited: false
    });
    return;
  }

  if (signal.type === 'answer') {
    const peer = call && call.peers.get(signal.from);
    if (!peer) return;
    try {
      await peer.pc.setRemoteDescription(new RTCSessionDescription(signal.data));
      peer.started = true;

      // Candidates that arrived before the answer were parked; they are the
      // only way the two browsers find each other, so send them through now.
      for (const candidate of peer.queue) {
        try { await peer.pc.addIceCandidate(candidate); } catch { /* ignore */ }
      }
      peer.queue = [];
      setCallStatus('Connecting…');
    } catch { setCallStatus('Could not connect'); }
    return;
  }

  if (signal.type === 'ice') {
    const peer = call && call.peers.get(signal.from);
    if (!peer) return;
    if (!peer.pc.remoteDescription) {
      peer.queue.push(signal.data);
      return;
    }
    try { await peer.pc.addIceCandidate(signal.data); } catch { /* ignore */ }
    return;
  }

  if (signal.type === 'busy') {
    alert('That person is already on a call.');
    leaveCall(false);
    return;
  }

  if (signal.type === 'end' || signal.type === 'decline') {
    if (!call) return;
    closePeer(signal.from);
    if (call.peers.size === 0) leaveCall(false);
  }
}

/* --- controls ------------------------------------------------------- */
const DEFAULT_CONTROLS = `
  <button class="btn" id="call-mute">Mute</button>
  <button class="btn" id="call-cam">Camera off</button>
  <button class="btn" id="call-share">Share screen</button>
  <button class="btn" id="call-add">Add member</button>
  <button class="btn danger" id="call-end">End call</button>`;

function bindControls() {
  els.callMute = $('call-mute');
  els.callCam = $('call-cam');
  els.callShare = $('call-share');
  els.callAdd = $('call-add');
  els.callEnd = $('call-end');

  els.callEnd.addEventListener('click', () => leaveCall(true));
  els.callAdd.addEventListener('click', () => toggleInviteList());

  els.callMute.addEventListener('click', () => {
    const call = state.call;
    if (!call || !call.stream) return;
    const track = call.stream.getAudioTracks()[0];
    if (!track) return;
    track.enabled = !track.enabled;
    call.muted = !track.enabled;
    els.callMute.textContent = track.enabled ? 'Mute' : 'Unmute';
  });

  els.callCam.addEventListener('click', async () => {
    const call = state.call;
    if (!call || !call.stream) return;

    const existing = call.stream.getVideoTracks()[0];
    if (existing) {
      existing.enabled = !existing.enabled;
      call.camOff = !existing.enabled;
      els.callCam.textContent = existing.enabled ? 'Camera off' : 'Camera on';
      return;
    }

    // Voice call: add a camera to every connection.
    try {
      const extra = await navigator.mediaDevices.getUserMedia({ video: true });
      const track = extra.getVideoTracks()[0];
      call.stream.addTrack(track);
      call.cameraTrack = track;
      for (const peer of call.peers.values()) peer.pc.addTrack(track, call.stream);
      els.callCam.textContent = 'Camera off';
      setCallStatus('Turning camera on…');
      renderTiles();
    } catch {
      alert('Camera not available.');
    }
  });

  els.callShare.addEventListener('click', () => toggleScreenShare());
}

async function toggleInviteList() {
  const call = state.call;
  if (!call) return;

  if (!els.callInvite.hidden) {
    els.callInvite.hidden = true;
    return;
  }

  els.callInvite.hidden = false;
  els.inviteList.innerHTML = '';

  let users = state.users;
  try {
    const data = await api('/api/users');
    state.users = data.users;
    users = data.users;
  } catch { /* use what we have */ }

  const inCall = new Set([...(state.me ? [state.me.id] : []), ...call.peers.keys()].map(Number));
  const candidates = users.filter((u) => !inCall.has(Number(u.id)) && !u.banned);

  if (!candidates.length) {
    const li = document.createElement('li');
    li.className = 'muted';
    li.style.cursor = 'default';
    li.textContent = 'Nobody else to invite';
    els.inviteList.append(li);
    return;
  }

  for (const user of candidates) {
    const li = document.createElement('li');
    const dot = document.createElement('span');
    dot.className = 'presence-dot' + (isOnline(user.id) ? ' online' : '');
    const name = document.createElement('span');
    name.className = 'label';
    name.textContent = user.username + (isOnline(user.id) ? ' · online' : ' · offline');

    li.append(dot, name);
    li.addEventListener('click', () => {
      state.socket.emit('call:invite', { callId: state.call.id, to: user.id });
      els.callInvite.hidden = true;
      setCallStatus(`Invited ${user.username}…`);
    });
    els.inviteList.append(li);
  }
}

async function toggleScreenShare() {
  const call = state.call;
  if (!call) return;

  if (call.sharing) {
    const sender = firstVideoSender(call);
    if (sender) {
      try { await sender.replaceTrack(call.cameraTrack || null); } catch { /* ignore */ }
    }
    if (call.shareStream) {
      call.shareStream.getTracks().forEach((t) => t.stop());
      call.shareStream = null;
    }
    call.sharing = false;
    els.callShare.textContent = 'Share screen';
    setCallStatus('Connected');
    return;
  }

  let display;
  try {
    display = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: false });
  } catch { return; }

  const track = display.getVideoTracks()[0];
  if (!track) return;

  call.shareStream = display;
  let replaced = false;
  for (const peer of call.peers.values()) {
    const sender = peer.pc.getSenders().find((s) => s.track && s.track.kind === 'video');
    if (sender) {
      await sender.replaceTrack(track);
      replaced = true;
    } else {
      peer.pc.addTrack(track, display);   // triggers renegotiation for that peer
    }
  }

  call.sharing = true;
  track.onended = () => toggleScreenShare();
  els.callShare.textContent = 'Stop sharing';
  setCallStatus(replaced ? 'Sharing your screen' : 'Sharing your screen…');
}

function firstVideoSender(call) {
  for (const peer of call.peers.values()) {
    const sender = peer.pc.getSenders().find((s) => s.track && s.track.kind === 'video');
    if (sender) return sender;
  }
  return null;
}

function leaveCall(notify) {
  const call = state.call;
  if (!call) return;

  if (notify !== false && state.socket) {
    state.socket.emit('call:leave', { callId: call.id });
    for (const peerId of call.peers.keys()) signalTo(peerId, 'end', null);
  }

  clearTimeout(call.watchdog);
  for (const peerId of [...call.peers.keys()]) closePeer(peerId);
  if (call.stream) call.stream.getTracks().forEach((t) => t.stop());
  if (call.shareStream) call.shareStream.getTracks().forEach((t) => t.stop());

  state.call = null;
  pendingInvite = null;
  if (els.callSinks) els.callSinks.innerHTML = '';
  stopMeters();
  clearSoundHint();
  hideCallPanel();
}

/* --- dragging the floating window ----------------------------------- */
(function makeDraggable() {
  const handle = $('call-drag');
  const panel = $('call-modal');
  if (!handle || !panel) return;

  let startX = 0, startY = 0, originLeft = 0, originTop = 0, dragging = false;

  handle.addEventListener('pointerdown', (event) => {
    if (event.target.closest('button')) return;
    const rect = panel.getBoundingClientRect();
    panel.style.left = rect.left + 'px';
    panel.style.top = rect.top + 'px';
    panel.style.right = 'auto';
    panel.style.bottom = 'auto';
    startX = event.clientX;
    startY = event.clientY;
    originLeft = rect.left;
    originTop = rect.top;
    dragging = true;
    handle.setPointerCapture(event.pointerId);
  });

  handle.addEventListener('pointermove', (event) => {
    if (!dragging) return;
    const left = Math.min(Math.max(0, originLeft + event.clientX - startX), window.innerWidth - 120);
    const top = Math.min(Math.max(0, originTop + event.clientY - startY), window.innerHeight - 60);
    panel.style.left = left + 'px';
    panel.style.top = top + 'px';
  });

  handle.addEventListener('pointerup', () => { dragging = false; });
})();

function resumeAudio() {
  let blocked = false;
  for (const el of [...els.callTiles.querySelectorAll('video'), ...els.callSinks.querySelectorAll('audio')]) {
    el.muted = el.dataset.peer === 'me' ? true : false;
    const attempt = el.play();
    if (attempt && attempt.catch) attempt.catch(() => { blocked = true; });
  }
  if (!blocked) clearSoundHint();
}

els.callSound.addEventListener('click', () => {
  resumeAudio();
  clearSoundHint();
});

$('call-min').addEventListener('click', () => {
  els.callModal.classList.toggle('minimised');
});

bindControls();
els.callAudio.addEventListener('click', () => startCall(false));
els.callVideo.addEventListener('click', () => startCall(true));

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
      if (!document.hidden) markRead();
    } else {
      bumpDmPreview(msg);
    }
    notify(msg);
  });

  socket.on('message:delete', ({ id }) => {
    const row = els.messages.querySelector(`.msg[data-id="${id}"]`);
    if (row) row.remove();
  });

  socket.on('dm:new', (dm) => {
    if (!state.dms.some((d) => d.id === dm.id)) {
      state.dms.unshift(dm);
      renderSidebar();
    }
  });

  socket.on('presence', (list) => {
    state.online = list;
    if (state.section === 'chat' || state.section === 'teams') renderSidebar();
    else renderOnline();
  });

  socket.on('rooms:changed', (rooms) => {
    state.rooms = rooms;
    renderSidebar();
  });

  socket.on('read:update', ({ roomId, userId, lastReadId }) => {
    if (!state.active || roomId !== state.active.id) return;
    if (state.me && userId === state.me.id) return;
    state.otherLastRead = Math.max(state.otherLastRead, lastReadId);
    const dm = state.dms.find((d) => d.id === roomId);
    if (dm) dm.otherLastRead = state.otherLastRead;
    repaintTicks();
  });

  socket.on('typing', ({ roomId, userId, username }) => {
    if (!state.active || roomId !== state.active.id) return;
    if (state.me && userId === state.me.id) return;

    els.typing.hidden = false;
    els.typing.textContent = `${username} is typing…`;

    clearTimeout(state.typingTimers.get(userId));
    state.typingTimers.set(userId, setTimeout(() => clearTyping(userId), 3000));
  });

  socket.on('call:signal', (signal) => { handleSignal(signal); });

  socket.on('call:invite', (invite) => {
    if (state.call) return;   // already busy
    showIncoming({
      from: invite.from,
      username: invite.username,
      callId: invite.callId,
      data: null,
      video: invite.kind === 'video',
      invited: true
    });
  });

  socket.on('call:peers', async ({ callId, peers }) => {
    const call = state.call;
    if (!call || call.id !== callId) return;

    for (const person of peers) {
      if (call.peers.has(person.id)) continue;
      const peer = peerConnection(person.id, person.username);
      const offer = await peer.pc.createOffer();
      await peer.pc.setLocalDescription(offer);
      peer.started = true;
      signalTo(person.id, 'offer', offer);
    }
    renderTiles();
  });

  socket.on('call:peer-joined', ({ callId, username }) => {
    const call = state.call;
    if (!call || call.id !== callId) return;
    setCallStatus(`${username} joined`);
  });

  socket.on('call:peer-left', ({ callId, userId }) => {
    const call = state.call;
    if (!call || call.id !== callId) return;
    closePeer(userId);
    if (call.peers.size === 0) leaveCall(false);
  });

  socket.on('account:banned', () => {
    alert('Your account has been suspended by an admin.');
    window.location.reload();
  });

  socket.on('connect_error', (err) => {
    if (!err) return;
    if (err.message === 'unauthorized') {
      if (state.socket) state.socket.disconnect();
      state.socket = null;
      showAuth();
    } else if (err.message === 'banned') {
      alert('Your account has been suspended by an admin.');
      window.location.reload();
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
$('logout').addEventListener('click', async () => {
  try { await api('/api/logout', { method: 'POST' }); } catch { /* ignore */ }
  if (state.socket) state.socket.disconnect();
  state.socket = null;
  state.me = null;
  state.active = null;
  els.messages.innerHTML = '';
  showAuth();
});

els.lightbox.addEventListener('click', () => { els.lightbox.hidden = true; });

/* ------------------------------------------------------------------ *
 * theme
 * ------------------------------------------------------------------ */
function paintReceiptsButton() {
  if (!els.receiptsBtn) return;
  els.receiptsBtn.textContent = `Read receipts: ${state.readReceipts ? 'on' : 'off'}`;
}

async function toggleReceipts() {
  const next = !state.readReceipts;
  try {
    await api('/api/settings/read-receipts', {
      method: 'POST',
      body: JSON.stringify({ enabled: next })
    });
    state.readReceipts = next;
    paintReceiptsButton();
    if (!next) {
      state.otherLastRead = 0;
      repaintTicks();
    }
    markRead();
  } catch (err) {
    alert(err.message);
  }
}

function applyTheme(theme) {
  document.documentElement.dataset.theme = theme;
  localStorage.setItem('chat-theme', theme);
  if (els.themeMenu) {
    els.themeMenu.textContent = theme === 'light' ? 'Switch to dark theme' : 'Switch to light theme';
  }
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute('content', theme === 'light' ? '#f5f6f8' : '#12141a');
}

function toggleTheme() {
  applyTheme(document.documentElement.dataset.theme === 'light' ? 'dark' : 'light');
}

els.receiptsBtn.addEventListener('click', toggleReceipts);
els.themeToggle.addEventListener('click', toggleTheme);
els.themeMenu.addEventListener('click', toggleTheme);

/* ------------------------------------------------------------------ *
 * rail sections
 * ------------------------------------------------------------------ */
document.querySelectorAll('.rail-btn[data-section]').forEach((btn) => {
  btn.addEventListener('click', () => setSection(btn.dataset.section));
});

async function setSection(section) {
  state.section = section;
  document.querySelectorAll('.rail-btn[data-section]').forEach((b) => {
    b.classList.toggle('active', b.dataset.section === section);
  });

  if (section === 'calls') await loadCalls();
  if (section === 'activity') await loadActivity();
  if (section === 'files') await loadFiles();

  renderSidebar();
  closeSidebar();
}

async function loadCalls() {
  try {
    const data = await api('/api/calls');
    state.calls = data.calls;
  } catch { state.calls = []; }
}

async function loadActivity() {
  try {
    const data = await api('/api/activity');
    state.activity = data.items;
    const count = state.activity.length;
    if (els.badgeActivity) {
      els.badgeActivity.hidden = count === 0;
      els.badgeActivity.textContent = count > 9 ? '9+' : String(count);
    }
  } catch { /* not signed in yet */ }
}

async function loadFiles() {
  try {
    const data = await api('/api/files');
    state.files = data.files;
  } catch { state.files = []; }
}

/* ------------------------------------------------------------------ *
 * profile menu
 * ------------------------------------------------------------------ */
els.profileBtn.addEventListener('click', (event) => {
  event.stopPropagation();
  els.profileMenu.hidden = !els.profileMenu.hidden;
});

document.addEventListener('click', (event) => {
  if (!els.profileMenu.hidden && !els.profileMenu.contains(event.target) && event.target !== els.profileBtn) {
    els.profileMenu.hidden = true;
  }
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
