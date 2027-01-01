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

export function openDb(path: string): Db {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(path);
  db.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;');
  db.exec(SCHEMA);
  return db;
}

/** Recipients are personal data: drop them once they are no longer needed for limits or support. */
export function purge(db: Db, retentionDays: number, now = Date.now()): void {
  db.prepare('DELETE FROM codes WHERE created_at < ?').run(now - retentionDays * 86_400_000);
  db.prepare('DELETE FROM sessions WHERE expires_at < ?').run(now);
}
