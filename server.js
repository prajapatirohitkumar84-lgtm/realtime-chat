'use strict';

// The SQLite driver needs Node 22+. Without this check the native module fails
// with a bare segfault, which tells you nothing.
const NODE_MAJOR = Number(process.versions.node.split('.')[0]);
if (NODE_MAJOR < 22) {
  console.error(
    `Chat needs Node.js 22 or newer, but this is Node ${process.version}.\n` +
    'Install the current LTS from https://nodejs.org and run it again.'
  );
  process.exit(1);
}

const path = require('path');
const fs = require('fs');
const http = require('http');
const crypto = require('crypto');
const express = require('express');
const bcrypt = require('bcryptjs');
const multer = require('multer');
const { Server } = require('socket.io');
const { db, UPLOAD_DIR, ADMIN_USERNAME } = require('./db');

const PORT = Number(process.env.PORT) || 3000;
const BUILD = 'v7.1 · 2026-12-04';
const SESSION_COOKIE = 'chat_sid';
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_BODY = 2000;
const MAX_UPLOAD = 10 * 1024 * 1024;

const app = express();
app.set('trust proxy', 1);
app.disable('x-powered-by');
app.use(express.json({ limit: '64kb' }));
// Never let the browser hold on to an old app.js / styles.css after a deploy.
// The build stamp comes from the API, so a cached bundle shows a new version
// number while running old code — which is exactly how a "fixed" bug appears
// unfixed. Assets are small, so no-store costs nothing here.
app.use(express.static(path.join(__dirname, 'public'), {
  etag: false,
  lastModified: false,
  setHeaders: (res) => res.setHeader('Cache-Control', 'no-store, must-revalidate')
}));

/* ------------------------------------------------------------------ *
 * prepared statements
 * ------------------------------------------------------------------ */
const q = {
  userByName: db.prepare('SELECT * FROM users WHERE username = ?'),
  userById: db.prepare('SELECT id, username, display_name, phone, role, banned, created_at FROM users WHERE id = ?'),
  allUsers: db.prepare('SELECT id, username, display_name, phone, role, banned FROM users ORDER BY username'),
  insertUser: db.prepare('INSERT INTO users (username, password_hash) VALUES (?, ?)'),
  setBanned: db.prepare('UPDATE users SET banned = ? WHERE id = ?'),
  setRole: db.prepare('UPDATE users SET role = ? WHERE id = ?'),
  countUsers: db.prepare('SELECT COUNT(*) AS n FROM users'),
  userByPhone: db.prepare('SELECT * FROM users WHERE phone = ?'),
  userByEmail: db.prepare('SELECT * FROM users WHERE email = ?'),
  insertEmailUser: db.prepare('INSERT INTO users (username, display_name, email, password_hash) VALUES (?, ?, ?, ?)'),
  insertPhoneUser: db.prepare('INSERT INTO users (username, display_name, phone, password_hash) VALUES (?, ?, ?, ?)'),
  insertOtp: db.prepare('INSERT INTO otps (target, channel, code_hash, expires_at) VALUES (?, ?, ?, ?)'),
  latestOtp: db.prepare('SELECT * FROM otps WHERE target = ? ORDER BY id DESC LIMIT 1'),
  bumpOtpAttempt: db.prepare('UPDATE otps SET attempts = attempts + 1 WHERE id = ?'),
  deleteOtp: db.prepare('DELETE FROM otps WHERE id = ?'),
  recentOtp: db.prepare("SELECT id FROM otps WHERE target = ? AND created_at > datetime('now', '-60 seconds') LIMIT 1"),
  countAdmins: db.prepare("SELECT COUNT(*) AS n FROM users WHERE role = 'admin'"),

  insertSession: db.prepare('INSERT INTO sessions (token, user_id, expires_at) VALUES (?, ?, ?)'),
  sessionUser: db.prepare(
    'SELECT u.id, u.username, u.display_name, u.role, u.banned, u.read_receipts FROM sessions s JOIN users u ON u.id = s.user_id ' +
    "WHERE s.token = ? AND s.expires_at > datetime('now')"
  ),
  deleteSession: db.prepare('DELETE FROM sessions WHERE token = ?'),
  purgeSessions: db.prepare("DELETE FROM sessions WHERE expires_at <= datetime('now')"),

  publicRooms: db.prepare("SELECT id, name FROM rooms WHERE kind = 'room' ORDER BY name"),
  ensureMember: db.prepare('INSERT OR IGNORE INTO room_members (room_id, user_id) VALUES (?, ?)'),
  roomMembers: db.prepare(
    'SELECT u.id, u.username FROM room_members rm JOIN users u ON u.id = rm.user_id ' +
    'WHERE rm.room_id = ? ORDER BY rm.joined_at, u.username'
  ),
  allRoomMembers: db.prepare(
    'SELECT rm.room_id, u.username FROM room_members rm JOIN users u ON u.id = rm.user_id ' +
    "JOIN rooms r ON r.id = rm.room_id WHERE r.kind = 'room' ORDER BY rm.joined_at, u.username"
  ),
  roomById: db.prepare('SELECT * FROM rooms WHERE id = ?'),
  roomByName: db.prepare("SELECT * FROM rooms WHERE name = ? AND kind = 'room'"),
  insertRoom: db.prepare("INSERT INTO rooms (name, kind, created_by) VALUES (?, 'room', ?)"),

  dmRooms: db.prepare(
    "SELECT * FROM rooms WHERE kind = 'dm' AND (dm_key LIKE ? OR dm_key LIKE ?) ORDER BY id DESC"
  ),
  dmByKey: db.prepare('SELECT * FROM rooms WHERE dm_key = ?'),
  insertDm: db.prepare("INSERT INTO rooms (name, kind, dm_key, created_by) VALUES (?, 'dm', ?, ?)"),

  insertMessage: db.prepare('INSERT INTO messages (room_id, user_id, body, kind, file_id) VALUES (?, ?, ?, ?, ?)'),
  messageById: db.prepare(
    'SELECT m.id, m.room_id, m.user_id, m.body, m.kind, m.file_id, m.created_at, u.username, ' +
    'f.name AS file_name, f.mime AS file_mime, f.size AS file_size ' +
    'FROM messages m JOIN users u ON u.id = m.user_id LEFT JOIN files f ON f.id = m.file_id WHERE m.id = ?'
  ),
  messagesForRoom: db.prepare(
    'SELECT m.id, m.room_id, m.user_id, m.body, m.kind, m.file_id, m.created_at, u.username, ' +
    'f.name AS file_name, f.mime AS file_mime, f.size AS file_size ' +
    'FROM messages m JOIN users u ON u.id = m.user_id LEFT JOIN files f ON f.id = m.file_id ' +
    'WHERE m.room_id = ? ORDER BY m.id DESC LIMIT 100'
  ),
  lastMessageForRoom: db.prepare(
    'SELECT body, kind, created_at, user_id FROM messages WHERE room_id = ? ORDER BY id DESC LIMIT 1'
  ),
  deleteMessage: db.prepare('DELETE FROM messages WHERE id = ?'),
  countMessages: db.prepare('SELECT COUNT(*) AS n FROM messages'),
  messagesToday: db.prepare("SELECT COUNT(*) AS n FROM messages WHERE created_at >= date('now')"),
  topUsers: db.prepare(
    'SELECT u.username, u.display_name, COUNT(*) AS messages FROM messages m JOIN users u ON u.id = m.user_id ' +
    'GROUP BY m.user_id ORDER BY messages DESC LIMIT 5'
  ),
  search: db.prepare(
    'SELECT m.id, m.room_id, m.body, m.kind, m.created_at, u.username, r.name AS room_name, r.kind AS room_kind ' +
    'FROM messages m JOIN users u ON u.id = m.user_id JOIN rooms r ON r.id = m.room_id ' +
    "WHERE m.kind = 'text' AND m.body LIKE ? ESCAPE '\\' " +
    "AND (r.kind = 'room' OR r.dm_key LIKE ? OR r.dm_key LIKE ?) " +
    'ORDER BY m.id DESC LIMIT 40'
  ),

  insertFile: db.prepare('INSERT INTO files (room_id, user_id, name, stored_name, mime, size) VALUES (?, ?, ?, ?, ?, ?)'),
  fileById: db.prepare('SELECT * FROM files WHERE id = ?'),
  countFiles: db.prepare('SELECT COUNT(*) AS n, COALESCE(SUM(size), 0) AS bytes FROM files'),

  insertCall: db.prepare('INSERT INTO calls (room_id, caller_id, callee_id, kind) VALUES (?, ?, ?, ?)'),
  ringingCall: db.prepare(
    "SELECT * FROM calls WHERE caller_id = ? AND callee_id = ? AND status = 'ringing' ORDER BY id DESC LIMIT 1"
  ),
  activeCall: db.prepare(
    "SELECT * FROM calls WHERE ((caller_id = ? AND callee_id = ?) OR (caller_id = ? AND callee_id = ?)) " +
    "AND status IN ('ringing', 'answered') ORDER BY id DESC LIMIT 1"
  ),
  answerCall: db.prepare("UPDATE calls SET status = 'answered', answered_at = datetime('now') WHERE id = ?"),
  finishCall: db.prepare(
    "UPDATE calls SET status = ?, ended_at = datetime('now'), " +
    "duration = MAX(0, CAST((julianday('now') - julianday(COALESCE(answered_at, started_at))) * 86400 AS INTEGER)) " +
    'WHERE id = ?'
  ),
  callHistory: db.prepare(
    'SELECT c.*, cu.username AS caller_name, ce.username AS callee_name FROM calls c ' +
    'JOIN users cu ON cu.id = c.caller_id JOIN users ce ON ce.id = c.callee_id ' +
    'WHERE c.caller_id = ? OR c.callee_id = ? ORDER BY c.id DESC LIMIT 50'
  ),
  missedCalls: db.prepare(
    "SELECT c.*, cu.username AS caller_name FROM calls c JOIN users cu ON cu.id = c.caller_id " +
    "WHERE c.callee_id = ? AND c.status = 'missed' ORDER BY c.id DESC LIMIT 20"
  ),
  unreadDms: db.prepare(
    'SELECT m.id, m.room_id, m.body, m.kind, m.created_at, u.username ' +
    'FROM messages m JOIN users u ON u.id = m.user_id JOIN rooms r ON r.id = m.room_id ' +
    "WHERE r.kind = 'dm' AND (r.dm_key LIKE ? OR r.dm_key LIKE ?) AND m.user_id != ? " +
    'AND m.id > COALESCE((SELECT last_read_id FROM room_reads rr WHERE rr.room_id = m.room_id AND rr.user_id = ?), 0) ' +
    'ORDER BY m.id DESC LIMIT 30'
  ),
  sharedFiles: db.prepare(
    'SELECT f.*, r.name AS room_name, r.kind AS room_kind, r.dm_key, u.username ' +
    'FROM files f JOIN rooms r ON r.id = f.room_id JOIN users u ON u.id = f.user_id ' +
    "WHERE r.kind = 'room' OR r.dm_key LIKE ? OR r.dm_key LIKE ? " +
    'ORDER BY f.id DESC LIMIT 100'
  ),

  messageInRoom: db.prepare('SELECT id FROM messages WHERE id = ? AND room_id = ?'),
  prefsById: db.prepare('SELECT read_receipts FROM users WHERE id = ?'),
  setReadReceipts: db.prepare('UPDATE users SET read_receipts = ? WHERE id = ?'),
  insertStatus: db.prepare(
    'INSERT INTO statuses (user_id, kind, body, stored_name, mime, size, audience, expires_at) ' +
    "VALUES (?, ?, ?, ?, ?, ?, ?, datetime('now', '+24 hours'))"
  ),
  statusById: db.prepare('SELECT * FROM statuses WHERE id = ?'),
  deleteStatus: db.prepare('DELETE FROM statuses WHERE id = ?'),
  liveStatuses: db.prepare(
    "SELECT st.*, u.username, u.display_name FROM statuses st JOIN users u ON u.id = st.user_id " +
    "WHERE st.expires_at > datetime('now') ORDER BY st.id ASC"
  ),
  purgeStatuses: db.prepare("DELETE FROM statuses WHERE expires_at <= datetime('now')"),
  recordStatusView: db.prepare('INSERT OR IGNORE INTO status_views (status_id, viewer_id) VALUES (?, ?)'),
  statusViewCount: db.prepare('SELECT COUNT(*) AS n FROM status_views WHERE status_id = ?'),
  statusViewers: db.prepare(
    'SELECT u.id, u.username, u.display_name, v.seen_at FROM status_views v ' +
    'JOIN users u ON u.id = v.viewer_id WHERE v.status_id = ? ORDER BY v.seen_at DESC'
  ),

  getRead: db.prepare('SELECT last_read_id FROM room_reads WHERE room_id = ? AND user_id = ?'),
  upsertRead: db.prepare(
    'INSERT INTO room_reads (room_id, user_id, last_read_id, updated_at) ' +
    "VALUES (?, ?, ?, datetime('now')) ON CONFLICT(room_id, user_id) DO UPDATE SET " +
    'last_read_id = MAX(last_read_id, excluded.last_read_id), updated_at = excluded.updated_at'
  )
};

/* ------------------------------------------------------------------ *
 * small helpers
 * ------------------------------------------------------------------ */
function parseCookies(header = '') {
  const out = {};
  for (const part of String(header).split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    const key = part.slice(0, i).trim();
    try {
      out[key] = decodeURIComponent(part.slice(i + 1).trim());
    } catch {
      out[key] = part.slice(i + 1).trim();
    }
  }
  return out;
}

function setSessionCookie(req, res, token) {
  const secure = req.secure || req.headers['x-forwarded-proto'] === 'https';
  const parts = [
    `${SESSION_COOKIE}=${token}`,
    'HttpOnly',
    'Path=/',
    'SameSite=Lax',
    `Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}`
  ];
  if (secure) parts.push('Secure');
  res.setHeader('Set-Cookie', parts.join('; '));
}

function clearSessionCookie(req, res) {
  const secure = req.secure || req.headers['x-forwarded-proto'] === 'https';
  const parts = [`${SESSION_COOKIE}=`, 'HttpOnly', 'Path=/', 'SameSite=Lax', 'Max-Age=0'];
  if (secure) parts.push('Secure');
  res.setHeader('Set-Cookie', parts.join('; '));
}

function startSession(userId) {
  const token = crypto.randomBytes(32).toString('hex');
  const expires = new Date(Date.now() + SESSION_TTL_MS).toISOString().slice(0, 19).replace('T', ' ');
  q.insertSession.run(token, userId, expires);
  return token;
}

function userFromRequest(req) {
  const token = parseCookies(req.headers.cookie)[SESSION_COOKIE];
  if (!token) return null;
  const user = q.sessionUser.get(token);
  if (!user || user.banned) return null;
  return user;
}

function requireAuth(req, res, next) {
  const user = userFromRequest(req);
  if (!user) return res.status(401).json({ error: 'Please sign in.' });
  req.user = user;
  next();
}

function requireAdmin(req, res, next) {
  requireAuth(req, res, () => {
    if (req.user.role !== 'admin') return res.status(403).json({ error: 'Admins only.' });
    next();
  });
}

function canAccessRoom(room, userId) {
  if (!room) return false;
  if (room.kind === 'room') return true;
  return String(room.dm_key || '').split(':').map(Number).includes(Number(userId));
}

// Channels carry their member names so the list can show them like a group chat.
function publicRoomsWithMembers() {
  const byRoom = new Map();
  for (const row of q.allRoomMembers.all()) {
    if (!byRoom.has(row.room_id)) byRoom.set(row.room_id, []);
    byRoom.get(row.room_id).push(row.username);
  }
  return q.publicRooms.all().map((room) => ({
    id: room.id,
    name: room.name,
    members: byRoom.get(room.id) || []
  }));
}

function cleanUsername(v) {
  return typeof v === 'string' ? v.trim() : '';
}

function cleanRoomName(v) {
  return typeof v === 'string' ? v.trim().replace(/^#/, '').toLowerCase() : '';
}

function escapeLike(value) {
  return value.replace(/[\\%_]/g, (m) => '\\' + m);
}

// Simple in-memory guard for the auth endpoints (per IP, per process).
const attempts = new Map();
function tooManyAttempts(ip) {
  const now = Date.now();
  const rec = attempts.get(ip);
  if (!rec || now > rec.resetAt) {
    attempts.set(ip, { count: 1, resetAt: now + 60_000 });
    return false;
  }
  rec.count += 1;
  return rec.count > 20;
}

/* ------------------------------------------------------------------ *
 * phone + OTP login
 * ------------------------------------------------------------------ */
function normalizePhone(value) {
  const digits = String(value || '').replace(/\D/g, '');
  if (digits.length === 10) return '+91' + digits;
  if (digits.length === 12 && digits.startsWith('91')) return '+' + digits;
  if (digits.length > 10 && digits.length <= 15) return '+' + digits;
  return null;
}

function normalizeEmail(value) {
  const email = String(value || '').trim().toLowerCase();
  if (email.length < 5 || email.length > 120) return null;
  return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email) ? email : null;
}

async function sendOtpEmail(to, code) {
  if (!process.env.SMTP_HOST || !process.env.SMTP_USER || !process.env.SMTP_PASS) return 'dev';

  const nodemailer = require('nodemailer');
  const transport = nodemailer.createTransport({
    host: process.env.SMTP_HOST,
    port: Number(process.env.SMTP_PORT || 587),
    secure: process.env.SMTP_SECURE === '1',
    auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS }
  });

  await transport.sendMail({
    from: process.env.MAIL_FROM || process.env.SMTP_USER,
    to,
    subject: `Your Chat code: ${code}`,
    text: `Your Chat verification code is ${code}. It expires in 5 minutes.`,
    html: `<p>Your Chat verification code is <strong style="font-size:20px">${code}</strong></p>` +
      '<p>It expires in 5 minutes. If you did not ask for this, ignore this mail.</p>'
  });

  return 'smtp';
}

async function sendOtpSms(phone, code) {
  const text = `Your Chat verification code is ${code}. It expires in 5 minutes.`;

  if (process.env.MSG91_AUTH_KEY && process.env.MSG91_TEMPLATE_ID) {
    const res = await fetch('https://control.msg91.com/api/v5/flow/', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', authkey: process.env.MSG91_AUTH_KEY },
      body: JSON.stringify({
        template_id: process.env.MSG91_TEMPLATE_ID,
        recipients: [{ mobiles: phone.replace('+', ''), OTP: code }]
      })
    });
    if (!res.ok) throw new Error(`MSG91 ${res.status}: ${(await res.text()).slice(0, 200)}`);
    return 'msg91';
  }

  if (process.env.TWILIO_ACCOUNT_SID && process.env.TWILIO_AUTH_TOKEN && process.env.TWILIO_FROM) {
    const sid = process.env.TWILIO_ACCOUNT_SID;
    const body = new URLSearchParams({ To: phone, From: process.env.TWILIO_FROM, Body: text });
    const res = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${sid}/Messages.json`, {
      method: 'POST',
      headers: {
        Authorization: 'Basic ' + Buffer.from(`${sid}:${process.env.TWILIO_AUTH_TOKEN}`).toString('base64'),
        'Content-Type': 'application/x-www-form-urlencoded'
      },
      body
    });
    if (!res.ok) throw new Error(`Twilio ${res.status}: ${(await res.text()).slice(0, 200)}`);
    return 'twilio';
  }

  // No provider configured: the code is returned to the page so the app can be
  // used and tested. Set a provider before going live.
  return 'dev';
}

// Tells the login screen whether a real SMS provider is configured, without
// leaking any key.
app.get('/api/auth/config', (req, res) => {
  const msg91 = !!(process.env.MSG91_AUTH_KEY && process.env.MSG91_TEMPLATE_ID);
  const twilio = !!(process.env.TWILIO_ACCOUNT_SID && process.env.TWILIO_AUTH_TOKEN && process.env.TWILIO_FROM);
  const smtp = !!(process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASS);
  res.json({
    sms: msg91 ? 'msg91' : twilio ? 'twilio' : 'dev',
    email: smtp ? 'smtp' : 'dev',
    otpTtlSeconds: 300
  });
});

app.post('/api/auth/otp/request', async (req, res) => {
  if (tooManyAttempts(req.ip)) return res.status(429).json({ error: 'Too many attempts. Wait a minute.' });

  // Either a mobile number or an email address; whichever arrives decides the channel.
  const email = normalizeEmail(req.body?.email);
  const phone = email ? null : normalizePhone(req.body?.phone);
  const target = email || phone;
  if (!target) {
    return res.status(400).json({ error: 'Enter a valid mobile number or email address.' });
  }
  if (q.recentOtp.get(target)) {
    return res.status(429).json({ error: 'A code was just sent. Wait a minute before asking again.' });
  }

  const code = String(Math.floor(100000 + Math.random() * 900000));
  const expires = new Date(Date.now() + 5 * 60 * 1000).toISOString().slice(0, 19).replace('T', ' ');
  const kind = email ? 'email' : 'sms';
  q.insertOtp.run(target, kind, bcrypt.hashSync(code, 8), expires);

  let channel = 'dev';
  try {
    channel = email ? await sendOtpEmail(email, code) : await sendOtpSms(phone, code);
  } catch (err) {
    console.error('OTP send failed:', err.message);
    return res.status(502).json({ error: `Could not send the ${kind === 'email' ? 'email' : 'SMS'}: ${err.message}` });
  }

  console.log(`OTP for ${target} sent via ${channel}`);
  res.json({
    ok: true,
    channel,
    target: kind,
    expiresInSeconds: 300,
    ...(channel === 'dev' ? { devCode: code } : {})
  });
});

app.post('/api/auth/otp/verify', (req, res) => {
  if (tooManyAttempts(req.ip)) return res.status(429).json({ error: 'Too many attempts. Wait a minute.' });

  const email = normalizeEmail(req.body?.email);
  const phone = email ? null : normalizePhone(req.body?.phone);
  const target = email || phone;
  const code = String(req.body?.code || '').replace(/\D/g, '');
  if (!target) return res.status(400).json({ error: 'Enter a valid mobile number or email address.' });
  if (code.length !== 6) return res.status(400).json({ error: 'Enter the 6-digit code.' });

  const row = q.latestOtp.get(target);
  if (!row) return res.status(400).json({ error: 'Request a code first.' });
  if (row.attempts >= 5) return res.status(429).json({ error: 'Too many wrong codes. Request a new one.' });
  if (new Date(row.expires_at.replace(' ', 'T') + 'Z') < new Date()) {
    return res.status(400).json({ error: 'That code has expired. Request a new one.' });
  }
  if (!bcrypt.compareSync(code, row.code_hash)) {
    q.bumpOtpAttempt.run(row.id);
    return res.status(401).json({ error: 'Wrong code.' });
  }
  q.deleteOtp.run(row.id);

  let user = email ? q.userByEmail.get(email) : q.userByPhone.get(phone);
  if (!user) {
    const fallback = email ? email.split('@')[0].slice(0, 24) : 'User ' + phone.slice(-4);
    const name = (typeof req.body?.name === 'string' ? req.body.name.trim().slice(0, 40) : '') || fallback;
    const info = email
      ? q.insertEmailUser.run(email, name, email, 'otp-only')
      : q.insertPhoneUser.run(phone, name, phone, 'otp-only');
    const userId = Number(info.lastInsertRowid);
    if (q.countUsers.get().n === 1) q.setRole.run('admin', userId);
    user = q.userById.get(userId);
  }

  const token = startSession(user.id);
  setSessionCookie(req, res, token);
  res.json({
    user: {
      id: user.id,
      username: user.username,
      name: user.display_name || user.username,
      role: user.role
    }
  });
});

/* ------------------------------------------------------------------ *
 * auth routes
 * ------------------------------------------------------------------ */
app.post('/api/register', (req, res) => {
  // Accounts are created with a mobile number and an OTP. This older endpoint
  // stays only for local testing, behind an explicit flag.
  if (process.env.ALLOW_PASSWORD_SIGNUP !== '1') {
    return res.status(403).json({ error: 'Accounts are created with a mobile number. Use the Mobile tab.' });
  }
  if (tooManyAttempts(req.ip)) return res.status(429).json({ error: 'Too many attempts. Wait a minute.' });

  const username = cleanUsername(req.body?.username);
  const password = typeof req.body?.password === 'string' ? req.body.password : '';

  if (!/^[a-zA-Z0-9_]{3,20}$/.test(username)) {
    return res.status(400).json({ error: 'Username must be 3-20 characters: letters, numbers or underscore.' });
  }
  if (password.length < 8 || password.length > 200) {
    return res.status(400).json({ error: 'Password must be at least 8 characters.' });
  }
  if (q.userByName.get(username)) {
    return res.status(409).json({ error: 'That username is taken.' });
  }

  const hash = bcrypt.hashSync(password, 10);
  const info = q.insertUser.run(username, hash);
  const userId = Number(info.lastInsertRowid);

  // Admin is the ADMIN_USERNAME account when that is configured, otherwise the
  // first account to register.
  const isConfiguredAdmin = ADMIN_USERNAME
    ? username.toLowerCase() === ADMIN_USERNAME.toLowerCase()
    : q.countUsers.get().n === 1;
  if (isConfiguredAdmin) q.setRole.run('admin', userId);

  const token = startSession(userId);
  setSessionCookie(req, res, token);
  const user = q.userById.get(userId);
  res.status(201).json({ user: { id: user.id, username: user.username, role: user.role } });
});

app.post('/api/login', (req, res) => {
  if (tooManyAttempts(req.ip)) return res.status(429).json({ error: 'Too many attempts. Wait a minute.' });

  const username = cleanUsername(req.body?.username);
  const password = typeof req.body?.password === 'string' ? req.body.password : '';
  const row = q.userByName.get(username);

  // Compare even when the user is missing, so timing does not reveal valid names.
  const ok = bcrypt.compareSync(password, row ? row.password_hash : '$2a$10$invalidinvalidinvalidinvalidinvalidinvalidinvalidinvalidin');
  if (!row || !ok) return res.status(401).json({ error: 'Wrong username or password.' });
  if (row.banned) return res.status(403).json({ error: 'This account has been suspended by an admin.' });

  const token = startSession(row.id);
  setSessionCookie(req, res, token);
  res.json({ user: { id: row.id, username: row.username, role: row.role } });
});

app.post('/api/logout', (req, res) => {
  const token = parseCookies(req.headers.cookie)[SESSION_COOKIE];
  if (token) q.deleteSession.run(token);
  clearSessionCookie(req, res);
  res.json({ ok: true });
});

app.get('/api/me', (req, res) => {
  const user = userFromRequest(req);
  if (!user) return res.status(401).json({ error: 'Not signed in.' });
  res.json({ user });
});

/* ------------------------------------------------------------------ *
 * app data
 * ------------------------------------------------------------------ */
// Answers 200 with `user: null` for a signed-out visitor, so the first page
// load does not log a failed request in the browser console.
app.get('/api/bootstrap', (req, res) => {
  const user = userFromRequest(req);
  if (!user) return res.json({ user: null, build: BUILD, rtc: { iceServers: iceServers() } });
  req.user = user;
  res.json({
    user: {
      id: user.id,
      username: user.username,
      name: user.display_name || user.username,
      role: user.role,
      readReceipts: !!user.read_receipts
    },
    build: BUILD,
    rtc: { iceServers: iceServers() },
    rooms: publicRoomsWithMembers(),
    dms: dmListFor(user.id),
    users: q.allUsers.all()
      .filter((u) => u.id !== user.id)
      .map((u) => ({
        id: u.id,
        username: u.username,
        name: u.display_name || u.username,
        role: u.role,
        banned: !!u.banned
      }))
  });
});

function dmListFor(userId) {
  const rows = q.dmRooms.all(`${userId}:%`, `%:${userId}`);
  return rows.map((room) => {
    const otherId = String(room.dm_key).split(':').map(Number).find((id) => id !== Number(userId));
    const other = q.userById.get(otherId);
    const last = q.lastMessageForRoom.get(room.id);
    const theirRead = q.getRead.get(room.id, otherId);
    return {
      id: room.id,
      username: other ? other.username : 'deleted user',
      name: other ? (other.display_name || other.username) : 'deleted user',
      otherId: other ? other.id : null,
      lastMessage: last ? (last.kind === 'text' ? last.body : last.kind === 'image' ? '📷 Photo' : '📎 File') : null,
      lastAt: last ? last.created_at : null,
      otherLastRead: theirRead ? theirRead.last_read_id : 0
    };
  });
}

app.get('/api/rooms/:id/messages', requireAuth, (req, res) => {
  const room = q.roomById.get(Number(req.params.id));
  if (!canAccessRoom(room, req.user.id)) return res.status(404).json({ error: 'Conversation not found.' });
  if (room.kind === 'room') {
    const join = q.ensureMember.run(room.id, req.user.id);
    // A new member changes the member line everyone sees, so push the update.
    if (join.changes) io.emit('rooms:changed', publicRoomsWithMembers());
  }
  const rows = q.messagesForRoom.all(room.id).reverse();

  const reads = [];
  if (room.kind === 'dm') {
    const otherId = String(room.dm_key).split(':').map(Number).find((id) => id !== Number(req.user.id));
    const theirRead = q.getRead.get(room.id, otherId);
    reads.push({ userId: otherId, lastReadId: theirRead ? theirRead.last_read_id : 0 });
  }

  const members = room.kind === 'room'
    ? q.roomMembers.all(room.id).map((m) => m.username)
    : [];
  res.json({
    room: { id: room.id, name: room.name, kind: room.kind, members },
    messages: rows,
    reads
  });
});

app.post('/api/rooms', requireAuth, (req, res) => {
  const name = cleanRoomName(req.body?.name);
  if (!/^[a-z0-9][a-z0-9-]{1,23}$/.test(name)) {
    return res.status(400).json({ error: 'Channel name: 2-24 characters, lowercase letters, numbers or dashes.' });
  }
  if (q.roomByName.get(name)) return res.status(409).json({ error: 'That channel already exists.' });

  const info = q.insertRoom.run(name, req.user.id);
  const roomId = Number(info.lastInsertRowid);
  q.ensureMember.run(roomId, req.user.id);
  const room = { id: roomId, name, members: [req.user.username] };
  io.emit('rooms:changed', publicRoomsWithMembers());
  res.status(201).json({ room });
});

// Everyone else on the server, for the "new direct message" picker.
app.get('/api/users', requireAuth, (req, res) => {
  res.json({
    users: q.allUsers.all()
      .filter((u) => u.id !== req.user.id)
      .map((u) => ({
        id: u.id,
        username: u.username,
        name: u.display_name || u.username,
        role: u.role,
        banned: !!u.banned
      }))
  });
});

app.post('/api/dm', requireAuth, (req, res) => {
  const username = cleanUsername(req.body?.username);
  const phone = normalizePhone(req.body?.phone);
  const other = phone ? q.userByPhone.get(phone) : q.userByName.get(username);
  if (!other) return res.status(404).json({ error: 'No such user.' });
  if (other.id === req.user.id) return res.status(400).json({ error: 'You cannot DM yourself.' });

  const key = [req.user.id, other.id].sort((a, b) => a - b).join(':');
  let room = q.dmByKey.get(key);
  if (!room) {
    const info = q.insertDm.run(`dm:${key}`, key, req.user.id);
    room = q.roomById.get(Number(info.lastInsertRowid));
  }

  // Put both people's open sockets in the conversation, and tell the other
  // person it exists so it appears in their sidebar without a reload.
  for (const uid of [req.user.id, other.id]) {
    io.in(`user:${uid}`).socketsJoin(`room:${room.id}`);
  }
  io.to(`user:${other.id}`).emit('dm:new', {
    id: room.id,
    username: req.user.username,
    otherId: req.user.id,
    lastMessage: null,
    lastAt: null,
    otherLastRead: 0
  });

  res.json({
    room: {
      id: room.id,
      username: other.username,
      name: other.display_name || other.username,
      otherId: other.id
    }
  });
});

/* ------------------------------------------------------------------ *
 * uploads: images, files
 * ------------------------------------------------------------------ */
const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, UPLOAD_DIR),
  filename: (req, file, cb) => cb(null, crypto.randomBytes(16).toString('hex'))
});
const upload = multer({
  storage,
  limits: { fileSize: MAX_UPLOAD, files: 1 },
  fileFilter: (req, file, cb) => {
    // Anything executable is refused; images, pdfs, docs, zips, text are fine.
    const blocked = /\.(exe|msi|bat|cmd|com|scr|ps1|sh|jar|apk|dll|vbs|js)$/i;
    if (blocked.test(file.originalname || '')) return cb(new Error('That file type is not allowed.'));
    cb(null, true);
  }
});

app.post('/api/rooms/:id/upload', requireAuth, (req, res) => {
  const room = q.roomById.get(Number(req.params.id));
  if (!canAccessRoom(room, req.user.id)) return res.status(404).json({ error: 'Conversation not found.' });

  upload.single('file')(req, res, (err) => {
    if (err) return res.status(400).json({ error: err.message || 'Upload failed.' });
    if (!req.file) return res.status(400).json({ error: 'No file received.' });

    const name = path.basename(req.file.originalname || 'file').slice(0, 120);
    const mime = req.file.mimetype || 'application/octet-stream';
    const isImage = /^image\/(png|jpe?g|gif|webp)$/i.test(mime);

    const fileRow = q.insertFile.run(room.id, req.user.id, name, req.file.filename, mime, req.file.size);
    const fileId = Number(fileRow.lastInsertRowid);
    const msgRow = q.insertMessage.run(
      room.id, req.user.id, isImage ? 'Photo' : name, isImage ? 'image' : 'file', fileId
    );
    const message = q.messageById.get(Number(msgRow.lastInsertRowid));
    io.to(`room:${room.id}`).emit('message:new', message);
    res.status(201).json({ message });
  });
});

app.get('/api/files/:id', requireAuth, (req, res) => {
  const file = q.fileById.get(Number(req.params.id));
  if (!file) return res.status(404).json({ error: 'File not found.' });
  const room = q.roomById.get(file.room_id);
  if (!canAccessRoom(room, req.user.id)) return res.status(404).json({ error: 'File not found.' });

  const stored = file.stored_name ? path.join(UPLOAD_DIR, file.stored_name) : '';
  if (!stored || !fs.existsSync(stored)) {
    return res.status(410).json({ error: 'File is no longer on disk.' });
  }

  const safeName = encodeURIComponent(file.name);
  res.setHeader('Content-Type', file.mime);
  res.setHeader('Content-Disposition', `inline; filename*=UTF-8''${safeName}`);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  fs.createReadStream(stored).pipe(res);
});

/* ------------------------------------------------------------------ *
 * read receipts
 * ------------------------------------------------------------------ */
app.patch('/api/read', requireAuth, (req, res) => {
  const roomId = Number(req.body?.roomId);
  const messageId = Number(req.body?.messageId);
  const room = q.roomById.get(roomId);
  if (!canAccessRoom(room, req.user.id)) return res.status(404).json({ error: 'Conversation not found.' });
  if (!Number.isInteger(messageId) || messageId <= 0) return res.status(400).json({ error: 'Bad message id.' });
  if (!q.messageInRoom.get(messageId, roomId)) {
    return res.status(400).json({ error: 'That message is not in this conversation.' });
  }
  if (!req.user.read_receipts) return res.json({ ok: true, stored: false });

  q.upsertRead.run(roomId, req.user.id, messageId);
  io.to(`room:${roomId}`).emit('read:update', { roomId, userId: req.user.id, lastReadId: messageId });
  res.json({ ok: true });
});

app.post('/api/settings/read-receipts', requireAuth, (req, res) => {
  const enabled = req.body?.enabled ? 1 : 0;
  q.setReadReceipts.run(enabled, req.user.id);
  req.user.read_receipts = enabled;
  res.json({ ok: true, readReceipts: !!enabled });
});

/* ------------------------------------------------------------------ *
 * search
 * ------------------------------------------------------------------ */
app.get('/api/search', requireAuth, (req, res) => {
  const term = String(req.query.q || '').trim();
  if (term.length < 2) return res.json({ results: [] });

  const rows = q.search.all(
    `%${escapeLike(term)}%`,
    `${req.user.id}:%`,
    `%:${req.user.id}`
  );
  const like = `%${escapeLike(term)}%`;
  const people = db.prepare(
    "SELECT id, username, display_name, phone FROM users WHERE id != ? AND (" +
    "username LIKE ? ESCAPE '\\' OR display_name LIKE ? ESCAPE '\\' OR phone LIKE ? ESCAPE '\\') " +
    'ORDER BY display_name, username LIMIT 10'
  ).all(req.user.id, like, like, like);

  res.json({
    people: people.map((p) => ({
      id: p.id,
      name: p.display_name || p.username,
      username: p.username
    })),
    results: rows.map((r) => ({
      id: r.id,
      roomId: r.room_id,
      roomName: r.room_kind === 'dm' ? 'Direct message' : '#' + r.room_name,
      username: r.username,
      body: r.body.length > 140 ? r.body.slice(0, 140) + '…' : r.body,
      createdAt: r.created_at
    }))
  });
});

/* ------------------------------------------------------------------ *
 * smart replies
 * ------------------------------------------------------------------ */
// Optional TURN relay. Without it, two networks that block direct peer traffic
// (mobile data, office firewalls) cannot carry call audio.
const TURN_URL = (process.env.TURN_URL || '').trim();
const TURN_USERNAME = (process.env.TURN_USERNAME || '').trim();
const TURN_CREDENTIAL = (process.env.TURN_CREDENTIAL || '').trim();

// Public test relay from Metered's Open Relay Project. It is what makes calls
// work between two different networks (laptop on WiFi, phone on mobile data)
// out of the box. Media stays DTLS-encrypted between the two browsers; the relay
// only forwards packets it cannot read. Set TURN_URL for your own relay, or
// DISABLE_PUBLIC_TURN=1 to switch it off.
const PUBLIC_TURN = {
  urls: [
    // UDP first, then TCP/TLS on 443 for networks that block UDP entirely.
    'turn:openrelay.metered.ca:80',
    'turn:openrelay.metered.ca:3478',
    'turn:openrelay.metered.ca:443',
    'turn:openrelay.metered.ca:443?transport=tcp',
    'turns:openrelay.metered.ca:443',
    'turns:openrelay.metered.ca:443?transport=tcp'
  ],
  username: 'openrelayproject',
  credential: 'openrelayproject'
};

function iceServers() {
  const servers = [{ urls: 'stun:stun.l.google.com:19302' }];

  if (TURN_URL) {
    const entry = { urls: TURN_URL.split(',').map((u) => u.trim()).filter(Boolean) };
    if (TURN_USERNAME) entry.username = TURN_USERNAME;
    if (TURN_CREDENTIAL) entry.credential = TURN_CREDENTIAL;
    servers.push(entry);
  } else if (process.env.DISABLE_PUBLIC_TURN !== '1') {
    servers.push(PUBLIC_TURN);
  }

  return servers;
}

const AI_URL = process.env.AI_API_URL || 'https://api.openai.com/v1/chat/completions';
const AI_KEY = process.env.AI_API_KEY || '';
const AI_MODEL = process.env.AI_MODEL || 'gpt-4o-mini';

function offlineSuggestions(lastText) {
  const t = (lastText || '').toLowerCase();
  if (t.includes('?') || /^(kya|kaise|kab|where|when|how|why|can you|could you)/.test(t)) {
    return ['Haan, bilkul.', 'Ek minute, dekhta hoon.', 'Thoda detail me batao.'];
  }
  if (/thanks|thank you|shukriya/.test(t)) return ['Koi baat nahi 🙂', 'Anytime!', 'Bilkul, khushi hui.'];
  if (/sorry|maaf/.test(t)) return ['Koi problem nahi.', 'Chalta hai, no worries.'];
  if (/hello|hi |hey|namaste/.test(t)) return ['Hi! Kaise ho?', 'Hello 👋', 'Namaste!'];
  if (/meeting|call|zoom|meet/.test(t)) return ['Theek hai, kab?', 'Main available hoon.', 'Link bhej do.'];
  return ['Theek hai 👍', 'Samajh gaya.', 'Aage batao.'];
}

app.post('/api/ai/suggest', requireAuth, async (req, res) => {
  const roomId = Number(req.body?.roomId);
  const room = q.roomById.get(roomId);
  if (!canAccessRoom(room, req.user.id)) return res.status(404).json({ error: 'Conversation not found.' });

  const last = q.lastMessageForRoom.get(roomId);
  const lastText = last && last.kind === 'text' ? last.body : '';

  if (!AI_KEY) {
    return res.json({ suggestions: offlineSuggestions(lastText), source: 'offline' });
  }

  try {
    const recent = q.messagesForRoom.all(roomId).reverse().slice(-8);
    const transcript = recent
      .map((m) => `${m.username}: ${m.kind === 'text' ? m.body : '[shared an attachment]'}`)
      .join('\n');

    const reply = await fetch(AI_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${AI_KEY}` },
      body: JSON.stringify({
        model: AI_MODEL,
        messages: [
          {
            role: 'system',
            content: 'Suggest three short chat replies (max 8 words each) for the last message. ' +
              'Reply with JSON only: {"suggestions":["...","...","..."]}'
          },
          { role: 'user', content: transcript || '(empty conversation)' }
        ],
        temperature: 0.6
      })
    });

    if (!reply.ok) {
      const detail = await reply.text();
      console.error('AI provider error', reply.status, detail.slice(0, 300));
      return res.json({ suggestions: offlineSuggestions(lastText), source: 'offline' });
    }
    const data = await reply.json();
    const raw = data?.choices?.[0]?.message?.content || '';
    const parsed = JSON.parse(raw.replace(/```json|```/g, '').trim());
    const suggestions = (parsed.suggestions || []).filter((s) => typeof s === 'string').slice(0, 3);
    if (!suggestions.length) throw new Error('empty suggestions');
    res.json({ suggestions, source: 'ai' });
  } catch (err) {
    console.error('AI suggestion failed:', err.message);
    res.json({ suggestions: offlineSuggestions(lastText), source: 'offline' });
  }
});

/* ------------------------------------------------------------------ *
 * status updates (text, photo, video, 24 hours)
 * ------------------------------------------------------------------ */
function contactsOf(userId) {
  const rows = q.dmRooms.all(`${userId}:%`, `%:${userId}`);
  const ids = new Set();
  for (const room of rows) {
    for (const id of String(room.dm_key).split(':').map(Number)) {
      if (id !== Number(userId)) ids.add(id);
    }
  }
  return ids;
}

function canSeeStatus(status, viewerId) {
  if (!status) return false;
  if (status.user_id === Number(viewerId)) return true;
  if (status.audience === 'all') return true;
  return contactsOf(status.user_id).has(Number(viewerId));
}

app.get('/api/status', requireAuth, (req, res) => {
  q.purgeStatuses.run();

  const mine = contactsOf(req.user.id);
  const groups = new Map();

  for (const st of q.liveStatuses.all()) {
    const isMine = st.user_id === req.user.id;
    if (!isMine) {
      const visible = st.audience === 'all' || mine.has(Number(st.user_id));
      if (!visible) continue;
    }

    if (!groups.has(st.user_id)) {
      groups.set(st.user_id, {
        userId: st.user_id,
        name: st.display_name || st.username,
        mine: isMine,
        items: []
      });
    }

    groups.get(st.user_id).items.push({
      id: st.id,
      kind: st.kind,
      body: st.body,
      mime: st.mime,
      createdAt: st.created_at,
      expiresAt: st.expires_at,
      seen: isMine ? q.statusViewCount.get(st.id).n : null,
      viewers: isMine ? q.statusViewers.all(st.id).map((v) => ({
        id: v.id,
        name: v.display_name || v.username,
        seenAt: v.seen_at
      })) : null
    });
  }

  res.json({ groups: [...groups.values()] });
});

app.post('/api/status/text', requireAuth, (req, res) => {
  const body = typeof req.body?.body === 'string' ? req.body.body.trim().slice(0, 700) : '';
  if (!body) return res.status(400).json({ error: 'Write something first.' });

  const audience = req.body?.audience === 'all' ? 'all' : 'contacts';
  const info = q.insertStatus.run(req.user.id, 'text', body, '', '', 0, audience);
  res.status(201).json({ id: Number(info.lastInsertRowid) });
});

app.post('/api/status/media', requireAuth, (req, res) => {
  upload.single('file')(req, res, (err) => {
    if (err) return res.status(400).json({ error: err.message || 'Upload failed.' });
    if (!req.file) return res.status(400).json({ error: 'No file received.' });

    const mime = req.file.mimetype || '';
    const kind = /^image\//.test(mime) ? 'image' : /^video\//.test(mime) ? 'video' : null;
    if (!kind) return res.status(400).json({ error: 'Send a photo or a video.' });

    const audience = req.body?.audience === 'all' ? 'all' : 'contacts';
    const info = q.insertStatus.run(
      req.user.id, kind, '', req.file.filename, mime, req.file.size, audience
    );
    res.status(201).json({ id: Number(info.lastInsertRowid) });
  });
});

app.get('/api/status/:id/media', requireAuth, (req, res) => {
  const status = q.statusById.get(Number(req.params.id));
  if (!status || !status.stored_name || !canSeeStatus(status, req.user.id)) {
    return res.status(404).json({ error: 'Not found.' });
  }

  const filePath = path.join(UPLOAD_DIR, status.stored_name);
  if (!fs.existsSync(filePath)) return res.status(410).json({ error: 'File is gone.' });

  res.setHeader('Content-Type', status.mime || 'application/octet-stream');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  fs.createReadStream(filePath).pipe(res);
});

app.post('/api/status/:id/view', requireAuth, (req, res) => {
  const status = q.statusById.get(Number(req.params.id));
  if (!canSeeStatus(status, req.user.id)) return res.status(404).json({ error: 'Not found.' });
  if (status.user_id !== req.user.id) q.recordStatusView.run(status.id, req.user.id);
  res.json({ ok: true });
});

app.delete('/api/status/:id', requireAuth, (req, res) => {
  const status = q.statusById.get(Number(req.params.id));
  if (!status) return res.status(404).json({ error: 'Not found.' });
  if (status.user_id !== req.user.id && req.user.role !== 'admin') {
    return res.status(403).json({ error: 'That is not your status.' });
  }
  q.deleteStatus.run(status.id);
  res.json({ ok: true });
});

/* ------------------------------------------------------------------ *
 * admin
 * ------------------------------------------------------------------ */
app.get('/api/admin/overview', requireAdmin, (req, res) => {
  const files = q.countFiles.get();
  res.json({
    users: q.countUsers.get().n,
    messages: q.countMessages.get().n,
    messagesToday: q.messagesToday.get().n,
    rooms: q.publicRooms.all().length,
    files: files.n,
    fileBytes: files.bytes,
    topUsers: q.topUsers.all(),
    usersList: q.allUsers.all().map((u) => ({
      ...u,
      name: u.display_name || u.username,
      banned: !!u.banned
    }))
  });
});

app.post('/api/admin/users/:id/ban', requireAdmin, (req, res) => {
  const target = q.userById.get(Number(req.params.id));
  if (!target) return res.status(404).json({ error: 'No such user.' });
  if (target.role === 'admin') return res.status(400).json({ error: 'Admins cannot be suspended.' });

  const banned = req.body?.banned ? 1 : 0;
  q.setBanned.run(banned, target.id);
  if (banned) db.prepare('DELETE FROM sessions WHERE user_id = ?').run(target.id);
  io.to(`user:${target.id}`).emit('account:banned', { banned: !!banned });
  res.json({ ok: true, banned: !!banned });
});

app.post('/api/admin/users/:id/role', requireAdmin, (req, res) => {
  const target = q.userById.get(Number(req.params.id));
  if (!target) return res.status(404).json({ error: 'No such user.' });
  const role = req.body?.role === 'admin' ? 'admin' : 'user';
  if (role === 'user' && target.role === 'admin' && q.countAdmins.get().n <= 1) {
    return res.status(400).json({ error: 'This is the only admin. Promote someone else first.' });
  }
  q.setRole.run(role, target.id);
  res.json({ ok: true, role });
});

app.delete('/api/admin/messages/:id', requireAdmin, (req, res) => {
  const msg = q.messageById.get(Number(req.params.id));
  if (!msg) return res.status(404).json({ error: 'Message not found.' });
  q.deleteMessage.run(msg.id);
  io.to(`room:${msg.room_id}`).emit('message:delete', { id: msg.id, roomId: msg.room_id });
  res.json({ ok: true });
});

// A signed-in user can delete their own message.
app.delete('/api/messages/:id', requireAuth, (req, res) => {
  const msg = q.messageById.get(Number(req.params.id));
  if (!msg) return res.status(404).json({ error: 'Message not found.' });
  if (msg.user_id !== req.user.id && req.user.role !== 'admin') {
    return res.status(403).json({ error: 'You can only delete your own messages.' });
  }
  q.deleteMessage.run(msg.id);
  io.to(`room:${msg.room_id}`).emit('message:delete', { id: msg.id, roomId: msg.room_id });
  res.json({ ok: true });
});

/* ------------------------------------------------------------------ *
 * call history, activity, files
 * ------------------------------------------------------------------ */
app.get('/api/calls', requireAuth, (req, res) => {
  const rows = q.callHistory.all(req.user.id, req.user.id);
  res.json({
    calls: rows.map((c) => {
      const outgoing = c.caller_id === req.user.id;
      return {
        id: c.id,
        kind: c.kind,
        status: c.status,
        direction: outgoing ? 'outgoing' : 'incoming',
        peerId: outgoing ? c.callee_id : c.caller_id,
        peerName: outgoing ? c.callee_name : c.caller_name,
        startedAt: c.started_at,
        duration: c.duration
      };
    })
  });
});

app.get('/api/activity', requireAuth, (req, res) => {
  const id = req.user.id;
  const items = [];

  for (const m of q.unreadDms.all(`${id}:%`, `%:${id}`, id, id)) {
    items.push({
      type: 'message',
      id: m.id,
      roomId: m.room_id,
      title: m.username,
      body: m.kind === 'text' ? m.body : m.kind === 'image' ? 'Sent a photo' : 'Sent a file',
      at: m.created_at
    });
  }

  for (const c of q.missedCalls.all(id)) {
    items.push({
      type: 'call',
      id: c.id,
      roomId: c.room_id,
      title: c.caller_name,
      body: `Missed ${c.kind} call`,
      at: c.started_at
    });
  }

  items.sort((a, b) => String(b.at).localeCompare(String(a.at)));
  res.json({ items: items.slice(0, 40) });
});

app.get('/api/files', requireAuth, (req, res) => {
  const id = req.user.id;
  const rows = q.sharedFiles.all(`${id}:%`, `%:${id}`);
  res.json({
    files: rows.map((f) => ({
      id: f.id,
      name: f.name,
      mime: f.mime,
      size: f.size,
      username: f.username,
      roomId: f.room_id,
      roomName: f.room_kind === 'dm' ? 'Direct message' : '#' + f.room_name,
      at: f.created_at
    }))
  });
});

/* ------------------------------------------------------------------ *
 * socket.io
 * ------------------------------------------------------------------ */
const server = http.createServer(app);
const io = new Server(server, { maxHttpBufferSize: 1e5 });

const online = new Map(); // userId -> { username, sockets: Set }
const callRooms = new Map(); // callId -> { participants: Set<number>, kind, startedAt }

function presenceList() {
  return [...online.entries()].map(([id, v]) => ({ id, username: v.username, name: v.name || v.username }));
}

function broadcastPresence() {
  io.emit('presence', presenceList());
}

io.use((socket, next) => {
  const token = parseCookies(socket.handshake.headers.cookie)[SESSION_COOKIE];
  if (!token) return next(new Error('unauthorized'));
  const user = q.sessionUser.get(token);
  if (!user) return next(new Error('unauthorized'));
  if (user.banned) return next(new Error('banned'));
  socket.data.user = user;
  next();
});

io.on('connection', (socket) => {
  const user = socket.data.user;

  const entry = online.get(user.id) || {
    username: user.username,
    name: user.display_name || user.username,
    sockets: new Set()
  };
  entry.sockets.add(socket.id);
  online.set(user.id, entry);

  socket.join(`user:${user.id}`);
  for (const room of q.publicRooms.all()) socket.join(`room:${room.id}`);
  for (const dm of q.dmRooms.all(`${user.id}:%`, `%:${user.id}`)) socket.join(`room:${dm.id}`);

  broadcastPresence();

  socket.on('message:send', (payload, ack) => {
    try {
      const roomId = Number(payload?.roomId);
      const body = typeof payload?.body === 'string' ? payload.body.trim() : '';
      if (!Number.isInteger(roomId)) throw new Error('bad room');
      if (!body) throw new Error('empty message');
      if (body.length > MAX_BODY) throw new Error(`Message is too long (max ${MAX_BODY} characters).`);

      const room = q.roomById.get(roomId);
      if (!canAccessRoom(room, user.id)) throw new Error('no access to this conversation');

      const info = q.insertMessage.run(roomId, user.id, body, 'text', null);
      const message = q.messageById.get(Number(info.lastInsertRowid));
      io.to(`room:${roomId}`).emit('message:new', message);
      if (typeof ack === 'function') ack({ ok: true, id: message.id });
    } catch (err) {
      if (typeof ack === 'function') ack({ ok: false, error: err.message });
    }
  });

  socket.on('typing', (payload) => {
    const roomId = Number(payload?.roomId);
    const room = q.roomById.get(roomId);
    if (!canAccessRoom(room, user.id)) return;
    socket.to(`room:${roomId}`).emit('typing', {
      roomId,
      userId: user.id,
      username: user.username
    });
  });

  socket.on('room:join', (roomId) => {
    const room = q.roomById.get(Number(roomId));
    if (canAccessRoom(room, user.id)) socket.join(`room:${room.id}`);
  });

  socket.on('dm:open', () => {
    for (const dm of q.dmRooms.all(`${user.id}:%`, `%:${user.id}`)) socket.join(`room:${dm.id}`);
  });

  socket.on('read:set', (payload) => {
    const roomId = Number(payload?.roomId);
    const messageId = Number(payload?.messageId);
    const room = q.roomById.get(roomId);
    if (!canAccessRoom(room, user.id)) return;
    if (!Number.isInteger(messageId) || messageId <= 0) return;
    if (!q.messageInRoom.get(messageId, roomId)) return;
    const prefs = q.prefsById.get(user.id);
    if (!prefs || !prefs.read_receipts) return;   // this person keeps their reading private
    q.upsertRead.run(roomId, user.id, messageId);
    io.to(`room:${roomId}`).emit('read:update', { roomId, userId: user.id, lastReadId: messageId });
  });

  // --- group call membership -------------------------------------------
  socket.on('call:start', (payload) => {
    const callId = String(payload?.callId || '').slice(0, 64);
    if (!callId) return;
    const kind = payload?.kind === 'video' ? 'video' : 'audio';
    const peers = Array.isArray(payload?.peers) ? payload.peers.map(Number) : [];

    const room = callRooms.get(callId) || { participants: new Set(), kind, startedAt: Date.now() };
    room.participants.add(user.id);
    for (const peer of peers) if (Number.isInteger(peer) && q.userById.get(peer)) room.participants.add(peer);
    callRooms.set(callId, room);
    socket.join(`call:${callId}`);
  });

  socket.on('call:invite', (payload) => {
    const callId = String(payload?.callId || '').slice(0, 64);
    const to = Number(payload?.to);
    const room = callRooms.get(callId);
    if (!room || !room.participants.has(user.id)) return;
    if (!Number.isInteger(to) || to === user.id || !q.userById.get(to)) return;

    room.participants.add(to);
    io.to(`user:${to}`).emit('call:invite', {
      callId,
      from: user.id,
      username: user.username,
      kind: room.kind
    });
  });

  socket.on('call:join', (payload) => {
    const callId = String(payload?.callId || '').slice(0, 64);
    const room = callRooms.get(callId);
    if (!room) return;

    room.participants.add(user.id);
    socket.join(`call:${callId}`);

    const peers = [...room.participants]
      .filter((id) => id !== user.id)
      .map((id) => {
        const u = q.userById.get(id);
        return u ? { id: u.id, username: u.username } : null;
      })
      .filter(Boolean);

    socket.emit('call:peers', { callId, peers, kind: room.kind });
    for (const peer of peers) {
      io.to(`user:${peer.id}`).emit('call:peer-joined', {
        callId, userId: user.id, username: user.username
      });
    }
  });

  socket.on('call:leave', (payload) => {
    const callId = String(payload?.callId || '').slice(0, 64);
    const room = callRooms.get(callId);
    if (!room) return;

    room.participants.delete(user.id);
    socket.leave(`call:${callId}`);
    for (const id of room.participants) {
      io.to(`user:${id}`).emit('call:peer-left', { callId, userId: user.id });
    }
    if (room.participants.size === 0) callRooms.delete(callId);
  });

  // --- WebRTC signalling: the server only relays, media is peer to peer ---
  socket.on('call:signal', (payload) => {
    const to = Number(payload?.to);
    if (!Number.isInteger(to) || to === user.id) return;
    if (!q.userById.get(to)) return;
    const type = String(payload?.type || '').slice(0, 20);

    // Record the call so it shows up in call history and the activity feed.
    try {
      if (type === 'offer') {
        const sdp = payload?.data?.sdp ? String(payload.data.sdp) : '';
        const kind = sdp.includes('m=video') ? 'video' : 'audio';
        const key = [user.id, to].sort((a, b) => a - b).join(':');
        const room = q.dmByKey.get(key);
        q.insertCall.run(room ? room.id : null, user.id, to, kind);
      } else if (type === 'answer') {
        const row = q.ringingCall.get(to, user.id);
        if (row) q.answerCall.run(row.id);
      } else if (type === 'end' || type === 'busy' || type === 'decline') {
        const row = q.activeCall.get(user.id, to, to, user.id);
        if (row) q.finishCall.run(row.status === 'answered' ? 'ended' : 'missed', row.id);
      }
    } catch (err) {
      console.error('call logging failed:', err.message);
    }

    io.to(`user:${to}`).emit('call:signal', {
      from: user.id,
      username: user.display_name || user.username,
      type,
      callId: payload?.callId ? String(payload.callId).slice(0, 64) : null,
      data: payload?.data ?? null
    });
  });

  socket.on('disconnect', () => {
    const rec = online.get(user.id);
    if (!rec) return;
    rec.sockets.delete(socket.id);
    if (rec.sockets.size === 0) online.delete(user.id);
    broadcastPresence();
  });
});

app.get('/healthz', (req, res) => res.json({ ok: true, build: BUILD }));

/* ------------------------------------------------------------------ *
 * startup
 * ------------------------------------------------------------------ */
q.purgeSessions.run();
q.purgeStatuses.run();
setInterval(() => q.purgeSessions.run(), 6 * 60 * 60 * 1000).unref();
setInterval(() => q.purgeStatuses.run(), 60 * 60 * 1000).unref();

server.listen(PORT, () => {
  console.log(`Chat ${BUILD} listening on http://localhost:${PORT}`);
});

// Close cleanly when the host stops the service, so SQLite finishes its writes.
for (const signal of ['SIGTERM', 'SIGINT']) {
  process.on(signal, () => {
    server.close(() => {
      try { db.close(); } catch { /* already closed */ }
      process.exit(0);
    });
    setTimeout(() => process.exit(0), 5000).unref();
  });
}
