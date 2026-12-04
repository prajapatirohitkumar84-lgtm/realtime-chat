'use strict';
const path = require('path');
const fs = require('fs');
const Database = require('better-sqlite3');

// One file holds everything: users, sessions, rooms, messages, uploads metadata
// and read receipts. Point DATABASE_PATH at a mounted volume when you deploy,
// or the data disappears when the host restarts the service.
const DB_PATH = process.env.DATABASE_PATH || path.join(__dirname, 'data', 'chat.db');
const DATA_DIR = path.dirname(DB_PATH);
const UPLOAD_DIR = path.join(DATA_DIR, 'uploads');
fs.mkdirSync(UPLOAD_DIR, { recursive: true });

const db = new Database(DB_PATH);
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

db.exec(`
CREATE TABLE IF NOT EXISTS users (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  username      TEXT NOT NULL UNIQUE COLLATE NOCASE,
  password_hash TEXT NOT NULL,
  role          TEXT NOT NULL DEFAULT 'user',
  banned        INTEGER NOT NULL DEFAULT 0,
  created_at    TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS sessions (
  token      TEXT PRIMARY KEY,
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);

CREATE TABLE IF NOT EXISTS rooms (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  name       TEXT NOT NULL COLLATE NOCASE,
  kind       TEXT NOT NULL DEFAULT 'room',   -- 'room' (public channel) | 'dm'
  dm_key     TEXT UNIQUE,                    -- '3:7' (sorted user ids), dm rooms only
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS messages (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  room_id    INTEGER NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  body       TEXT NOT NULL,
  kind       TEXT NOT NULL DEFAULT 'text',   -- 'text' | 'image' | 'file'
  file_id    INTEGER REFERENCES files(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_messages_room ON messages(room_id, id);
CREATE INDEX IF NOT EXISTS idx_messages_user ON messages(user_id);

CREATE TABLE IF NOT EXISTS files (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  room_id    INTEGER NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name        TEXT NOT NULL,
  stored_name TEXT NOT NULL DEFAULT '',
  mime        TEXT NOT NULL,
  size        INTEGER NOT NULL,
  created_at  TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS calls (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  room_id     INTEGER,
  caller_id   INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  callee_id   INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind        TEXT NOT NULL DEFAULT 'audio',    -- audio | video
  status      TEXT NOT NULL DEFAULT 'ringing',  -- ringing | answered | missed | ended
  started_at  TEXT NOT NULL DEFAULT (datetime('now')),
  answered_at TEXT,
  ended_at    TEXT,
  duration    INTEGER NOT NULL DEFAULT 0        -- seconds
);
CREATE INDEX IF NOT EXISTS idx_calls_caller ON calls(caller_id, id);
CREATE INDEX IF NOT EXISTS idx_calls_callee ON calls(callee_id, id);

-- Who belongs to which channel. Opening a channel adds you; DMs are not tracked here.
CREATE TABLE IF NOT EXISTS room_members (
  room_id   INTEGER NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
  user_id   INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  joined_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (room_id, user_id)
);

-- One row per person per conversation: the highest message id they have seen.
CREATE TABLE IF NOT EXISTS room_reads (
  room_id      INTEGER NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
  user_id      INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  last_read_id INTEGER NOT NULL DEFAULT 0,
  updated_at   TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (room_id, user_id)
);
`);

// --- migrations for databases created by v1.1 -------------------------------
function ensureColumn(table, column, ddl) {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
  if (!cols.includes(column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${ddl}`);
}
ensureColumn('users', 'role', "role TEXT NOT NULL DEFAULT 'user'");
ensureColumn('users', 'banned', "banned INTEGER NOT NULL DEFAULT 0");
ensureColumn('messages', 'kind', "kind TEXT NOT NULL DEFAULT 'text'");
ensureColumn('messages', 'file_id', 'file_id INTEGER');
ensureColumn('files', 'stored_name', "stored_name TEXT NOT NULL DEFAULT ''");
ensureColumn('users', 'read_receipts', 'read_receipts INTEGER NOT NULL DEFAULT 1');
ensureColumn('users', 'phone', 'phone TEXT');
ensureColumn('users', 'display_name', 'display_name TEXT');
ensureColumn('users', 'email', 'email TEXT');
db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_users_email ON users(email) WHERE email IS NOT NULL");

// One account per phone number. Partial index, because older accounts have none.
db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_users_phone ON users(phone) WHERE phone IS NOT NULL");

// WhatsApp-style status updates: text, photo or video, gone after 24 hours.
db.exec(`
CREATE TABLE IF NOT EXISTS statuses (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind        TEXT NOT NULL DEFAULT 'text',   -- text | image | video
  body        TEXT NOT NULL DEFAULT '',
  stored_name TEXT NOT NULL DEFAULT '',
  mime        TEXT NOT NULL DEFAULT '',
  size        INTEGER NOT NULL DEFAULT 0,
  audience    TEXT NOT NULL DEFAULT 'contacts', -- contacts | all
  created_at  TEXT NOT NULL DEFAULT (datetime('now')),
  expires_at  TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_statuses_user ON statuses(user_id, id);

CREATE TABLE IF NOT EXISTS status_views (
  status_id INTEGER NOT NULL REFERENCES statuses(id) ON DELETE CASCADE,
  viewer_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  seen_at   TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (status_id, viewer_id)
);
`);

// One-time codes for phone or email login. Only a hash is stored, like a password.
db.exec(`
CREATE TABLE IF NOT EXISTS otps (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  target     TEXT NOT NULL,
  channel    TEXT NOT NULL DEFAULT 'sms',
  code_hash  TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  attempts   INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_otps_target ON otps(target, id);
`);

// v6.0 created this table with a phone column; rename it in place if present.
const otpCols = db.prepare('PRAGMA table_info(otps)').all().map((c) => c.name);
if (otpCols.includes('phone') && !otpCols.includes('target')) {
  db.exec('ALTER TABLE otps RENAME COLUMN phone TO target');
}
if (!otpCols.includes('channel')) {
  db.exec("ALTER TABLE otps ADD COLUMN channel TEXT NOT NULL DEFAULT 'sms'");
}

// Who is admin: set ADMIN_USERNAME on the host and that account is promoted on
// every start. Without it, the first account becomes admin so a fresh install
// always has one.
const ADMIN_USERNAME = (process.env.ADMIN_USERNAME || '').trim();
if (ADMIN_USERNAME) {
  const promoted = db.prepare("UPDATE users SET role = 'admin' WHERE username = ?").run(ADMIN_USERNAME);
  if (promoted.changes === 0) {
    console.log(`ADMIN_USERNAME "${ADMIN_USERNAME}" is set but no such account exists yet. ` +
      'It will become admin as soon as that username registers.');
  }
} else {
  db.prepare(
    "UPDATE users SET role = 'admin' WHERE id = (SELECT MIN(id) FROM users) " +
    "AND NOT EXISTS (SELECT 1 FROM users WHERE role = 'admin')"
  ).run();
}

// --- channel names are unique; DM rooms are named too, so partial index -----
// Older runs could insert a starter channel once per boot. Merge any such
// duplicates (keeping the lowest id and its messages) before indexing.
const dupRows = db.prepare(`
  SELECT r.id,
         (SELECT MIN(r2.id) FROM rooms r2 WHERE r2.kind = 'room' AND r2.name = r.name) AS keep_id
  FROM rooms r
  WHERE r.kind = 'room'
`).all();
const moveMessages = db.prepare('UPDATE messages SET room_id = ? WHERE room_id = ?');
const dropRoom = db.prepare('DELETE FROM rooms WHERE id = ?');
db.transaction(() => {
  for (const row of dupRows) {
    if (row.id === row.keep_id) continue;
    moveMessages.run(row.keep_id, row.id);
    dropRoom.run(row.id);
  }
})();

db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_rooms_channel_name ON rooms(name) WHERE kind = 'room'");

// Starter channels, created once each.
const seed = db.prepare(
  "INSERT INTO rooms (name, kind) SELECT ?, 'room' " +
  "WHERE NOT EXISTS (SELECT 1 FROM rooms WHERE name = ? AND kind = 'room')"
);
for (const name of ['general', 'random', 'help']) seed.run(name, name);

// Backfill: anyone who has posted in a channel counts as a member of it, so
// channels that existed before this table was added are not shown as empty.
db.prepare(
  'INSERT OR IGNORE INTO room_members (room_id, user_id) ' +
  'SELECT DISTINCT m.room_id, m.user_id FROM messages m JOIN rooms r ON r.id = m.room_id ' +
  "WHERE r.kind = 'room'"
).run();

module.exports = { db, DB_PATH, DATA_DIR, UPLOAD_DIR, ADMIN_USERNAME };
