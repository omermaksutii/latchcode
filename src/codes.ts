import { createHmac, randomInt, randomUUID, timingSafeEqual } from 'node:crypto';
import { isIP } from 'node:net';
import type { App, Mode } from './apps.ts';
import { SendError, type Channels } from './channels.ts';
import type { ChannelName, Config } from './config.ts';
import type { Db } from './db.ts';
import { ApiError } from './errors.ts';
import { parseEmail, parsePhone } from './recipient.ts';

const HOUR = 3_600_000;
type Row = Record<string, any>;

const hashCode = (secret: string, id: string, code: string) => createHmac('sha256', secret).update(`${id}:${code}`).digest('hex');
const generateCode = (length: number) => String(randomInt(0, 10 ** length)).padStart(length, '0');

export interface CodeService {
  send(app: App, mode: Mode, input: Record<string, unknown>): Promise<Record<string, unknown>>;
  verify(app: App, mode: Mode, input: Record<string, unknown>): Record<string, unknown>;
}

export function createCodeService(db: Db, config: Config, channels: Channels, log: (line: string) => void = console.error): CodeService {
  const { limits } = config;

  function tooMany(code: string, message: string, oldest: number, windowMs: number): never {
    const retryAfter = Math.max(1, Math.ceil((oldest + windowMs - Date.now()) / 1000));
    throw new ApiError(429, code, message, { retryAfter });
  }

  /** Throws when `max` codes matching `where` already exist inside the window. */
  function enforce(code: string, message: string, where: string, params: string[], max: number, windowMs: number) {
    const row = db.prepare(`SELECT created_at FROM codes WHERE ${where} AND mode = 'live' AND created_at > ? ORDER BY created_at DESC LIMIT 1 OFFSET ?`)
      .get(...params, Date.now() - windowMs, max - 1) as Row | undefined;
    if (row) tooMany(code, message, row.created_at, windowMs);
  }

  function checkLimits(app: App, phone: string | null, email: string | null, ip: string | null) {
    for (const [column, value] of [['phone', phone], ['email', email]] as const) {
      if (!value) continue;
      const where = `app_id = ? AND ${column} = ?`;
      // A failed send doesn't start the cooldown, so the person can try again at once.
      if (limits.cooldownSeconds) enforce('cooldown', 'A code was just sent. Wait before asking for another.', `${where} AND status <> 'failed'`, [app.id, value], 1, limits.cooldownSeconds * 1000);
      enforce('recipient_limit', 'Too many codes for this recipient.', where, [app.id, value], limits.recipientPerHour, HOUR);
      enforce('recipient_limit', 'Too many codes for this recipient today.', where, [app.id, value], limits.recipientPerDay, 24 * HOUR);
    }
    if (ip) enforce('ip_limit', 'Too many codes for this IP address.', 'app_id = ? AND ip = ?', [app.id, ip], limits.ipPerHour, HOUR);
    enforce('app_limit', 'This app reached its hourly sending limit.', 'app_id = ?', [app.id], app.hourlyLimit, HOUR);
  }

  return {
    async send(app, mode, input) {
      const phone = input.phone == null ? null : parsePhone(input.phone);
      const email = input.email == null ? null : parseEmail(input.email);
      if (!phone && !email) throw new ApiError(422, 'missing_recipient', 'Send a phone, an email, or both.');
      const ip = input.ip == null ? null : String(input.ip);
      if (ip && !isIP(ip)) throw new ApiError(422, 'invalid_ip', 'ip must be an IPv4 or IPv6 address.');
      if (phone && app.allowedPrefixes.length && !app.allowedPrefixes.some((p) => phone.startsWith(p))) {
        throw new ApiError(422, 'country_not_allowed', 'This app does not send codes to that country.');
      }
      let order: ChannelName[] = app.channels;
      if (input.channels != null) {
        const asked = input.channels;
        if (!Array.isArray(asked) || !asked.length || asked.length > 3 || asked.some((c) => !app.channels.includes(c))) {
          throw new ApiError(422, 'invalid_channels', `channels must be chosen from: ${app.channels.join(', ')}.`);
        }
        order = [...new Set(asked)];
      }
      const usable = order.filter((c) => (mode === 'test' || channels[c]) && (c === 'email' ? email : phone));
      if (!usable.length) throw new ApiError(422, 'no_channel', 'No configured channel can reach this recipient.');

      if (mode === 'live') checkLimits(app, phone, email, ip);

      // Recorded before anything is sent, so parallel requests see each other in the limits above.
      const id = `vrf_${randomUUID()}`;
      const now = Date.now();
      db.prepare("INSERT INTO codes (id, app_id, mode, phone, email, ip, status, created_at, expires_at) VALUES (?,?,?,?,?,?,'sending',?,?)")
        .run(id, app.id, mode, phone, email, ip, now, now + app.ttlSeconds * 1000);

      const errors: string[] = [];
      for (const channel of usable) {
        // A new code for every attempt. If a "failed" message arrives after all, its code is dead,
        // so a correct code always proves the channel we report as verified.
        const code = generateCode(app.codeLength);
        let providerId: string | null = null;
        if (mode === 'live') {
          try {
            providerId = await channels[channel]!({ to: (channel === 'email' ? email : phone)!, code, appName: app.name, minutes: Math.round(app.ttlSeconds / 60) });
          } catch (e) {
            errors.push(e instanceof SendError ? e.message : `${channel}: unexpected error`);
            log(`[send] ${id} ${errors.at(-1)}`);
            continue;
          }
        }
        const expiresAt = Date.now() + app.ttlSeconds * 1000;
        db.prepare("UPDATE codes SET status='sent', channel=?, hash=?, expires_at=?, provider_id=?, error=? WHERE id=?")
          .run(channel, hashCode(config.secret, id, code), expiresAt, providerId, errors.join('; ') || null, id);
        return {
          id, channel, expiresAt: new Date(expiresAt).toISOString(), resendAfter: limits.cooldownSeconds,
          ...(mode === 'test' ? { testCode: code } : {}),
        };
      }
      db.prepare("UPDATE codes SET status='failed', error=? WHERE id=?").run(errors.join('; '), id);
      throw new ApiError(502, 'send_failed', 'The code could not be sent on any channel.');
    },

    // No awaits in here: reading the attempt count and raising it cannot be interleaved.
    verify(app, mode, input) {
      const { id } = input;
      const code = typeof input.code === 'string' ? input.code.replace(/[\s-]/g, '') : '';
      if (typeof id !== 'string' || !/^\d{6,8}$/.test(code)) throw new ApiError(422, 'invalid_request', 'Send the id from the first call and the code as a string.');
      const row = db.prepare('SELECT * FROM codes WHERE id = ? AND app_id = ? AND mode = ?').get(id, app.id, mode) as Row | undefined;
      if (!row || row.status === 'sending' || row.status === 'failed') throw new ApiError(404, 'not_found', 'No such verification.');
      if (row.status === 'verified') throw new ApiError(409, 'already_used', 'This code was already used.');
      if (row.status === 'locked') throw new ApiError(429, 'locked', 'Too many wrong codes. Ask for a new one.');
      if (row.expires_at <= Date.now()) throw new ApiError(410, 'expired', 'This code has expired. Ask for a new one.');

      const match = timingSafeEqual(Buffer.from(row.hash, 'hex'), Buffer.from(hashCode(config.secret, id, code), 'hex'));
      const attempts = row.attempts + 1;
      if (!match) {
        const left = Math.max(0, limits.maxAttempts - attempts);
        db.prepare('UPDATE codes SET attempts = ?, status = ? WHERE id = ?').run(attempts, left ? 'sent' : 'locked', id);
        if (!left) throw new ApiError(429, 'locked', 'Too many wrong codes. Ask for a new one.');
        throw new ApiError(400, 'wrong_code', 'That code is not correct.', { attemptsLeft: left });
      }
      db.prepare("UPDATE codes SET attempts = ?, status = 'verified' WHERE id = ?").run(attempts, id);
      // Only the address the code went to is proven, even when the request named two.
      return { verified: true, id, channel: row.channel, ...(row.channel === 'email' ? { email: row.email } : { phone: row.phone }) };
    },
  };
}
