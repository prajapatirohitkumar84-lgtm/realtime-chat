'use strict';

// Must match the server's BUILD stamp. The footer shows the server's version, so
// without this a cached bundle can claim to be new while running old code.
const CLIENT_BUILD = 'v7.1';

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
  files: [],
  statusGroups: [],
  statusView: null
};

const $ = (id) => document.getElementById(id);

const els = {
  auth: $('auth'), authForm: $('auth-form'), authUser: $('auth-username'), authPass: $('auth-password'),
  phoneInput: $('phone-input'), otpInput: $('otp-input'), otpField: $('otp-field'),
  otpSend: $('otp-send'), otpVerify: $('otp-verify'), otpResend: $('otp-resend'),
  otpError: $('otp-error'), otpHint: $('otp-hint'),
  nameInput: $('name-input'), nameField: $('name-field'),
  tabPhone: $('tab-phone'), tabPassword: $('tab-password'),
  panePhone: $('pane-phone'), panePassword: $('pane-password'),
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
  callTimer: $('call-timer'), callAvatar: $('call-avatar'),
  incomingCall: $('incoming-call'), incomingName: $('incoming-name'),
  incomingAvatar: $('incoming-avatar'), incomingKind: $('incoming-kind'),
  incomingAccept: $('incoming-accept'), incomingDecline: $('incoming-decline'),
  statusView: $('status-view'), statusWho: $('status-who'), statusBars: $('status-bars'),
  statusBody: $('status-body'), statusFoot: $('status-foot'),
  statusCompose: $('status-compose'), statusText: $('status-text'),
  statusFileName: $('status-file-name'), statusAudience: $('status-audience'),
  statusPick: $('status-pick'), statusFile: $('status-file'), statusPost: $('status-post'),
  badgeStatus: $('badge-status'),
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
function setAuthMode() {
  // Password sign-in only: accounts are created with a mobile number.
  els.authSub.textContent = 'Sign in with your username';
  els.authSubmit.textContent = 'Sign in';
  els.authError.hidden = true;
}

function showAuth() {
  els.app.hidden = true;
  els.auth.hidden = false;
  els.authUser.focus();
}

function setAuthTab(tab) {
  const phone = tab === 'phone';
  els.panePhone.hidden = !phone;
  els.panePassword.hidden = phone;
  els.tabPhone.classList.toggle('active', phone);
  els.tabPassword.classList.toggle('active', !phone);
  if (els.otpError) els.otpError.hidden = true;
}

els.tabPhone.addEventListener('click', () => setAuthTab('phone'));
els.tabPassword.addEventListener('click', () => setAuthTab('password'));

/* --- mobile or email + OTP --- */
let otpPhone = null;
state.contactChannel = 'sms';

function setContactChannel(channel) {
  state.contactChannel = channel;
  const email = channel === 'email';
  $('channel-sms').classList.toggle('active', !email);
  $('channel-email').classList.toggle('active', email);

  const input = els.phoneInput;
  input.type = email ? 'email' : 'tel';
  input.inputMode = email ? 'email' : 'numeric';
  input.autocomplete = email ? 'email' : 'tel';
  input.placeholder = email ? 'you@example.com' : '98765 43210';
  input.maxLength = email ? 120 : 16;
  input.value = '';
  $('contact-label').textContent = email ? 'Email address' : 'Mobile number';
  els.otpField.hidden = true;
  els.otpVerify.hidden = true;
  els.otpHint.hidden = true;
  els.otpError.hidden = true;
}

$('channel-sms').addEventListener('click', () => setContactChannel('sms'));
$('channel-email').addEventListener('click', () => setContactChannel('email'));

function showOtpError(message) {
  els.otpError.textContent = message;
  els.otpError.hidden = false;
}

async function requestOtp() {
  els.otpError.hidden = true;
  const value = els.phoneInput.value.trim();
  const byEmail = state.contactChannel === 'email';

  if (byEmail) {
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(value)) {
      showOtpError('Enter a valid email address.');
      return;
    }
  } else if (value.replace(/\D/g, '').length < 10) {
    showOtpError('Enter a valid mobile number.');
    return;
  }

  els.otpSend.disabled = true;
  els.otpResend.disabled = true;
  try {
    const data = await api('/api/auth/otp/request', {
      method: 'POST',
      body: JSON.stringify(byEmail ? { email: value } : { phone: value })
    });
    otpPhone = value;

    els.otpField.hidden = false;
    els.nameField.hidden = false;

    // Swap the button in place: nothing below it jumps when the code is sent.
    els.otpSend.hidden = true;
    els.otpVerify.hidden = false;
    els.otpResend.hidden = false;
    els.otpHint.hidden = false;

    if (data.devCode) {
      els.otpHint.textContent = 'No provider configured — development code: ' + data.devCode;
      els.otpInput.value = data.devCode;
    } else {
      els.otpHint.textContent = `Code sent to ${value}. It expires in 5 minutes.`;
      els.otpInput.value = '';
    }
    els.otpInput.focus();
  } catch (err) {
    showOtpError(err.message);
  } finally {
    els.otpSend.disabled = false;
    els.otpResend.disabled = false;
  }
}

els.otpSend.addEventListener('click', requestOtp);
els.otpResend.addEventListener('click', requestOtp);

els.otpVerify.addEventListener('click', async () => {
  els.otpError.hidden = true;
  const code = els.otpInput.value.replace(/\D/g, '');
  if (code.length !== 6) {
    showOtpError('Enter the 6-digit code.');
    return;
  }

  els.otpVerify.disabled = true;
  try {
    await api('/api/auth/otp/verify', {
      method: 'POST',
      body: JSON.stringify({
        ...(state.contactChannel === 'email'
          ? { email: otpPhone || els.phoneInput.value.trim() }
          : { phone: otpPhone || els.phoneInput.value.trim() }),
        code,
        name: els.nameInput.value.trim()
      })
    });
    await enterApp();
  } catch (err) {
    showOtpError(err.message);
  } finally {
    els.otpVerify.disabled = false;
  }
});

els.otpInput.addEventListener('keydown', (event) => {
  if (event.key === 'Enter') {
    event.preventDefault();
    els.otpVerify.click();
  }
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
    await api('/api/login', { method: 'POST', body });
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

  els.meName.textContent = data.user.name || data.user.username;
  els.meAvatar.textContent = String(data.user.name || data.user.username).slice(0, 1);
  els.build.textContent = data.build;
  els.meRole.textContent = data.user.role === 'admin' ? 'Admin' : 'Member';
  els.profileBtn.textContent = String(data.user.name || data.user.username).slice(0, 1);
  state.readReceipts = data.user.readReceipts !== false;
  paintReceiptsButton();
  els.adminBtn.hidden = data.user.role !== 'admin';
  applyTheme(localStorage.getItem('chat-theme') || 'dark');
  loadActivity();
  loadStatuses();
  els.notifyBtn.hidden = !('Notification' in window) || Notification.permission !== 'default';

  checkBuild(data.build);

  els.auth.hidden = true;
  els.app.hidden = false;

  renderSidebar();
  connectSocket();

  // Land on the newest chat, the way a messaging app does.
  if (state.dms.length) {
    const dm = state.dms[0];
    openRoom({ id: dm.id, kind: 'dm', name: dm.name || dm.username, otherId: dm.otherId });
  } else if (state.rooms[0]) {
    openRoom({ id: state.rooms[0].id, kind: 'room', name: state.rooms[0].name });
  }
}

async function showSmsStatus() {
  const note = $('sms-status');
  if (!note) return;
  try {
    const cfg = await api('/api/auth/config');
    const smsOff = cfg.sms === 'dev';
    const mailOff = cfg.email === 'dev';
    note.hidden = false;

    if (!smsOff && !mailOff) {
      note.textContent = `Codes go out by SMS (${cfg.sms}) and by email (${cfg.email}).`;
    } else if (!mailOff) {
      note.textContent = `Email codes work through ${cfg.email}. SMS is not configured, ` +
        'so the code appears on screen if you pick SMS.';
    } else if (!smsOff) {
      note.textContent = `SMS codes work through ${cfg.sms}. Email is not configured.`;
    } else {
      note.textContent = 'No provider is configured, so codes appear on screen. ' +
        'Add SMTP settings for email, or MSG91/Twilio for SMS.';
    }
  } catch { /* ignore */ }
}

document.addEventListener('DOMContentLoaded', () => {
  setAuthMode('login');
  showSmsStatus();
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
  else if (state.section === 'status') renderStatusPanel(body);
  else if (state.section === 'calls') renderCallsPanel(body);
  else if (state.section === 'activity') renderActivityPanel(body);
  else renderFilesPanel(body);
}

const SECTIONS = {
  chat: { title: 'Chat' },
  calls: { title: 'Calls' },
  activity: { title: 'Activity' },
  teams: { title: 'Channels' },
  status: { title: 'Status' },
  files: { title: 'Files' }
};

// WhatsApp-style member line under a channel name.
function isOnline(userId) {
  return state.online.some((p) => p.id === Number(userId));
}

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
    avatar.textContent = String(dm.name || dm.username).slice(0, 1);

    const dot = document.createElement('span');
    dot.className = 'presence-dot' + (isOnline(dm.otherId) ? ' online' : '');
    dot.title = isOnline(dm.otherId) ? 'Online' : 'Offline';
    avatar.append(dot);

    const text = document.createElement('span');
    text.className = 'room-text';

    const label = document.createElement('span');
    label.className = 'label';
    label.textContent = dm.name || dm.username;

    const sub = document.createElement('span');
    sub.className = 'room-sub';
    sub.textContent = isOnline(dm.otherId) ? 'Online' : (dm.lastMessage || 'Tap to start chatting');

    text.append(label, sub);
    li.append(avatar, text);
    li.addEventListener('click', () => openRoom({
      id: dm.id, kind: 'dm', name: dm.name || dm.username, otherId: dm.otherId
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
    openRoom({ id: dm.id, kind: 'dm', name: dm.name || dm.username, otherId: dm.otherId });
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
        id: data.room.id,
        username: data.room.username,
        name: data.room.name || data.room.username,
        otherId: data.room.otherId,
        lastMessage: null,
        otherLastRead: 0
      });
    }
    if (state.socket) state.socket.emit('dm:open');
    renderSidebar();
    openRoom({
      id: data.room.id,
      kind: 'dm',
      name: data.room.name || data.room.username,
      otherId: data.room.otherId
    });
  } catch (err) {
    alert(err.message);
  }
}

function refreshPresenceUi() {
  renderOnline();

  for (const li of document.querySelectorAll('#dm-list li[data-id]')) {
    const dm = state.dms.find((d) => d.id === Number(li.dataset.id));
    if (!dm) continue;
    const dot = li.querySelector('.presence-dot');
    if (dot) {
      const online = isOnline(dm.otherId);
      dot.classList.toggle('online', online);
      dot.title = online ? 'Online' : 'Offline';
    }
    const sub = li.querySelector('.room-sub');
    if (sub) sub.textContent = isOnline(dm.otherId) ? 'Online' : (dm.lastMessage || 'Tap to start chatting');
  }
}

function renderOnline() {
  const list = $('online-list');
  const contacts = new Set(state.dms.map((d) => Number(d.otherId)));
  // Only yourself and people you have a chat with — not every account online.
  const visible = state.online.filter((p) =>
    (state.me && p.id === state.me.id) || contacts.has(Number(p.id)));

  if (list) {
    list.innerHTML = '';
    for (const person of visible) {
      const li = document.createElement('li');
      li.style.cursor = 'default';

      const dot = document.createElement('span');
      dot.className = 'dot-online';

      const label = document.createElement('span');
      label.className = 'label';
      label.textContent = (person.name || person.username) + (state.me && person.id === state.me.id ? ' (you)' : '');

      li.append(dot, label);
      list.append(li);
    }
  }
  const count = $('online-count');
  if (count) count.textContent = `${visible.length} online`;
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
    name.textContent = '@' + (user.name || user.username) + (user.banned ? ' (suspended)' : '') +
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

      // People first: typing a name should find the person, not just old text.
      if (data.people && data.people.length) {
        const head = document.createElement('li');
        head.className = 'search-label';
        head.textContent = 'People';
        els.searchResults.append(head);

        for (const person of data.people) {
          const li = document.createElement('li');
          const dot = document.createElement('span');
          dot.className = 'presence-dot' + (isOnline(person.id) ? ' online' : '');
          const name = document.createElement('span');
          name.className = 'label';
          name.textContent = person.name;
          li.append(dot, name);
          li.addEventListener('click', () => {
            els.search.value = '';
            els.searchResults.hidden = true;
            openDmWith(person.id, person.username);
          });
          els.searchResults.append(li);
        }

        if (data.results.length) {
          const head2 = document.createElement('li');
          head2.className = 'search-label';
          head2.textContent = 'Messages';
          els.searchResults.append(head2);
        }
      }
      if (!data.results.length && !(data.people && data.people.length)) {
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
          if (dm) openRoom({ id: dm.id, kind: 'dm', name: dm.name || dm.username, otherId: dm.otherId });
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
    name.textContent = (user.name || user.username) +
      (user.role === 'admin' ? ' · admin' : '') + (user.banned ? ' · suspended' : '');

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
      name.textContent = t.display_name || t.username;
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
 * voice / video calls (WebRTC, server only relays signalling)
 * ------------------------------------------------------------------ */
const RTC_CONFIG = {
  iceServers: [{ urls: 'stun:stun.l.google.com:19302' }]
};

function currentPeerId() {
  if (!state.active || state.active.kind !== 'dm') return null;
  if (state.active.otherId) return state.active.otherId;
  const dm = state.dms.find((d) => d.id === state.active.id);
  return dm ? dm.otherId : null;
}

async function getMedia(video) {
  return navigator.mediaDevices.getUserMedia({
    audio: true,
    video: video ? { width: { ideal: 640 }, height: { ideal: 480 } } : false
  });
}

function newPeer(peerId, video) {
  const pc = new RTCPeerConnection(RTC_CONFIG);
  const call = {
    pc, peerId, video, stream: null, incoming: null,
    muted: false, camOff: !video, connected: false,
    started: false, sharing: false, cameraTrack: null
  };
  state.call = call;

  // Fires when a track is added to an open call (camera turned on, screen
  // shared). The first offer is sent by startCall, so skip that one.
  pc.onnegotiationneeded = async () => {
    if (!call.started || state.call !== call) return;
    try {
      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      state.socket.emit('call:signal', { to: peerId, type: 'offer', data: offer, renegotiate: true });
    } catch { /* ignore */ }
  };

  // Without a TURN server some networks never connect. Say so instead of
  // leaving the user staring at a black screen.
  call.watchdog = setTimeout(() => {
    if (state.call === call && !call.connected) {
      setCallStatus('Could not connect — both people should be on the same network.');
    }
  }, 15000);

  // If no media arrives, say so instead of showing a green Connected.
  call.watchdog = setTimeout(() => {
    if (state.call !== call || call.mediaLive) return;
    setCallStatus('No audio yet — this network may be blocking the call.');
  }, 15000);

  pc.onicecandidate = (event) => {
    if (event.candidate) {
      state.socket.emit('call:signal', { to: peerId, type: 'ice', data: event.candidate });
    }
  };

  pc.ontrack = (event) => {
    els.remoteVideo.srcObject = event.streams[0];
    call.connected = true;
    clearTimeout(call.watchdog);
    setCallStatus('Connected');
    updateRemoteHint();
    resumeVideos();
  };

  pc.onconnectionstatechange = () => {
    if (pc.connectionState === 'connected') {
      call.mediaLive = true;
      clearTimeout(call.watchdog);
      setCallStatus('Connected');
      return;
    }

    if (pc.connectionState === 'failed') {
      // One retry with fresh ICE before hanging up: this rescues calls where the
      // first attempt picked a path the network then dropped.
      if (!call.iceRestarted) {
        call.iceRestarted = true;
        try {
          pc.restartIce();
          setCallStatus('Retrying connection…');
          return;
        } catch { /* fall through and report the failure */ }
      }
      setCallStatus('Could not connect — network is blocking the call');
      setTimeout(() => { if (state.call === call) endCall(); }, 2000);
      return;
    }

    if (pc.connectionState === 'disconnected') setCallStatus('Reconnecting…');
  };

  return call;
}

function setCallStatus(text) {
  els.callStatus.textContent = text;
  if (text === 'Connected') {
    stopRing();
    startTimer();
  } else if (/Could not connect|No audio/.test(text)) {
    stopRing();
  }
}

/* --- ringing tone, built with WebAudio so no audio file is needed --- */
function ringBurst(ctx, kind) {
  const now = ctx.currentTime;
  const play = (freq, at, len) => {
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'sine';
    osc.frequency.value = freq;
    gain.gain.setValueAtTime(0.0001, now + at);
    gain.gain.exponentialRampToValueAtTime(0.05, now + at + 0.03);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + at + len);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start(now + at);
    osc.stop(now + at + len + 0.02);
  };
  if (kind === 'incoming') {
    play(520, 0, 0.3);
    play(660, 0.4, 0.3);
  } else {
    play(440, 0, 0.9);
  }
}

function startRing(kind) {
  stopRing();
  try {
    const ctx = new (window.AudioContext || window.webkitAudioContext)();
    ringBurst(ctx, kind);
    state.ring = {
      ctx,
      timer: setInterval(() => ringBurst(ctx, kind), kind === 'incoming' ? 1600 : 3200)
    };
  } catch { /* audio blocked until the user taps something */ }
}

function stopRing() {
  if (!state.ring) return;
  clearInterval(state.ring.timer);
  try { state.ring.ctx.close(); } catch { /* ignore */ }
  state.ring = null;
}

/* --- call duration, like a phone timer --- */
function startTimer() {
  stopTimer();
  const started = Date.now();
  if (els.callTimer) els.callTimer.textContent = '00:00';
  state.timerId = setInterval(() => {
    const secs = Math.floor((Date.now() - started) / 1000);
    const mm = String(Math.floor(secs / 60)).padStart(2, '0');
    const ss = String(secs % 60).padStart(2, '0');
    if (els.callTimer) els.callTimer.textContent = `${mm}:${ss}`;
  }, 1000);
}

function stopTimer() {
  if (state.timerId) clearInterval(state.timerId);
  state.timerId = null;
}

// Video elements are hidden until the modal opens, and a play() attempted while
// hidden is rejected. Retry once the element is actually on screen.
function resumeVideos() {
  requestAnimationFrame(() => {
    els.localVideo.play().catch(() => {});
    els.remoteVideo.play().catch(() => {});
  });
}

function showCallModal(title) {
  els.callTitle.textContent = title;
  els.callAvatar.textContent = String(title || '?').slice(0, 1).toUpperCase();
  els.callModal.hidden = false;
  els.incomingCall.hidden = true;
  updateRemoteHint();
  resumeVideos();
}

// "Camera off" placeholder over the remote video while no video is arriving.
function updateRemoteHint() {
  const stream = els.remoteVideo.srcObject;
  const hasVideo = !!(stream && stream.getVideoTracks().length);
  els.remoteHint.hidden = hasVideo;
  els.remoteHint.textContent = hasVideo ? '' : 'Camera off';
}

async function startCall(video) {
  const peerId = currentPeerId();
  if (!peerId) {
    alert('Calls work inside a direct message only.');
    return;
  }
  if (state.call) {
    alert('You are already in a call.');
    return;
  }

  try {
    const call = newPeer(peerId, video);
    call.stream = await getMedia(video);
    els.localVideo.srcObject = call.stream;
    els.localVideo.muted = true;
    els.localVideo.play().catch(() => {});

    for (const track of call.stream.getTracks()) call.pc.addTrack(track, call.stream);

    const offer = await call.pc.createOffer();
    await call.pc.setLocalDescription(offer);
    call.started = true;
    state.socket.emit('call:signal', { to: peerId, type: 'offer', data: offer });

    showCallModal((state.active && state.active.name) || (video ? 'Video call' : 'Voice call'));
    setCallStatus(video ? 'Ringing… video call' : 'Ringing… voice call');
    startRing('outgoing');
    els.callCam.classList.toggle('off', video);
    els.callCam.setAttribute('aria-label', video ? 'Turn camera off' : 'Turn camera on');
  } catch (err) {
    cleanupCall();
    alert('Could not access camera/microphone: ' + err.message);
  }
}

async function acceptCall(incoming) {
  const call = newPeer(incoming.from, incoming.video);
  call.incoming = incoming;
  try {
    call.stream = await getMedia(incoming.video);
    els.localVideo.srcObject = call.stream;
    els.localVideo.muted = true;
    for (const track of call.stream.getTracks()) {
      call.pc.addTrack(track, call.stream);
      if (track.kind === 'video') call.cameraTrack = track;
    }

    await call.pc.setRemoteDescription(new RTCSessionDescription(incoming.data));
    const answer = await call.pc.createAnswer();
    await call.pc.setLocalDescription(answer);
    call.started = true;
    state.socket.emit('call:signal', { to: incoming.from, type: 'answer', data: answer });

    for (const candidate of state.pendingIce) {
      try { await call.pc.addIceCandidate(candidate); } catch { /* ignore */ }
    }
    state.pendingIce = [];

    showCallModal(incoming.username || 'Call');
    setCallStatus('Connecting…');
    els.callCam.textContent = incoming.video ? 'Camera off' : 'Camera on';
  } catch (err) {
    state.socket.emit('call:signal', { to: incoming.from, type: 'end', data: null });
    cleanupCall();
    alert('Could not join the call: ' + err.message);
  }
}

function cleanupCall() {
  if (state.call) {
    clearTimeout(state.call.watchdog);
    if (state.call.stream) state.call.stream.getTracks().forEach((t) => t.stop());
    try { state.call.pc.close(); } catch { /* ignore */ }
  }
  state.call = null;
  state.pendingIce = [];
  els.localVideo.srcObject = null;
  els.remoteVideo.srcObject = null;
  els.callModal.hidden = true;
  if (els.incomingCall) els.incomingCall.hidden = true;
  if (els.callTimer) els.callTimer.textContent = '00:00';
  stopRing();
  stopTimer();
}

function endCall(notifyPeer = true) {
  if (state.call && notifyPeer) {
    state.socket.emit('call:signal', { to: state.call.peerId, type: 'end', data: null });
  }
  cleanupCall();
}

async function handleSignal(signal) {
  if (signal.type === 'offer') {
    // A second offer from the same person mid-call means they turned the
    // camera on or started sharing a screen: renegotiate, do not re-ring.
    if (state.call && state.call.peerId === signal.from && state.call.started) {
      try {
        await state.call.pc.setRemoteDescription(new RTCSessionDescription(signal.data));
        const answer = await state.call.pc.createAnswer();
        await state.call.pc.setLocalDescription(answer);
        state.socket.emit('call:signal', { to: signal.from, type: 'answer', data: answer });
      } catch { /* ignore */ }
      return;
    }

    if (state.call) {
      state.socket.emit('call:signal', { to: signal.from, type: 'busy', data: null });
      return;
    }
    const incoming = { from: signal.from, username: signal.username, data: signal.data, video: !!(signal.data && signal.data.sdp && signal.data.sdp.includes('m=video')) };
    showIncoming(incoming);
    return;
  }

  if (signal.type === 'answer') {
    if (!state.call) return;
    try {
      await state.call.pc.setRemoteDescription(new RTCSessionDescription(signal.data));

      // Candidates parked before the answer are the only way the two browsers
      // find each other. Without this, one side connects and the other sits on
      // "Connecting" until ICE gives up and the call drops.
      for (const candidate of state.pendingIce) {
        try { await state.call.pc.addIceCandidate(candidate); } catch { /* ignore */ }
      }
      state.pendingIce = [];
      setCallStatus('Connecting…');
    } catch { setCallStatus('Could not connect'); }
    return;
  }

  if (signal.type === 'ice') {
    if (!state.call) return;
    if (!state.call.pc.remoteDescription) {
      state.pendingIce.push(signal.data);
      return;
    }
    try { await state.call.pc.addIceCandidate(signal.data); } catch { /* ignore */ }
    return;
  }

  if (signal.type === 'busy') {
    alert('The other person is already on a call.');
    cleanupCall();
    return;
  }

  if (signal.type === 'end') {
    setCallStatus('Call ended');
    cleanupCall();
  }
}

function showIncoming(incoming) {
  state.pendingIncoming = incoming;

  els.incomingName.textContent = incoming.username || 'Someone';
  els.incomingAvatar.textContent = String(incoming.username || '?').slice(0, 1).toUpperCase();
  els.incomingKind.textContent = incoming.video ? 'Incoming video call…' : 'Incoming voice call…';
  els.incomingCall.hidden = false;
  startRing('incoming');
}

function acceptIncomingCall() {
  const incoming = state.pendingIncoming;
  els.incomingCall.hidden = true;
  stopRing();
  if (incoming) acceptCall(incoming);
}

function declineIncomingCall() {
  const incoming = state.pendingIncoming;
  els.incomingCall.hidden = true;
  stopRing();
  if (incoming && state.socket) {
    state.socket.emit('call:signal', { to: incoming.from, type: 'end', data: null });
  }
  state.pendingIncoming = null;
}

const DEFAULT_CONTROLS = `
  <button class="btn" id="call-mute">Mute</button>
  <button class="btn" id="call-cam">Camera off</button>
  <button class="btn" id="call-share">Share screen</button>
  <button class="btn danger" id="call-end">End call</button>`;
function defaultControls() { return DEFAULT_CONTROLS; }

async function toggleScreenShare() {
  const call = state.call;
  if (!call) return;

  if (call.sharing) {
    await stopScreenShare();
    return;
  }

  let display;
  try {
    display = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: false });
  } catch {
    return;   // the user cancelled the picker
  }

  const track = display.getVideoTracks()[0];
  if (!track) return;

  call.shareStream = display;
  const sender = call.pc.getSenders().find((s) => s.track && s.track.kind === 'video');

  if (sender) {
    await sender.replaceTrack(track);          // no renegotiation needed
  } else {
    call.pc.addTrack(track, display);          // triggers onnegotiationneeded
  }

  call.sharing = true;
  track.onended = () => stopScreenShare();
  if (els.callShare) els.callShare.textContent = 'Stop sharing';
  setCallStatus('Sharing your screen');
}

async function stopScreenShare() {
  const call = state.call;
  if (!call || !call.sharing) return;

  const sender = call.pc.getSenders().find((s) => s.track && s.track.kind === 'video');
  if (sender) {
    try { await sender.replaceTrack(call.cameraTrack || null); } catch { /* ignore */ }
  }
  if (call.shareStream) {
    call.shareStream.getTracks().forEach((t) => t.stop());
    call.shareStream = null;
  }
  call.sharing = false;
  if (els.callShare) els.callShare.textContent = 'Share screen';
  setCallStatus('Connected');
}

function bindControls() {
  els.callMute = $('call-mute');
  els.callCam = $('call-cam');
  els.callShare = $('call-share');
  els.callEnd = $('call-end');

  els.callShare.addEventListener('click', () => toggleScreenShare());
  els.incomingAccept.addEventListener('click', () => acceptIncomingCall());
  els.incomingDecline.addEventListener('click', () => declineIncomingCall());

  els.callEnd.addEventListener('click', () => endCall());
  els.callMute.addEventListener('click', () => {
    if (!state.call || !state.call.stream) return;
    const track = state.call.stream.getAudioTracks()[0];
    if (!track) return;
    track.enabled = !track.enabled;
    state.call.muted = !track.enabled;
    els.callMute.classList.toggle('off', !track.enabled);
    els.callMute.setAttribute('aria-label', track.enabled ? 'Mute' : 'Unmute');
  });
  els.callCam.addEventListener('click', () => {
    if (!state.call || !state.call.stream) return;
    const track = state.call.stream.getVideoTracks()[0];
    if (track) {
      track.enabled = !track.enabled;
      state.call.camOff = !track.enabled;
      els.callCam.classList.toggle('off', !track.enabled);
      els.callCam.setAttribute('aria-label', track.enabled ? 'Turn camera off' : 'Turn camera on');
      return;
    }
    // No camera in the call yet — add one.
    // Voice call: turn the camera on mid-call. Adding the track makes the
    // browser fire onnegotiationneeded, which sends a fresh offer.
    navigator.mediaDevices.getUserMedia({ video: true }).then((stream) => {
      const videoTrack = stream.getVideoTracks()[0];
      if (!state.call) return;
      state.call.stream.addTrack(videoTrack);
      state.call.cameraTrack = videoTrack;
      state.call.pc.addTrack(videoTrack, state.call.stream);
      els.localVideo.srcObject = state.call.stream;
      els.localVideo.play().catch(() => {});
      els.callCam.classList.remove('off');
      els.callCam.setAttribute('aria-label', 'Turn camera off');
      setCallStatus('Turning camera on…');
    }).catch(() => alert('Camera not available.'));
  });
}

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
    // Refresh only what presence affects. Rebuilding the whole panel here closed
    // the "new chat" picker every time anyone connected.
    refreshPresenceUi();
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
 * version handshake
 * ------------------------------------------------------------------ */
function checkBuild(serverBuild) {
  const server = String(serverBuild || '').split(' ')[0];
  if (!server || server === CLIENT_BUILD) return;

  const bar = $('stale-bar');
  if (bar) bar.hidden = false;
  console.warn(`Client ${CLIENT_BUILD} but server ${server} — reload needed`);

  // Reload once by itself; the session flag stops a loop if they ever differ
  // for a real reason.
  if (!sessionStorage.getItem('build-reload')) {
    sessionStorage.setItem('build-reload', '1');
    setTimeout(() => window.location.reload(), 600);
  }
}

/* ------------------------------------------------------------------ *
 * status updates
 * ------------------------------------------------------------------ */
async function loadStatuses() {
  try {
    const data = await api('/api/status');
    state.statusGroups = data.groups || [];
  } catch {
    state.statusGroups = [];
  }

  const fresh = state.statusGroups.filter((g) => !g.mine).length;
  if (els.badgeStatus) {
    els.badgeStatus.hidden = fresh === 0;
    els.badgeStatus.textContent = fresh > 9 ? '9+' : String(fresh);
  }
}

function renderStatusPanel(body) {
  body.append(sectionTitle('My status', {
    id: 'status-new', title: 'New status', onClick: openStatusComposer
  }));

  const mine = state.statusGroups.find((g) => g.mine);
  const mineList = document.createElement('ul');
  mineList.className = 'list cards';
  mineList.id = 'status-mine';

  const myRow = document.createElement('li');
  myRow.className = 'card-row';
  const myAvatar = document.createElement('span');
  myAvatar.className = 'status-avatar mine';
  myAvatar.textContent = mine ? String(mine.items.length) : '+';
  const myText = document.createElement('span');
  myText.className = 'card-text';
  const myName = document.createElement('strong');
  myName.textContent = 'My status';
  const mySub = document.createElement('span');
  mySub.className = 'muted';
  mySub.textContent = mine ? `${mine.items.length} update${mine.items.length > 1 ? 's' : ''} · tap to view` : 'Tap + to add one';
  myText.append(myName, mySub);
  myRow.append(myAvatar, myText);
  myRow.addEventListener('click', () => {
    if (mine) openStatusViewer(state.statusGroups.indexOf(mine), 0);
    else openStatusComposer();
  });
  mineList.append(myRow);
  body.append(mineList);

  body.append(sectionTitle('Recent updates'));

  const list = document.createElement('ul');
  list.className = 'list cards';
  list.id = 'status-list';

  const others = state.statusGroups.filter((g) => !g.mine);
  if (!others.length) list.append(emptyRow('No updates from your contacts yet.'));

  for (const group of others) {
    const li = document.createElement('li');
    li.className = 'card-row';

    const avatar = document.createElement('span');
    avatar.className = 'status-avatar fresh';
    avatar.textContent = String(group.name || '?').slice(0, 1).toUpperCase();

    const text = document.createElement('span');
    text.className = 'card-text';
    const name = document.createElement('strong');
    name.textContent = group.name;
    const sub = document.createElement('span');
    sub.className = 'muted';
    sub.textContent = `${group.items.length} update${group.items.length > 1 ? 's' : ''} · ${relativeTime(group.items[group.items.length - 1].createdAt)}`;
    text.append(name, sub);

    li.append(avatar, text);
    li.addEventListener('click', () => openStatusViewer(state.statusGroups.indexOf(group), 0));
    list.append(li);
  }

  body.append(list);
}

function openStatusViewer(groupIndex, itemIndex) {
  const group = state.statusGroups[groupIndex];
  if (!group || !group.items.length) return;

  state.statusView = { groupIndex, itemIndex };
  els.statusView.hidden = false;
  els.statusWho.textContent = group.mine ? 'My status' : group.name;
  renderStatusItem();
}

function closeStatusViewer() {
  stopStatusTimer();
  els.statusView.hidden = true;
  state.statusView = null;
}

function stopStatusTimer() {
  if (state.statusTimer) clearTimeout(state.statusTimer);
  state.statusTimer = null;
  const video = els.statusBody.querySelector('video');
  if (video) video.pause();
}

function renderStatusItem() {
  const view = state.statusView;
  if (!view) return;
  const group = state.statusGroups[view.groupIndex];
  if (!group) return closeStatusViewer();

  const item = group.items[view.itemIndex];
  if (!item) return closeStatusViewer();

  stopStatusTimer();

  els.statusBars.innerHTML = '';
  group.items.forEach((_, index) => {
    const bar = document.createElement('span');
    bar.className = 'status-bar' + (index < view.itemIndex ? ' done' : index === view.itemIndex ? ' active' : '');
    bar.append(document.createElement('i'));
    els.statusBars.append(bar);
  });

  els.statusBody.innerHTML = '';
  if (item.kind === 'text') {
    const text = document.createElement('div');
    text.className = 'status-text';
    text.textContent = item.body;
    els.statusBody.append(text);
    state.statusTimer = setTimeout(nextStatus, 5000);
  } else if (item.kind === 'image') {
    const img = document.createElement('img');
    img.src = `/api/status/${item.id}/media`;
    img.alt = 'Status photo';
    els.statusBody.append(img);
    state.statusTimer = setTimeout(nextStatus, 5000);
  } else {
    const video = document.createElement('video');
    video.src = `/api/status/${item.id}/media`;
    video.autoplay = true;
    video.playsInline = true;
    video.controls = false;
    video.addEventListener('ended', nextStatus);
    els.statusBody.append(video);
    video.play().catch(() => {});
  }

  api(`/api/status/${item.id}/view`, { method: 'POST' }).catch(() => {});

  els.statusFoot.textContent = group.mine
    ? `${item.seen || 0} seen · ${relativeTime(item.createdAt)}`
    : relativeTime(item.createdAt);
}

function nextStatus() {
  const view = state.statusView;
  if (!view) return;
  const group = state.statusGroups[view.groupIndex];
  if (!group) return closeStatusViewer();

  if (view.itemIndex + 1 < group.items.length) {
    view.itemIndex += 1;
    renderStatusItem();
    return;
  }

  // move on to the next person with updates
  const nextGroup = state.statusGroups[view.groupIndex + 1];
  if (nextGroup && nextGroup.items.length) {
    state.statusView = { groupIndex: view.groupIndex + 1, itemIndex: 0 };
    els.statusWho.textContent = nextGroup.mine ? 'My status' : nextGroup.name;
    renderStatusItem();
    return;
  }
  closeStatusViewer();
}

function prevStatus() {
  const view = state.statusView;
  if (!view) return;
  if (view.itemIndex > 0) {
    view.itemIndex -= 1;
    renderStatusItem();
    return;
  }
  if (view.groupIndex > 0) {
    const prevGroup = state.statusGroups[view.groupIndex - 1];
    state.statusView = { groupIndex: view.groupIndex - 1, itemIndex: Math.max(0, prevGroup.items.length - 1) };
    els.statusWho.textContent = prevGroup.mine ? 'My status' : prevGroup.name;
    renderStatusItem();
  }
}

/* --- composer --- */
let statusFile = null;

function openStatusComposer() {
  statusFile = null;
  els.statusText.value = '';
  els.statusFileName.textContent = '';
  els.statusCompose.hidden = false;
  els.statusText.focus();
}

async function postStatus() {
  const text = els.statusText.value.trim();
  const audience = els.statusAudience.value;

  try {
    if (statusFile) {
      const form = new FormData();
      form.append('file', statusFile);
      form.append('audience', audience);
      await api('/api/status/media', { method: 'POST', body: form });
    } else if (text) {
      await api('/api/status/text', {
        method: 'POST',
        body: JSON.stringify({ body: text, audience })
      });
    } else {
      return;
    }

    els.statusCompose.hidden = true;
    await loadStatuses();
    renderSidebar();
  } catch (err) {
    alert(err.message);
  }
}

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
$('stale-reload').addEventListener('click', () => window.location.reload());
els.themeToggle.addEventListener('click', toggleTheme);

/* --- status events --- */
$('status-close').addEventListener('click', closeStatusViewer);
$('status-next').addEventListener('click', nextStatus);
$('status-prev').addEventListener('click', prevStatus);
$('status-compose-close').addEventListener('click', () => { els.statusCompose.hidden = true; });
els.statusPick.addEventListener('click', () => els.statusFile.click());
els.statusFile.addEventListener('change', () => {
  statusFile = els.statusFile.files && els.statusFile.files[0] ? els.statusFile.files[0] : null;
  els.statusFileName.textContent = statusFile
    ? `${statusFile.name} · ${fileSize(statusFile.size)}`
    : '';
});
els.statusPost.addEventListener('click', postStatus);

document.addEventListener('keydown', (event) => {
  if (event.key !== 'Escape') return;
  if (!els.statusView.hidden) closeStatusViewer();
  if (!els.statusCompose.hidden) els.statusCompose.hidden = true;
});
els.themeMenu.addEventListener('click', toggleTheme);

/* ------------------------------------------------------------------ *
 * rail sections
 * ------------------------------------------------------------------ */
// Delegated on document: works even if the rail is re-rendered later, and does
// not depend on this line running before the buttons exist.
document.addEventListener('click', (event) => {
  const btn = event.target.closest && event.target.closest('.rail-btn[data-section]');
  if (btn) setSection(btn.dataset.section);
});

async function setSection(section) {
  state.section = section;
  document.querySelectorAll('.rail-btn[data-section]').forEach((b) => {
    b.classList.toggle('active', b.dataset.section === section);
  });

  if (section === 'calls') await loadCalls();
  if (section === 'activity') await loadActivity();
  if (section === 'files') await loadFiles();
  if (section === 'status') await loadStatuses();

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
