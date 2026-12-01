'use strict';
const path = require('path');
const fs = require('fs');
const Database = require('better-sqlite3');

// One file holds everything: users, sessions, rooms and message history.
// Point DATABASE_PATH at a mounted volume when you deploy, or the data
// disappears when the host restarts the service.
const DB_PATH = process.env.DATABASE_PATH || path.join(__dirname, 'data', 'chat.db');
fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });

const db = new Database(DB_PATH);
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

db.exec(`
CREATE TABLE IF NOT EXISTS users (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  username      TEXT NOT NULL UNIQUE COLLATE NOCASE,
  password_hash TEXT NOT NULL,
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
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_messages_room ON messages(room_id, id);
`);

// Channel names are unique; DM rooms are named too, so uniqueness is limited
// to channels with a partial index.
// Older runs of this file could insert a starter channel once per boot. Merge
// any such duplicates (keeping the lowest id and its messages) before indexing.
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

module.exports = { db, DB_PATH };
