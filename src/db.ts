import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export type Db = DatabaseSync;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS apps (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, channels TEXT NOT NULL, code_length INTEGER NOT NULL,
  ttl_seconds INTEGER NOT NULL, allowed_prefixes TEXT NOT NULL, hourly_limit INTEGER NOT NULL, created_at INTEGER NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS api_keys (
  id TEXT PRIMARY KEY, app_id TEXT NOT NULL REFERENCES apps(id) ON DELETE CASCADE, hash TEXT NOT NULL UNIQUE,
  hint TEXT NOT NULL, mode TEXT NOT NULL CHECK (mode IN ('live','test')), created_at INTEGER NOT NULL,
  last_used_at INTEGER, revoked_at INTEGER
) STRICT;
CREATE TABLE IF NOT EXISTS codes (
  id TEXT PRIMARY KEY, app_id TEXT NOT NULL REFERENCES apps(id) ON DELETE CASCADE, mode TEXT NOT NULL,
  phone TEXT, email TEXT, ip TEXT, channel TEXT, hash TEXT,
  status TEXT NOT NULL CHECK (status IN ('sending','sent','verified','locked','failed')),
  attempts INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
  provider_id TEXT, delivery TEXT, error TEXT
) STRICT;
CREATE INDEX IF NOT EXISTS codes_phone ON codes(app_id, phone, created_at);
CREATE INDEX IF NOT EXISTS codes_email ON codes(app_id, email, created_at);
CREATE INDEX IF NOT EXISTS codes_ip ON codes(app_id, ip, created_at);
CREATE INDEX IF NOT EXISTS codes_created ON codes(created_at);
CREATE INDEX IF NOT EXISTS codes_provider ON codes(provider_id);
CREATE TABLE IF NOT EXISTS sessions (hash TEXT PRIMARY KEY, expires_at INTEGER NOT NULL) STRICT;
`;

/** Changes since 0.1, applied once and in order. Never edit an entry that was released: add a new one. */
const MIGRATIONS = [`
ALTER TABLE apps ADD COLUMN locale TEXT NOT NULL DEFAULT 'en';
ALTER TABLE apps ADD COLUMN domain TEXT;
ALTER TABLE codes ADD COLUMN locale TEXT NOT NULL DEFAULT 'en';
ALTER TABLE codes ADD COLUMN country TEXT;
ALTER TABLE codes ADD COLUMN requested TEXT;
ALTER TABLE codes ADD COLUMN remaining TEXT;
ALTER TABLE codes ADD COLUMN sent_at INTEGER;
CREATE INDEX codes_country ON codes(app_id, country, created_at);
CREATE TABLE countries (
  app_id TEXT NOT NULL REFERENCES apps(id) ON DELETE CASCADE, country TEXT NOT NULL, paused_at INTEGER, resumed_at INTEGER,
  sent INTEGER NOT NULL, used INTEGER NOT NULL, PRIMARY KEY (app_id, country)
) STRICT;
CREATE TABLE meta (key TEXT PRIMARY KEY, value INTEGER NOT NULL) STRICT;
`, `
ALTER TABLE apps ADD COLUMN country_hourly_limit INTEGER NOT NULL DEFAULT 0;
ALTER TABLE codes ADD COLUMN range TEXT;
ALTER TABLE codes ADD COLUMN old_hashes TEXT;
ALTER TABLE codes ADD COLUMN message_id INTEGER;
CREATE INDEX codes_range ON codes(app_id, range, created_at);
-- One row for each WhatsApp or SMS message, for spending and volume. It holds no recipient, and outlives a deleted app on purpose.
CREATE TABLE messages (
  id INTEGER PRIMARY KEY, app_id TEXT NOT NULL, country TEXT NOT NULL, cost INTEGER NOT NULL, created_at INTEGER NOT NULL
) STRICT;
CREATE INDEX messages_created ON messages(created_at, cost);
CREATE INDEX messages_app ON messages(app_id, created_at);
CREATE INDEX messages_country ON messages(app_id, country, created_at);
INSERT INTO meta VALUES ('messages_since', CAST(strftime('%s', 'now') AS INTEGER) * 1000);
`];

export function openDb(path: string): Db {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(path);
  db.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;');
  db.exec(SCHEMA);
  migrate(db);
  return db;
}

function migrate(db: Db): void {
  const { user_version: version } = db.prepare('PRAGMA user_version').get() as { user_version: number };
  if (version > MIGRATIONS.length) throw new Error('This database was made by a newer Latchcode. Update Latchcode, or restore an older backup.');
  for (let v = version; v < MIGRATIONS.length; v++) {
    db.exec('BEGIN IMMEDIATE');
    try {
      db.exec(`${MIGRATIONS[v]} PRAGMA user_version = ${v + 1};`);
      db.exec('COMMIT');
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
  }
}

/** Recipients are personal data: drop them once they are no longer needed for limits or support. */
export function purge(db: Db, retentionDays: number, now = Date.now()): void {
  db.prepare('DELETE FROM codes WHERE created_at < ?').run(now - retentionDays * 86_400_000);
  // Kept for the usual volume of the past week, whatever the retention is.
  db.prepare('DELETE FROM messages WHERE created_at < ?').run(now - 8 * 86_400_000);
  db.prepare('DELETE FROM sessions WHERE expires_at < ?').run(now);
}
