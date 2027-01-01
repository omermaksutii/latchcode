import { createHmac, randomInt, randomUUID, timingSafeEqual } from 'node:crypto';
import { isIP } from 'node:net';
import type { Alerts } from './alerts.ts';
import { getApp, type App, type Mode } from './apps.ts';
import { SendError, type Channels } from './channels.ts';
import type { ChannelName, Config } from './config.ts';
import type { Db } from './db.ts';
import { ApiError } from './errors.ts';
import { pickLocale } from './i18n.ts';
import { callingCode, parseEmail, parsePhone } from './recipient.ts';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
type Row = Record<string, any>;

const hashCode = (secret: string, id: string, code: string) => createHmac('sha256', secret).update(`${id}:${code}`).digest('hex');
const generateCode = (length: number) => String(randomInt(0, 10 ** length)).padStart(length, '0');

const RECEIPTS = { sent: 1, delivered: 2, read: 3, failed: 4 } as const;
export type Receipt = keyof typeof RECEIPTS;
export const isReceipt = (s: unknown): s is Receipt => typeof s === 'string' && Object.hasOwn(RECEIPTS, s);
/** Meta's code for "this person can't be reached on WhatsApp": normal, and not a sign of a broken channel. */
const NOT_ON_WHATSAPP = 131026;

export interface CodeService {
  send(app: App, mode: Mode, input: Record<string, unknown>): Promise<Record<string, unknown>>;
  verify(app: App, mode: Mode, input: Record<string, unknown>): Record<string, unknown>;
  status(app: App, mode: Mode, id: string): Record<string, unknown>;
  /** Handles a WhatsApp delivery receipt. Returns at once; a resend carries on in the background. */
  receipt(providerId: string, status: Receipt, errorCode: number | null): void;
  resume(app: App, country: unknown): void;
  /** Resolves when no background resend is running. */
  idle(): Promise<void>;
}

export function createCodeService(db: Db, config: Config, channels: Channels, alerts: Alerts, log: (line: string) => void = console.error): CodeService {
  const { limits, fraud } = config;
  const jobs = new Set<Promise<unknown>>();
  /** Failures reported before we had saved the message id they belong to. */
  const early = new Map<string, { code: number | null; at: number }>();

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

  /**
   * When this address was last sent a code on this channel, if the cooldown is still running.
   * A request that fell back also holds the channel it asked for, so repeating it doesn't send again.
   * Failed messages don't count: the person can try again at once.
   */
  function coolingSince(appId: string, channel: ChannelName, address: string, exceptId = ''): number | null {
    if (!limits.cooldownSeconds) return null;
    const now = Date.now();
    const row = db.prepare(`SELECT MAX(COALESCE(sent_at, created_at)) at FROM codes WHERE app_id = ? AND ${channel === 'email' ? 'email' : 'phone'} = ?
      AND mode = 'live' AND created_at > ? AND COALESCE(sent_at, created_at) > ? AND id <> ? AND (channel = ? OR requested = ?)
      AND status <> 'failed' AND COALESCE(delivery, '') <> 'failed'`)
      .get(appId, address, now - DAY, now - limits.cooldownSeconds * 1000, exceptId, channel, channel) as Row;
    return row.at;
  }

  function checkLimits(app: App, first: ChannelName, phone: string | null, email: string | null, ip: string | null) {
    const since = coolingSince(app.id, first, (first === 'email' ? email : phone)!);
    if (since) tooMany('cooldown', 'A code was just sent this way. Wait before asking for another.', since, limits.cooldownSeconds * 1000);
    for (const [column, value] of [['phone', phone], ['email', email]] as const) {
      if (!value) continue;
      const where = `app_id = ? AND ${column} = ?`;
      enforce('recipient_limit', 'Too many codes for this recipient.', where, [app.id, value], limits.recipientPerHour, HOUR);
      enforce('recipient_limit', 'Too many codes for this recipient today.', where, [app.id, value], limits.recipientPerDay, DAY);
    }
    if (ip) enforce('ip_limit', 'Too many codes for this IP address.', 'app_id = ? AND ip = ?', [app.id, ip], limits.ipPerHour, HOUR);
    enforce('app_limit', 'This app reached its hourly sending limit.', 'app_id = ?', [app.id], app.hourlyLimit, HOUR);
  }

  /**
   * SMS fraud sends many codes to one country and never uses them. Only finished codes are judged:
   * used, locked or expired. Codes that could still be typed in are left out, and so are undelivered ones.
   */
  function isPaused(app: App, country: string): boolean {
    const known = db.prepare('SELECT paused_at, resumed_at FROM countries WHERE app_id = ? AND country = ?').get(app.id, country) as Row | undefined;
    if (known?.paused_at) return true;
    if (!fraud.minCodes) return false;
    const now = Date.now();
    const { sent, used } = db.prepare(`SELECT COUNT(*) sent, COALESCE(SUM(status = 'verified'), 0) used FROM codes
      WHERE app_id = ? AND country = ? AND created_at > ? AND mode = 'live' AND channel IN ('whatsapp', 'sms')
      AND (status IN ('verified', 'locked') OR (status = 'sent' AND expires_at <= ?)) AND COALESCE(delivery, '') <> 'failed'`)
      .get(app.id, country, Math.max(now - DAY, known?.resumed_at ?? 0), now) as Row;
    if (sent < fraud.minCodes || used * 100 >= sent * fraud.minUsedPercent) return false;
    db.prepare(`INSERT INTO countries (app_id, country, paused_at, sent, used) VALUES (?,?,?,?,?)
      ON CONFLICT (app_id, country) DO UPDATE SET paused_at = excluded.paused_at, sent = excluded.sent, used = excluded.used`).run(app.id, country, now, sent, used);
    log(`[fraud] ${app.id} paused ${country}: ${used} of ${sent} codes used`);
    alerts.notify(`paused:${app.id}:${country}`, `Codes to ${country} are paused for ${app.name}: only ${used} of the last ${sent} were used, which looks like SMS fraud. If these people are real, resume the country in the dashboard under Apps.`);
    return true;
  }

  /** Tries the channels in order until one accepts the message. The caller has already set the row to "sending". */
  async function deliver(app: App, row: Row, queue: ChannelName[], errors: string[]): Promise<{ channel: ChannelName; expiresAt: number } | null> {
    for (let channel = queue.shift(); channel; channel = queue.shift()) {
      const to: string | null = channel === 'email' ? row.email : row.phone;
      const send = channels[channel];
      if (!send || !to) continue;
      if (channel !== 'email' && isPaused(app, row.country)) { errors.push(`${channel}: country paused`); continue; }
      if (coolingSince(app.id, channel, to, row.id)) { errors.push(`${channel}: used a moment ago`); continue; }
      // Claimed before the await, so a parallel request for this channel sees it.
      db.prepare('UPDATE codes SET channel = ?, sent_at = ?, hash = NULL, provider_id = NULL, delivery = NULL WHERE id = ?').run(channel, Date.now(), row.id);

      // A new code for every attempt. If a "failed" message arrives after all, its code is dead,
      // so a correct code always proves the channel we report as verified.
      const code = generateCode(app.codeLength);
      let providerId: string | null;
      try {
        providerId = await send({ to, code, appName: app.name, minutes: Math.round(app.ttlSeconds / 60), locale: row.locale, domain: app.domain });
      } catch (e) {
        const reason = e instanceof SendError ? e.message : `${channel}: unexpected error`;
        errors.push(reason);
        log(`[send] ${row.id} ${reason}`);
        alerts.record(channel, 'sending', reason);
        continue;
      }
      alerts.record(channel, 'sending', null);
      const expiresAt = Date.now() + app.ttlSeconds * 1000;
      db.prepare("UPDATE codes SET status = 'sent', hash = ?, expires_at = ?, provider_id = ?, remaining = ?, error = ? WHERE id = ?")
        .run(hashCode(config.secret, row.id, code), expiresAt, providerId, JSON.stringify(queue), errors.join('; ') || null, row.id);
      const missed = providerId && early.get(providerId);
      if (missed) { early.delete(providerId!); receipt(providerId!, 'failed', missed.code); }
      return { channel, expiresAt };
    }
    db.prepare("UPDATE codes SET status = 'failed', hash = NULL, error = ? WHERE id = ?").run(errors.join('; '), row.id);
    return null;
  }

  function receipt(providerId: string, status: Receipt, errorCode: number | null): void {
    const row = db.prepare("SELECT * FROM codes WHERE provider_id = ? AND channel = 'whatsapp'").get(providerId) as Row | undefined;
    const now = Date.now();
    if (!row) {
      for (const [key, e] of early) if (now - e.at > 60_000 || early.size >= 1000) early.delete(key);
      if (status === 'failed') early.set(providerId, { code: errorCode, at: now });
      return;
    }
    // Receipts can be repeated or arrive out of order: never go from "read" back to "sent".
    const before = row.delivery ? RECEIPTS[row.delivery as Receipt] : 0;
    if (RECEIPTS[status] <= before) return;
    const reason = status === 'failed' ? `whatsapp: ${errorCode ? `error ${errorCode}` : 'not delivered'}` : null;
    const errors = [row.error, reason].filter(Boolean) as string[];
    db.prepare('UPDATE codes SET delivery = ?, error = ? WHERE id = ?').run(status, errors.join('; ') || null, row.id);
    if (!reason) { if (status !== 'sent') alerts.record('whatsapp', 'delivery', null); return; }
    if (errorCode !== NOT_ON_WHATSAPP) alerts.record('whatsapp', 'delivery', reason);

    const queue = JSON.parse(row.remaining ?? '[]') as ChannelName[];
    if (before >= RECEIPTS.delivered || row.status !== 'sent' || row.expires_at <= now || !queue.length) return;
    // From here the old code is dead. Attempts stay, so a resend gives no extra guesses.
    db.prepare("UPDATE codes SET status = 'sending', hash = NULL, remaining = NULL WHERE id = ?").run(row.id);
    const job: Promise<unknown> = deliver(getApp(db, row.app_id), row, queue, errors)
      .catch((e) => log(`[resend] ${row.id} ${(e as Error).stack}`))
      .finally(() => jobs.delete(job));
    jobs.add(job);
  }

  const find = (app: App, mode: Mode, id: string): Row => {
    const row = db.prepare('SELECT * FROM codes WHERE id = ? AND app_id = ? AND mode = ?').get(id, app.id, mode) as Row | undefined;
    if (!row) throw new ApiError(404, 'not_found', 'No such verification.');
    return row;
  };

  return {
    async send(app, mode, input) {
      const phone = input.phone == null ? null : parsePhone(input.phone);
      const email = input.email == null ? null : parseEmail(input.email);
      if (!phone && !email) throw new ApiError(422, 'missing_recipient', 'Send a phone, an email, or both.');
      const ip = input.ip == null ? null : String(input.ip);
      if (ip && !isIP(ip)) throw new ApiError(422, 'invalid_ip', 'ip must be an IPv4 or IPv6 address.');
      if (input.locale != null && typeof input.locale !== 'string') throw new ApiError(422, 'invalid_locale', 'locale must be text such as "de" or "de-CH".');
      const locale = pickLocale(input.locale ?? '', app.locale);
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
      let usable = order.filter((c) => (mode === 'test' || channels[c]) && (c === 'email' ? email : phone));
      if (!usable.length) throw new ApiError(422, 'no_channel', 'No configured channel can reach this recipient.');
      const country = phone && callingCode(phone);
      if (mode === 'live') {
        if (country && usable.some((c) => c !== 'email') && isPaused(app, country)) usable = usable.filter((c) => c === 'email');
        if (!usable.length) throw new ApiError(422, 'country_paused', 'Codes to that country are paused.');
        checkLimits(app, usable[0]!, phone, email, ip);
      }

      // Recorded before anything is sent, so parallel requests see each other in the limits above.
      const id = `vrf_${randomUUID()}`;
      const now = Date.now();
      db.prepare(`INSERT INTO codes (id, app_id, mode, phone, email, ip, status, created_at, expires_at, locale, country, requested)
        VALUES (?,?,?,?,?,?,'sending',?,?,?,?,?)`).run(id, app.id, mode, phone, email, ip, now, now + app.ttlSeconds * 1000, locale, country, usable[0]!);

      if (mode === 'test') {
        const code = generateCode(app.codeLength);
        const expiresAt = now + app.ttlSeconds * 1000;
        db.prepare("UPDATE codes SET status = 'sent', channel = ?, hash = ? WHERE id = ?").run(usable[0]!, hashCode(config.secret, id, code), id);
        return { id, channel: usable[0], expiresAt: new Date(expiresAt).toISOString(), resendAfter: limits.cooldownSeconds, testCode: code };
      }
      const sent = await deliver(app, { id, phone, email, locale, country }, [...usable], []);
      if (!sent) throw new ApiError(502, 'send_failed', 'The code could not be sent on any channel.');
      return { id, channel: sent.channel, expiresAt: new Date(sent.expiresAt).toISOString(), resendAfter: limits.cooldownSeconds };
    },

    // No awaits in here: reading the attempt count and raising it cannot be interleaved.
    verify(app, mode, input) {
      const { id } = input;
      const code = typeof input.code === 'string' ? input.code.replace(/[\s-]/g, '') : '';
      if (typeof id !== 'string' || !/^\d{6,8}$/.test(code)) throw new ApiError(422, 'invalid_request', 'Send the id from the first call and the code as a string.');
      const row = find(app, mode, id);
      if (row.status === 'sending') throw new ApiError(409, 'resending', 'A new code is on its way.');
      if (row.status === 'failed') throw new ApiError(410, 'not_delivered', 'This code could not be delivered. Ask for a new one.');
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

    status(app, mode, id) {
      const row = find(app, mode, id);
      return {
        id, channel: row.channel, expiresAt: new Date(row.expires_at).toISOString(),
        status: row.status === 'sent' && row.expires_at <= Date.now() ? 'expired' : row.status,
      };
    },

    receipt,

    resume(app, country) {
      // Counting starts again from now, or the same old codes would pause it at once.
      const r = db.prepare('UPDATE countries SET paused_at = NULL, resumed_at = ? WHERE app_id = ? AND country = ? AND paused_at IS NOT NULL').run(Date.now(), app.id, String(country));
      if (!r.changes) throw new ApiError(404, 'not_paused', 'That country is not paused.');
    },

    async idle() { while (jobs.size) await Promise.all(jobs); },
  };
}
