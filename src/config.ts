import { LOCALES, type Locale } from './i18n.ts';
import { fromBase32 } from './totp.ts';

export type ChannelName = 'whatsapp' | 'sms' | 'email';
export const CHANNELS: readonly ChannelName[] = ['whatsapp', 'sms', 'email'];

export interface Config {
  host: string;
  port: number;
  dbPath: string;
  /** Keys the HMAC that protects stored codes. Changing it cancels every pending code. */
  secret: string;
  adminPassword: string;
  /** Key for the optional second login step. */
  totpKey: Buffer | null;
  cookieSecure: boolean;
  trustProxy: boolean;
  retentionDays: number;
  /** Print codes to the terminal instead of sending them. Refused in production. */
  dev: boolean;
  limits: { cooldownSeconds: number; recipientPerHour: number; recipientPerDay: number; ipPerHour: number; maxAttempts: number };
  whatsapp: null | {
    phoneNumberId: string; accessToken: string; template: string; language: string; languages: Partial<Record<Locale, string>>; apiVersion: string;
    appSecret: string; verifyToken: string;
  };
  sms: null
    | { provider: 'twilio'; accountSid: string; authToken: string; from: string }
    | { provider: 'http'; url: string; signingSecret: string };
  email: null | { smtpUrl: string; from: string };
  /** A country is paused when at least `minCodes` finished codes in 24 hours were used less than `minUsedPercent` of the time. 0 turns it off. */
  fraud: { minCodes: number; minUsedPercent: number; rangeMinNumbers: number };
  /** Most to spend on WhatsApp and SMS in 24 hours, in millionths of your currency. 0 is no budget. */
  dailyBudget: number;
  prices: Record<'whatsapp' | 'sms', Prices>;
  /** Warns when an hour has at least `min` messages and `times` the usual number. 0 turns it off. */
  volume: { min: number; times: number };
  alerts: { telegram: null | { botToken: string; chatId: string }; email: string | null };
}

/** Price of one message in millionths, by the start of the number. "" is the price for everywhere else. */
export type Prices = Map<string, number>;

type Env = Record<string, string | undefined>;

export function loadConfig(env: Env): Config {
  const problems: string[] = [];
  const str = (k: string, fallback = '') => env[k]?.trim() || fallback;
  const int = (k: string, fallback: number, min: number, max: number) => {
    const raw = str(k);
    if (!raw) return fallback;
    const n = Number(raw);
    if (!Number.isInteger(n) || n < min || n > max) {
      problems.push(`${k} must be a whole number from ${min} to ${max}.`);
      return fallback;
    }
    return n;
  };
  const bool = (k: string) => ['1', 'true', 'yes', 'on'].includes(str(k).toLowerCase());
  /** All keys set: the channel is on. None set: off. Some set: a mistake worth stopping for. */
  const group = (keys: string[]) => {
    const missing = keys.filter((k) => !str(k));
    if (missing.length === keys.length) return false;
    if (missing.length) problems.push(`${missing.join(', ')} must be set too, or leave ${keys.join(', ')} all empty.`);
    return missing.length === 0;
  };

  const money = (raw: string) => (/^\d{1,7}(\.\d{1,6})?$/.test(raw) ? Math.round(Number(raw) * 1e6) : null);
  const priceList = (k: string): Prices => {
    const prices: Prices = new Map();
    for (const item of str(k).split(',').map((p) => p.trim()).filter(Boolean)) {
      const [, prefix = '', amount = ''] = /^(?:(\+[1-9]\d{0,6}):)?([\d.]+)$/.exec(item) ?? [];
      const price = money(amount);
      if (price === null || prices.has(prefix)) problems.push(`${k}: "${item}" should be one price for everywhere, such as 0.08, or one for a calling code, such as +49:0.07.`);
      else prices.set(prefix, price);
    }
    return prices;
  };

  const secret = str('LATCHCODE_SECRET');
  if (secret.length < 32) problems.push('LATCHCODE_SECRET must be at least 32 characters. Run "npm run setup".');
  const adminPassword = str('ADMIN_PASSWORD');
  if (adminPassword.length < 12) problems.push('ADMIN_PASSWORD must be at least 12 characters. Run "npm run setup".');
  let totpKey: Buffer | null = null;
  if (str('ADMIN_TOTP_SECRET')) {
    try { totpKey = fromBase32(str('ADMIN_TOTP_SECRET')); } catch { /* reported below */ }
    if (!totpKey || totpKey.length < 16) problems.push('ADMIN_TOTP_SECRET is not valid. Create one with "npm run totp".');
  }
  const dev = bool('DEV_MODE');
  const production = env.NODE_ENV === 'production';
  if (dev && production) problems.push('DEV_MODE prints codes to the log, so it cannot be used with NODE_ENV=production.');

  const languages: Partial<Record<Locale, string>> = {};
  for (const pair of str('WHATSAPP_TEMPLATE_LANGUAGES').split(',').map((p) => p.trim()).filter(Boolean)) {
    const [, from, to] = /^([a-z]{2}):([a-z]{2,3}(?:_[A-Z]{2})?)$/.exec(pair) ?? [];
    const locale = LOCALES.find((l) => l === from);
    if (locale && to) languages[locale] = to;
    else problems.push(`WHATSAPP_TEMPLATE_LANGUAGES: "${pair}" should look like de:de or en:en_GB, for one of ${LOCALES.join(', ')}.`);
  }

  let whatsapp: Config['whatsapp'] = null;
  if (group(['WHATSAPP_PHONE_NUMBER_ID', 'WHATSAPP_ACCESS_TOKEN', 'WHATSAPP_TEMPLATE'])) {
    whatsapp = {
      phoneNumberId: str('WHATSAPP_PHONE_NUMBER_ID'), accessToken: str('WHATSAPP_ACCESS_TOKEN'),
      template: str('WHATSAPP_TEMPLATE'), language: str('WHATSAPP_TEMPLATE_LANGUAGE', 'en_US'), languages,
      apiVersion: str('WHATSAPP_API_VERSION', 'v24.0'),
      appSecret: str('WHATSAPP_APP_SECRET'), verifyToken: str('WHATSAPP_VERIFY_TOKEN'),
    };
    if (Boolean(whatsapp.appSecret) !== Boolean(whatsapp.verifyToken)) {
      problems.push('Delivery receipts need both WHATSAPP_APP_SECRET and WHATSAPP_VERIFY_TOKEN.');
    }
  }

  let sms: Config['sms'] = null;
  const twilio = group(['TWILIO_ACCOUNT_SID', 'TWILIO_AUTH_TOKEN', 'TWILIO_FROM']);
  const http = group(['SMS_HTTP_URL', 'SMS_HTTP_SECRET']);
  if (twilio && http) problems.push('Choose one SMS provider: TWILIO_* or SMS_HTTP_*.');
  if (twilio) {
    sms = { provider: 'twilio', accountSid: str('TWILIO_ACCOUNT_SID'), authToken: str('TWILIO_AUTH_TOKEN'), from: str('TWILIO_FROM') };
  } else if (http) {
    sms = { provider: 'http', url: str('SMS_HTTP_URL'), signingSecret: str('SMS_HTTP_SECRET') };
    if (!URL.canParse(sms.url) || !/^https?:$/.test(new URL(sms.url).protocol)) problems.push('SMS_HTTP_URL must be an http(s) address.');
  }

  const email = group(['SMTP_URL', 'EMAIL_FROM']) ? { smtpUrl: str('SMTP_URL'), from: str('EMAIL_FROM') } : null;

  const telegram = group(['ALERT_TELEGRAM_BOT_TOKEN', 'ALERT_TELEGRAM_CHAT_ID'])
    ? { botToken: str('ALERT_TELEGRAM_BOT_TOKEN'), chatId: str('ALERT_TELEGRAM_CHAT_ID') } : null;
  if (telegram && !/^\d+:[\w-]+$/.test(telegram.botToken)) problems.push('ALERT_TELEGRAM_BOT_TOKEN should look like 123456:ABC-DEF.');
  const alertEmail = str('ALERT_EMAIL') || null;
  if (alertEmail && !email) problems.push('ALERT_EMAIL needs SMTP_URL and EMAIL_FROM.');

  const prices = { whatsapp: priceList('WHATSAPP_PRICES'), sms: priceList('SMS_PRICES') };
  const dailyBudget = money(str('DAILY_BUDGET', '0'));
  if (dailyBudget === null) problems.push('DAILY_BUDGET must be an amount such as 20 or 12.50.');
  // Without a price a message would look free, and the budget would never stop it.
  if (dailyBudget) {
    for (const [name, on] of [['whatsapp', whatsapp], ['sms', sms]] as const) {
      if (on && !prices[name].get('')) problems.push(`DAILY_BUDGET needs a price for everywhere in ${name.toUpperCase()}_PRICES, such as 0.08.`);
    }
  }

  const config: Config = {
    host: str('HOST', '127.0.0.1'),
    port: int('PORT', 4600, 0, 65535),
    dbPath: str('DATABASE_PATH', './data/latchcode.db'),
    secret, adminPassword, totpKey, dev,
    cookieSecure: env.COOKIE_SECURE === undefined || env.COOKIE_SECURE === '' ? production : bool('COOKIE_SECURE'),
    trustProxy: bool('TRUST_PROXY'),
    retentionDays: int('RETENTION_DAYS', 7, 1, 365),
    limits: {
      cooldownSeconds: int('COOLDOWN_SECONDS', 60, 0, 3600),
      recipientPerHour: int('RECIPIENT_PER_HOUR', 5, 1, 1000),
      recipientPerDay: int('RECIPIENT_PER_DAY', 10, 1, 1000),
      ipPerHour: int('IP_PER_HOUR', 20, 1, 100000),
      maxAttempts: int('MAX_ATTEMPTS', 5, 1, 10),
    },
    whatsapp, sms, email,
    fraud: { minCodes: int('FRAUD_MIN_CODES', 50, 0, 1_000_000), minUsedPercent: int('FRAUD_MIN_USED_PERCENT', 10, 1, 90), rangeMinNumbers: int('FRAUD_RANGE_MIN_NUMBERS', 10, 0, 10_000) },
    dailyBudget: dailyBudget ?? 0, prices,
    volume: { min: int('VOLUME_ALERT_MIN', 30, 0, 1_000_000), times: int('VOLUME_ALERT_TIMES', 3, 2, 100) },
    alerts: { telegram, email: alertEmail },
  };
  if (problems.length) throw new Error(`Configuration problem:\n  - ${problems.join('\n  - ')}`);
  return config;
}
