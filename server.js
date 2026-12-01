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
const http = require('http');
const crypto = require('crypto');
const express = require('express');
const bcrypt = require('bcryptjs');
const { Server } = require('socket.io');
const { db } = require('./db');

const PORT = Number(process.env.PORT) || 3000;
const BUILD = 'v1.1 · 2026-11-30';
const SESSION_COOKIE = 'chat_sid';
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_BODY = 2000;

const app = express();
app.set('trust proxy', 1);
app.disable('x-powered-by');
app.use(express.json({ limit: '32kb' }));
app.use(express.static(path.join(__dirname, 'public')));

/* ------------------------------------------------------------------ *
 * prepared statements
 * ------------------------------------------------------------------ */
const q = {
  userByName: db.prepare('SELECT * FROM users WHERE username = ?'),
  userById: db.prepare('SELECT id, username, created_at FROM users WHERE id = ?'),
  allUsers: db.prepare('SELECT id, username FROM users ORDER BY username'),
  insertUser: db.prepare('INSERT INTO users (username, password_hash) VALUES (?, ?)'),

  insertSession: db.prepare('INSERT INTO sessions (token, user_id, expires_at) VALUES (?, ?, ?)'),
  sessionUser: db.prepare(
    "SELECT u.id, u.username FROM sessions s JOIN users u ON u.id = s.user_id " +
    "WHERE s.token = ? AND s.expires_at > datetime('now')"
  ),
  deleteSession: db.prepare('DELETE FROM sessions WHERE token = ?'),
  purgeSessions: db.prepare("DELETE FROM sessions WHERE expires_at <= datetime('now')"),

  publicRooms: db.prepare("SELECT id, name FROM rooms WHERE kind = 'room' ORDER BY name"),
  roomById: db.prepare('SELECT * FROM rooms WHERE id = ?'),
  roomByName: db.prepare("SELECT * FROM rooms WHERE name = ? AND kind = 'room'"),
  insertRoom: db.prepare("INSERT INTO rooms (name, kind, created_by) VALUES (?, 'room', ?)"),

  dmRooms: db.prepare(
    "SELECT * FROM rooms WHERE kind = 'dm' AND (dm_key LIKE ? OR dm_key LIKE ?) ORDER BY id DESC"
  ),
  dmByKey: db.prepare("SELECT * FROM rooms WHERE dm_key = ?"),
  insertDm: db.prepare("INSERT INTO rooms (name, kind, dm_key, created_by) VALUES (?, 'dm', ?, ?)"),

  insertMessage: db.prepare('INSERT INTO messages (room_id, user_id, body) VALUES (?, ?, ?)'),
  messageById: db.prepare(
    'SELECT m.id, m.room_id, m.user_id, m.body, m.created_at, u.username ' +
    'FROM messages m JOIN users u ON u.id = m.user_id WHERE m.id = ?'
  ),
  messagesForRoom: db.prepare(
    'SELECT m.id, m.room_id, m.user_id, m.body, m.created_at, u.username ' +
    'FROM messages m JOIN users u ON u.id = m.user_id WHERE m.room_id = ? ' +
    'ORDER BY m.id DESC LIMIT 100'
  ),
  lastMessageForRoom: db.prepare(
    'SELECT body, created_at, user_id FROM messages WHERE room_id = ? ORDER BY id DESC LIMIT 1'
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
  return q.sessionUser.get(token) || null;
}

function requireAuth(req, res, next) {
  const user = userFromRequest(req);
  if (!user) return res.status(401).json({ error: 'Please sign in.' });
  req.user = user;
  next();
}

function canAccessRoom(room, userId) {
  if (!room) return false;
  if (room.kind === 'room') return true;
  return String(room.dm_key || '').split(':').map(Number).includes(Number(userId));
}

function cleanUsername(v) {
  return typeof v === 'string' ? v.trim() : '';
}

function cleanRoomName(v) {
  return typeof v === 'string' ? v.trim().replace(/^#/, '').toLowerCase() : '';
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
 * auth routes
 * ------------------------------------------------------------------ */
app.post('/api/register', (req, res) => {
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
  const token = startSession(info.lastInsertRowid);
  setSessionCookie(req, res, token);
  res.status(201).json({ user: { id: Number(info.lastInsertRowid), username } });
});

app.post('/api/login', (req, res) => {
  if (tooManyAttempts(req.ip)) return res.status(429).json({ error: 'Too many attempts. Wait a minute.' });

  const username = cleanUsername(req.body?.username);
  const password = typeof req.body?.password === 'string' ? req.body.password : '';
  const row = q.userByName.get(username);

  // Compare even when the user is missing, so timing does not reveal valid names.
  const ok = bcrypt.compareSync(password, row ? row.password_hash : '$2a$10$invalidinvalidinvalidinvalidinvalidinvalidinvalidinvalidin');
  if (!row || !ok) return res.status(401).json({ error: 'Wrong username or password.' });

  const token = startSession(row.id);
  setSessionCookie(req, res, token);
  res.json({ user: { id: row.id, username: row.username } });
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
  if (!user) return res.json({ user: null, build: BUILD });
  req.user = user;
  res.json({
    user: req.user,
    build: BUILD,
    rooms: q.publicRooms.all(),
    dms: dmListFor(req.user.id),
    users: q.allUsers.all().filter((u) => u.id !== req.user.id)
  });
});

function dmListFor(userId) {
  const rows = q.dmRooms.all(`${userId}:%`, `%:${userId}`);
  return rows.map((room) => {
    const otherId = String(room.dm_key).split(':').map(Number).find((id) => id !== Number(userId));
    const other = q.userById.get(otherId);
    const last = q.lastMessageForRoom.get(room.id);
    return {
      id: room.id,
      username: other ? other.username : 'deleted user',
      otherId: other ? other.id : null,
      lastMessage: last ? last.body : null,
      lastAt: last ? last.created_at : null
    };
  });
}

app.get('/api/rooms/:id/messages', requireAuth, (req, res) => {
  const room = q.roomById.get(Number(req.params.id));
  if (!canAccessRoom(room, req.user.id)) return res.status(404).json({ error: 'Conversation not found.' });
  const rows = q.messagesForRoom.all(room.id).reverse();
  res.json({ room: { id: room.id, name: room.name, kind: room.kind }, messages: rows });
});

app.post('/api/rooms', requireAuth, (req, res) => {
  const name = cleanRoomName(req.body?.name);
  if (!/^[a-z0-9][a-z0-9-]{1,23}$/.test(name)) {
    return res.status(400).json({ error: 'Channel name: 2-24 characters, lowercase letters, numbers or dashes.' });
  }
  if (q.roomByName.get(name)) return res.status(409).json({ error: 'That channel already exists.' });

  const info = q.insertRoom.run(name, req.user.id);
  const room = { id: Number(info.lastInsertRowid), name };
  io.emit('rooms:changed', q.publicRooms.all());
  res.status(201).json({ room });
});

// Everyone else on the server, for the "new direct message" picker.
app.get('/api/users', requireAuth, (req, res) => {
  res.json({ users: q.allUsers.all().filter((u) => u.id !== req.user.id) });
});

app.post('/api/dm', requireAuth, (req, res) => {
  const username = cleanUsername(req.body?.username);
  const other = q.userByName.get(username);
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
    lastAt: null
  });

  res.json({ room: { id: room.id, username: other.username, otherId: other.id } });
});

/* ------------------------------------------------------------------ *
 * socket.io
 * ------------------------------------------------------------------ */
const server = http.createServer(app);
const io = new Server(server, { maxHttpBufferSize: 1e5 });

const online = new Map(); // userId -> { username, sockets: Set }

function presenceList() {
  return [...online.entries()].map(([id, v]) => ({ id, username: v.username }));
}

function broadcastPresence() {
  io.emit('presence', presenceList());
}

io.use((socket, next) => {
  const token = parseCookies(socket.handshake.headers.cookie)[SESSION_COOKIE];
  if (!token) return next(new Error('unauthorized'));
  const user = q.sessionUser.get(token);
  if (!user) return next(new Error('unauthorized'));
  socket.data.user = user;
  next();
});

io.on('connection', (socket) => {
  const user = socket.data.user;

  const entry = online.get(user.id) || { username: user.username, sockets: new Set() };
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

      const info = q.insertMessage.run(roomId, user.id, body);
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
setInterval(() => q.purgeSessions.run(), 6 * 60 * 60 * 1000).unref();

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
