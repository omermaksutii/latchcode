import { createHmac, randomInt, randomUUID, timingSafeEqual } from 'node:crypto';
import { isIP } from 'node:net';
import type { Alerts } from './alerts.ts';
import { getApp, type App, type Mode } from './apps.ts';
import { SendError, smsParts, type Channels, type Message } from './channels.ts';
import type { ChannelName, Config, Prices } from './config.ts';
import type { Db } from './db.ts';
import { ApiError } from './errors.ts';
import { pickLocale } from './i18n.ts';
import { callingCode, numberRange, parseEmail, parsePhone } from './recipient.ts';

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

/** What WhatsApp and SMS cost in the last 24 hours, in millionths. */
export const spentToday = (db: Db): number =>
  (db.prepare('SELECT COALESCE(SUM(cost), 0) spent FROM messages WHERE created_at > ?').get(Date.now() - DAY) as Row).spent;

/** The price for the longest matching start of the number. */
function priceOf(prices: Prices, phone: string): number {
  let best = '';
  for (const prefix of prices.keys()) if (prefix.length > best.length && phone.startsWith(prefix)) best = prefix;
  return prices.get(best) ?? 0;
}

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
  const { limits, fraud, volume, dailyBudget } = config;
  const jobs = new Set<Promise<unknown>>();
  /** Failures reported before we had saved the message id they belong to. */
  const early = new Map<string, { code: number | null; at: number }>();
  const usual = new Map<string, { at: number; perHour: number | null }>();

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
   * A block of 10,000 numbers is judged sooner than a country, and by different numbers instead of codes,
   * so one person asking again and again can't pause it.
   */
  function isPaused(app: App, place: string, kind: 'country' | 'range'): boolean {
    const known = db.prepare('SELECT paused_at, resumed_at FROM countries WHERE app_id = ? AND country = ?').get(app.id, place) as Row | undefined;
    if (known?.paused_at) return true;
    const min = kind === 'country' ? fraud.minCodes : fraud.rangeMinNumbers;
    if (!min || !fraud.minCodes) return false;
    const now = Date.now();
    const counts = kind === 'country'
      ? "COUNT(*) sent, COALESCE(SUM(status = 'verified'), 0) used"
      : "COUNT(DISTINCT phone) sent, COUNT(DISTINCT CASE WHEN status = 'verified' THEN phone END) used";
    const { sent, used } = db.prepare(`SELECT ${counts} FROM codes
      WHERE app_id = ? AND ${kind} = ? AND created_at > ? AND mode = 'live' AND channel IN ('whatsapp', 'sms')
      AND (status IN ('verified', 'locked') OR (status = 'sent' AND expires_at <= ?)) AND COALESCE(delivery, '') <> 'failed'`)
      .get(app.id, place, Math.max(now - DAY, known?.resumed_at ?? 0), now) as Row;
    if (sent < min || used * 100 >= sent * fraud.minUsedPercent) return false;
    db.prepare(`INSERT INTO countries (app_id, country, paused_at, sent, used) VALUES (?,?,?,?,?)
      ON CONFLICT (app_id, country) DO UPDATE SET paused_at = excluded.paused_at, sent = excluded.sent, used = excluded.used`).run(app.id, place, now, sent, used);
    log(`[fraud] ${app.id} paused ${place}: ${used} of ${sent} used`);
    const what = kind === 'country' ? `Codes to ${place}` : `Codes to numbers starting with ${place}`;
    alerts.notify(`paused:${app.id}:${place}`, `${what} are paused for ${app.name}: only ${used} of the last ${sent} ${kind === 'country' ? '' : 'numbers '}were used, which looks like SMS fraud. If these people are real, resume it in the dashboard under Apps.`);
    return true;
  }

  /** Why this phone can't be sent a WhatsApp or SMS message now, or null. */
  function refusal(app: App, phone: string, cost: number): ApiError | null {
    const country = callingCode(phone), range = numberRange(phone);
    if (isPaused(app, country, 'country') || (range && isPaused(app, range, 'range'))) {
      return new ApiError(422, 'country_paused', 'Codes to that country or number range are paused.');
    }
    const now = Date.now();
    const wait = (at: number, windowMs: number) => ({ retryAfter: Math.max(1, Math.ceil((at + windowMs - now) / 1000)) });
    if (app.countryHourlyLimit) {
      const full = db.prepare('SELECT created_at FROM messages WHERE app_id = ? AND country = ? AND created_at > ? ORDER BY created_at DESC LIMIT 1 OFFSET ?')
        .get(app.id, country, now - HOUR, app.countryHourlyLimit - 1) as Row | undefined;
      if (full) {
        alerts.notify(`country:${app.id}:${country}`, `${app.name} reached its limit of ${app.countryHourlyLimit} messages an hour to ${country}.`);
        return new ApiError(429, 'country_limit', 'Too many codes to that country.', wait(full.created_at, HOUR));
      }
    }
    if (dailyBudget && spentToday(db) + cost > dailyBudget) {
      alerts.notify('budget:reached', `The daily budget of ${dailyBudget / 1e6} is used up. WhatsApp and SMS are off until older messages are 24 hours old. Email still works.`);
      const oldest = db.prepare('SELECT MIN(created_at) at FROM messages WHERE created_at > ? AND cost > 0').get(now - DAY) as Row;
      return new ApiError(429, 'budget_reached', 'The daily budget for messages is used up.', wait(oldest.at ?? now, DAY));
    }
    return null;
  }

  /** Counts a message before it is sent, so requests that arrive together can't all fit in the last bit of budget. */
  function reserve(app: App, phone: string, cost: number): number {
    if (dailyBudget) {
      const spent = spentToday(db), half = dailyBudget / 2;
      if (spent < half && spent + cost >= half) alerts.notify('budget:half', `Half of the daily budget of ${dailyBudget / 1e6} is used.`);
    }
    const { lastInsertRowid } = db.prepare('INSERT INTO messages (app_id, country, cost, created_at) VALUES (?,?,?,?)').run(app.id, callingCode(phone), cost, Date.now());
    watchVolume(app);
    return Number(lastInsertRowid);
  }
  const release = (messageId: number | null) => { if (messageId) db.prepare('DELETE FROM messages WHERE id = ?').run(messageId); };

  /** Tells the owner when the last hour is far busier than the same hour of the past week. */
  function watchVolume(app: App) {
    if (!volume.min) return;
    const now = Date.now();
    const { n } = db.prepare('SELECT COUNT(*) n FROM messages WHERE app_id = ? AND created_at > ?').get(app.id, now - HOUR) as Row;
    if (n < volume.min) return;
    let known = usual.get(app.id);
    if (!known || now - known.at > 600_000) {
      const { value: since } = db.prepare("SELECT value FROM meta WHERE key = 'messages_since'").get() as Row;
      const days = Math.min(7, Math.floor((now - HOUR - Math.max(since, app.createdAt)) / DAY));
      const past = days > 0 ? db.prepare('SELECT COUNT(*) n FROM messages WHERE app_id = ? AND created_at > ? AND created_at <= ? AND (? - created_at) % ? < ?')
        .get(app.id, now - days * DAY - HOUR, now - DAY, now, DAY, HOUR) as Row : null;
      known = { at: now, perHour: past && past.n / days };
      usual.set(app.id, known);
    }
    // On the first day there is nothing to compare with.
    if (known.perHour === null || n < known.perHour * volume.times) return;
    alerts.notify(`volume:${app.id}`, `${app.name} sent ${n} WhatsApp and SMS messages in the last hour. At this time of day it is usually about ${Math.round(known.perHour)}.`);
  }

  const costOf = (channel: 'whatsapp' | 'sms', m: Message) => priceOf(config.prices[channel], m.to) * (channel === 'sms' ? smsParts(m) : 1);

  /** Tries the channels in order until one accepts the message. The caller has already set the row to "sending". */
  async function deliver(app: App, row: Row, queue: ChannelName[], errors: string[]): Promise<{ channel: ChannelName; expiresAt: number } | null> {
    // Codes that were replaced, so a late message isn't counted as a wrong guess.
    const old: string[] = [...JSON.parse(row.old_hashes ?? '[]'), ...(row.hash ? [row.hash] : [])];
    for (let channel = queue.shift(); channel; channel = queue.shift()) {
      const to: string | null = channel === 'email' ? row.email : row.phone;
      const send = channels[channel];
      if (!send || !to) continue;
      if (coolingSince(app.id, channel, to, row.id)) { errors.push(`${channel}: used a moment ago`); continue; }
      const message: Message = { to, code: generateCode(app.codeLength), appName: app.name, minutes: Math.round(app.ttlSeconds / 60), locale: row.locale, domain: app.domain };
      let messageId: number | null = null;
      if (channel !== 'email') {
        const cost = costOf(channel, message);
        const no = refusal(app, to, cost);
        if (no) { errors.push(`${channel}: ${no.code.replace('_', ' ')}`); continue; }
        messageId = reserve(app, to, cost);
      }
      // Claimed before the await, so a parallel request for this channel sees it.
      db.prepare('UPDATE codes SET channel = ?, sent_at = ?, hash = NULL, provider_id = NULL, delivery = NULL, message_id = ? WHERE id = ?').run(channel, Date.now(), messageId, row.id);

      // A new code for every attempt. If a "failed" message arrives after all, its code is dead,
      // so a correct code always proves the channel we report as verified.
      const hash = hashCode(config.secret, row.id, message.code);
      let providerId: string | null;
      try {
        providerId = await send(message);
      } catch (e) {
        const reason = e instanceof SendError ? e.message : `${channel}: unexpected error`;
        errors.push(reason);
        if (e instanceof SendError && e.refused) release(messageId);
        else old.push(hash);
        log(`[send] ${row.id} ${reason}`);
        alerts.record(channel, 'sending', reason);
        continue;
      }
      alerts.record(channel, 'sending', null);
      const expiresAt = Date.now() + app.ttlSeconds * 1000;
      db.prepare("UPDATE codes SET status = 'sent', hash = ?, expires_at = ?, provider_id = ?, remaining = ?, old_hashes = ?, error = ? WHERE id = ?")
        .run(hash, expiresAt, providerId, JSON.stringify(queue), JSON.stringify(old), errors.join('; ') || null, row.id);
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
    release(row.message_id);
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
      // A phone that can't be used still leaves email, so someone with a foreign number isn't locked out.
      const keepEmail = (reason: ApiError | null) => {
        if (reason) usable = usable.filter((c) => c === 'email');
        if (!usable.length) throw reason!;
      };
      if (phone && app.allowedPrefixes.length && !app.allowedPrefixes.some((p) => phone.startsWith(p))) {
        keepEmail(new ApiError(422, 'country_not_allowed', 'This app does not send codes to that country.'));
      }
      if (mode === 'live') {
        const sample: Message = { to: phone ?? '', code: '0'.repeat(app.codeLength), appName: app.name, minutes: Math.round(app.ttlSeconds / 60), locale, domain: app.domain };
        const paid = usable.filter((c) => c !== 'email');
        // The cheapest channel decides: if that fits the budget, sending is still possible.
        if (phone && paid.length) keepEmail(refusal(app, phone, Math.min(...paid.map((c) => costOf(c, sample)))));
        checkLimits(app, usable[0]!, phone, email, ip);
      }

      // Recorded before anything is sent, so parallel requests see each other in the limits above.
      const id = `vrf_${randomUUID()}`;
      const now = Date.now();
      db.prepare(`INSERT INTO codes (id, app_id, mode, phone, email, ip, status, created_at, expires_at, locale, country, range, requested)
        VALUES (?,?,?,?,?,?,'sending',?,?,?,?,?,?)`).run(id, app.id, mode, phone, email, ip, now, now + app.ttlSeconds * 1000, locale, phone && callingCode(phone), phone && numberRange(phone), usable[0]!);

      if (mode === 'test') {
        const code = generateCode(app.codeLength);
        const expiresAt = now + app.ttlSeconds * 1000;
        db.prepare("UPDATE codes SET status = 'sent', channel = ?, hash = ? WHERE id = ?").run(usable[0]!, hashCode(config.secret, id, code), id);
        return { id, channel: usable[0], expiresAt: new Date(expiresAt).toISOString(), resendAfter: limits.cooldownSeconds, testCode: code };
      }
      const sent = await deliver(app, { id, phone, email, locale }, [...usable], []);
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

      const typed = Buffer.from(hashCode(config.secret, id, code), 'hex');
      const same = (hash: string) => timingSafeEqual(Buffer.from(hash, 'hex'), typed);
      const match = same(row.hash);
      // Both messages can arrive. Typing the older one is not a guess, and it still doesn't log anyone in.
      if (!match && (JSON.parse(row.old_hashes ?? '[]') as string[]).some(same)) {
        throw new ApiError(400, 'code_replaced', 'That code was replaced by a newer one. Check your latest message.', { attemptsLeft: limits.maxAttempts - row.attempts });
      }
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
