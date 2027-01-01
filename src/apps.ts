import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { CHANNELS, type ChannelName } from './config.ts';
import type { Db } from './db.ts';
import { ApiError } from './errors.ts';

export type Mode = 'live' | 'test';
export interface App {
  id: string; name: string; channels: ChannelName[]; codeLength: number; ttlSeconds: number;
  /** Calling codes this app may send to, such as "+389". Empty means any country. */
  allowedPrefixes: string[];
  /** Most codes the app may send in an hour: the ceiling on a bill if someone abuses your form. */
  hourlyLimit: number; createdAt: number;
}
type Row = Record<string, any>;

export const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

const toApp = (r: Row): App => ({
  id: r.id, name: r.name, channels: JSON.parse(r.channels), codeLength: r.code_length, ttlSeconds: r.ttl_seconds,
  allowedPrefixes: JSON.parse(r.allowed_prefixes), hourlyLimit: r.hourly_limit, createdAt: r.created_at,
});

function parseAppInput(input: Record<string, unknown>, base?: App): Omit<App, 'id' | 'createdAt'> {
  const bad = (message: string) => new ApiError(422, 'invalid_app', message);
  const int = (key: 'codeLength' | 'ttlSeconds' | 'hourlyLimit', fallback: number, min: number, max: number) => {
    const v = input[key] ?? base?.[key] ?? fallback;
    if (!Number.isInteger(v) || (v as number) < min || (v as number) > max) throw bad(`${key} must be a whole number from ${min} to ${max}.`);
    return v as number;
  };
  const name = input.name ?? base?.name;
  if (typeof name !== 'string' || !name.trim() || name.trim().length > 40 || /[\p{Cc}\p{Cf}]/u.test(name)) throw bad('name must be 1 to 40 characters.');
  const channels = input.channels ?? base?.channels ?? [...CHANNELS];
  if (!Array.isArray(channels) || !channels.length || new Set(channels).size !== channels.length || channels.some((c) => !CHANNELS.includes(c))) {
    throw bad(`channels must list one or more of: ${CHANNELS.join(', ')}.`);
  }
  const allowedPrefixes = input.allowedPrefixes ?? base?.allowedPrefixes ?? [];
  if (!Array.isArray(allowedPrefixes) || allowedPrefixes.length > 250 || allowedPrefixes.some((p) => typeof p !== 'string' || !/^\+[1-9]\d{0,6}$/.test(p))) {
    throw bad('allowedPrefixes must be calling codes such as "+389".');
  }
  return {
    name: name.trim(), channels, allowedPrefixes,
    codeLength: int('codeLength', 6, 6, 8), ttlSeconds: int('ttlSeconds', 300, 60, 1800), hourlyLimit: int('hourlyLimit', 200, 1, 1_000_000),
  };
}

export function listApps(db: Db): (App & { keys: object[] })[] {
  const keys = db.prepare('SELECT id, app_id, hint, mode, created_at, last_used_at FROM api_keys WHERE revoked_at IS NULL ORDER BY created_at').all() as Row[];
  return (db.prepare('SELECT * FROM apps ORDER BY created_at').all() as Row[]).map((r) => ({
    ...toApp(r),
    keys: keys.filter((k) => k.app_id === r.id).map((k) => ({ id: k.id, hint: k.hint, mode: k.mode, createdAt: k.created_at, lastUsedAt: k.last_used_at })),
  }));
}

export function getApp(db: Db, id: string): App {
  const row = db.prepare('SELECT * FROM apps WHERE id = ?').get(id) as Row | undefined;
  if (!row) throw new ApiError(404, 'app_not_found', 'No such app.');
  return toApp(row);
}

export function createApp(db: Db, input: Record<string, unknown>): App {
  const a = parseAppInput(input);
  const id = `app_${randomUUID()}`;
  db.prepare('INSERT INTO apps VALUES (?,?,?,?,?,?,?,?)').run(
    id, a.name, JSON.stringify(a.channels), a.codeLength, a.ttlSeconds, JSON.stringify(a.allowedPrefixes), a.hourlyLimit, Date.now());
  return getApp(db, id);
}

export function updateApp(db: Db, id: string, input: Record<string, unknown>): App {
  const a = parseAppInput(input, getApp(db, id));
  db.prepare('UPDATE apps SET name=?, channels=?, code_length=?, ttl_seconds=?, allowed_prefixes=?, hourly_limit=? WHERE id=?').run(
    a.name, JSON.stringify(a.channels), a.codeLength, a.ttlSeconds, JSON.stringify(a.allowedPrefixes), a.hourlyLimit, id);
  return getApp(db, id);
}

export function deleteApp(db: Db, id: string): void {
  getApp(db, id);
  db.prepare('DELETE FROM apps WHERE id = ?').run(id);
}

/** The full key is returned here once. Only its hash is stored. */
export function createKey(db: Db, appId: string, mode: unknown): { id: string; key: string; mode: Mode } {
  getApp(db, appId);
  if (mode !== 'live' && mode !== 'test') throw new ApiError(422, 'invalid_mode', 'mode must be "live" or "test".');
  const key = `lc_${mode}_${randomBytes(32).toString('base64url')}`;
  const id = `key_${randomUUID()}`;
  db.prepare('INSERT INTO api_keys (id, app_id, hash, hint, mode, created_at) VALUES (?,?,?,?,?,?)').run(id, appId, sha256(key), `lc_${mode}_…${key.slice(-4)}`, mode, Date.now());
  return { id, key, mode };
}

export function revokeKey(db: Db, id: string): void {
  const r = db.prepare('UPDATE api_keys SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL').run(Date.now(), id);
  if (!r.changes) throw new ApiError(404, 'key_not_found', 'No such key.');
}

export function authenticate(db: Db, header: string | undefined): { app: App; mode: Mode } {
  const key = /^Bearer (lc_(?:live|test)_[\w-]{43})$/.exec(header ?? '')?.[1];
  const row = key && (db.prepare('SELECT id, app_id, mode FROM api_keys WHERE hash = ? AND revoked_at IS NULL').get(sha256(key)) as Row | undefined);
  if (!row) throw new ApiError(401, 'unauthorized', 'Send a valid API key as "Authorization: Bearer lc_live_…".');
  db.prepare('UPDATE api_keys SET last_used_at = ? WHERE id = ?').run(Date.now(), row.id);
  return { app: getApp(db, row.app_id), mode: row.mode };
}
