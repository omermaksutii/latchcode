export type ChannelName = 'whatsapp' | 'sms' | 'email';
export const CHANNELS: readonly ChannelName[] = ['whatsapp', 'sms', 'email'];

export interface Config {
  host: string;
  port: number;
  dbPath: string;
  /** Keys the HMAC that protects stored codes. Changing it cancels every pending code. */
  secret: string;
  adminPassword: string;
  cookieSecure: boolean;
  trustProxy: boolean;
  retentionDays: number;
  /** Print codes to the terminal instead of sending them. Refused in production. */
  dev: boolean;
  limits: { cooldownSeconds: number; recipientPerHour: number; recipientPerDay: number; ipPerHour: number; maxAttempts: number };
  whatsapp: null | {
    phoneNumberId: string; accessToken: string; template: string; language: string; apiVersion: string;
    appSecret: string; verifyToken: string;
  };
  sms: null
    | { provider: 'twilio'; accountSid: string; authToken: string; from: string }
    | { provider: 'http'; url: string; signingSecret: string };
  email: null | { smtpUrl: string; from: string };
}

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

  const secret = str('LATCHCODE_SECRET');
  if (secret.length < 32) problems.push('LATCHCODE_SECRET must be at least 32 characters. Run "npm run setup".');
  const adminPassword = str('ADMIN_PASSWORD');
  if (adminPassword.length < 12) problems.push('ADMIN_PASSWORD must be at least 12 characters. Run "npm run setup".');
  const dev = bool('DEV_MODE');
  const production = env.NODE_ENV === 'production';
  if (dev && production) problems.push('DEV_MODE prints codes to the log, so it cannot be used with NODE_ENV=production.');

  let whatsapp: Config['whatsapp'] = null;
  if (group(['WHATSAPP_PHONE_NUMBER_ID', 'WHATSAPP_ACCESS_TOKEN', 'WHATSAPP_TEMPLATE'])) {
    whatsapp = {
      phoneNumberId: str('WHATSAPP_PHONE_NUMBER_ID'), accessToken: str('WHATSAPP_ACCESS_TOKEN'),
      template: str('WHATSAPP_TEMPLATE'), language: str('WHATSAPP_TEMPLATE_LANGUAGE', 'en_US'),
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

  const config: Config = {
    host: str('HOST', '127.0.0.1'),
    port: int('PORT', 4600, 0, 65535),
    dbPath: str('DATABASE_PATH', './data/latchcode.db'),
    secret, adminPassword, dev,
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
  };
  if (problems.length) throw new Error(`Configuration problem:\n  - ${problems.join('\n  - ')}`);
  return config;
}
