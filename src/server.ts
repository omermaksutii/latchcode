import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { Alerts } from './alerts.ts';
import { authenticate, createApp, createKey, deleteApp, getApp, listApps, revokeKey, sha256, updateApp } from './apps.ts';
import type { Channels } from './channels.ts';
import { isReceipt, spentToday, type CodeService } from './codes.ts';
import { CHANNELS, type Config } from './config.ts';
import type { Db } from './db.ts';
import { ApiError } from './errors.ts';
import { mask } from './recipient.ts';
import { checkTotp } from './totp.ts';

const SESSION_MS = 12 * 3_600_000;
const COOKIE = 'latchcode_session';
const MAX_BODY = 32 * 1024;
const MAX_WEBHOOK_BODY = 3 * 1024 * 1024;
type Row = Record<string, any>;

const asset = (file: string, type: string) => ({ body: readFileSync(new URL(`../public/${file}`, import.meta.url)), type });

async function readBody(req: IncomingMessage, max: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > max) throw new ApiError(413, 'too_large', 'The request body is too large.');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function parseObject(raw: Buffer): Record<string, unknown> {
  let value: unknown;
  try { value = JSON.parse(raw.toString('utf8') || '{}'); } catch { throw new ApiError(400, 'invalid_json', 'The body is not valid JSON.'); }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new ApiError(400, 'invalid_json', 'The body must be a JSON object.');
  return value as Record<string, unknown>;
}

async function readJson(req: IncomingMessage) {
  // Also stops a form on another site from posting here with the admin's cookie.
  if (!/^application\/json\b/i.test(req.headers['content-type'] ?? '')) throw new ApiError(415, 'json_required', 'Send Content-Type: application/json.');
  return parseObject(await readBody(req, MAX_BODY));
}

const sameText = (a: string, b: string) => timingSafeEqual(Buffer.from(sha256(a), 'hex'), Buffer.from(sha256(b), 'hex'));

export function createHttpServer({ db, config, channels, codes, alerts, log = console.error }: {
  db: Db; config: Config; channels: Channels; codes: CodeService; alerts: Alerts; log?: (line: string) => void;
}): Server {
  const assets: Record<string, ReturnType<typeof asset>> = {
    '/': asset('index.html', 'text/html; charset=utf-8'),
    '/app.js': asset('app.js', 'text/javascript; charset=utf-8'),
    '/style.css': asset('style.css', 'text/css; charset=utf-8'),
    '/icon.svg': asset('icon.svg', 'image/svg+xml'),
  };
  const loginFailures = new Map<string, { count: number; until: number }>();
  /** Set when a proxy is clearly in front but TRUST_PROXY is off: everyone then shares one login limit. */
  let proxyIgnored = false;

  // Behind one proxy the last X-Forwarded-For entry is the one that proxy wrote; earlier ones can be forged.
  const clientIp = (req: IncomingMessage) =>
    (config.trustProxy && String(req.headers['x-forwarded-for'] ?? '').split(',').at(-1)?.trim()) || req.socket.remoteAddress || 'unknown';

  const sessionToken = (req: IncomingMessage) => new RegExp(`(?:^|;\\s*)${COOKIE}=([\\w-]{43})(?:;|$)`).exec(req.headers.cookie ?? '')?.[1];
  const cookie = (value: string, maxAge: number) =>
    `${COOKIE}=${value}; Path=/admin; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${config.cookieSecure ? '; Secure' : ''}`;

  function requireAdmin(req: IncomingMessage) {
    const token = sessionToken(req);
    if (!token || !db.prepare('SELECT 1 FROM sessions WHERE hash = ? AND expires_at > ?').get(sha256(token), Date.now())) {
      throw new ApiError(401, 'login_required', 'Log in first.');
    }
  }

  function login(req: IncomingMessage, res: ServerResponse, input: Record<string, unknown>) {
    const ip = clientIp(req);
    const now = Date.now();
    for (const [key, f] of loginFailures) if (f.until <= now) loginFailures.delete(key);
    const check = (key: string) => {
      const f = loginFailures.get(key);
      if (f && f.count >= 10) throw new ApiError(429, 'login_limit', 'Too many attempts. Try again later.', { retryAfter: Math.ceil((f.until - now) / 1000) });
    };
    const fail = (key: string) => {
      const f = loginFailures.get(key) ?? { count: 0, until: now + 15 * 60_000 };
      loginFailures.set(key, { ...f, count: f.count + 1 });
      if (f.count + 1 === 10) log(`[login] locked for 15 minutes after 10 wrong tries: ${key}`);
    };
    check(ip);
    if (typeof input.password !== 'string' || !sameText(input.password, config.adminPassword)) {
      fail(ip);
      throw new ApiError(401, 'wrong_password', 'That password is not correct.');
    }
    if (config.totpKey) {
      if (typeof input.code !== 'string' || !input.code) throw new ApiError(401, 'code_required', 'Enter the code from your authenticator app.');
      // Also counted across all addresses. Only someone who knows the password can get here, so strangers can't use it to lock you out.
      check('second step');
      const last = (db.prepare("SELECT value FROM meta WHERE key = 'totp_step'").get() as Row | undefined)?.value ?? 0;
      const step = checkTotp(config.totpKey, input.code.replace(/\s/g, ''), last);
      if (step === null) {
        fail(ip); fail('second step');
        throw new ApiError(401, 'wrong_login_code', 'That code is not correct or was already used.');
      }
      db.prepare("INSERT INTO meta VALUES ('totp_step', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value").run(step);
    }
    loginFailures.delete(ip);
    const token = randomBytes(32).toString('base64url');
    db.prepare('INSERT INTO sessions VALUES (?, ?)').run(sha256(token), now + SESSION_MS);
    res.setHeader('Set-Cookie', cookie(token, SESSION_MS / 1000));
    return { ok: true };
  }

  function overview() {
    const since = Date.now() - 86_400_000;
    const t = db.prepare(`SELECT COUNT(*) requested, COALESCE(SUM(status IN ('sent','verified','locked')),0) sent,
      COALESCE(SUM(status='verified'),0) verified, COALESCE(SUM(status='failed'),0) failed FROM codes WHERE mode='live' AND created_at > ?`).get(since) as Row;
    const byChannel = db.prepare(`SELECT channel, COUNT(*) sent, SUM(status='verified') verified FROM codes
      WHERE mode='live' AND channel IS NOT NULL AND created_at > ? GROUP BY channel`).all(since) as Row[];
    return {
      last24h: t,
      channels: CHANNELS.map((name) => {
        const row = byChannel.find((c) => c.channel === name);
        return { name, ready: Boolean(channels[name]), sent: row?.sent ?? 0, verified: row?.verified ?? 0 };
      }),
      receipts: Boolean(config.whatsapp?.appSecret), dev: config.dev,
      budget: config.dailyBudget ? { limit: config.dailyBudget / 1e6, spent: spentToday(db) / 1e6 } : null,
      alerts: alerts.enabled, twoStep: Boolean(config.totpKey), proxyIgnored,
      paused: db.prepare('SELECT a.name app, c.country, c.sent, c.used FROM countries c JOIN apps a ON a.id = c.app_id WHERE c.paused_at IS NOT NULL ORDER BY c.paused_at').all(),
    };
  }

  function activity() {
    const rows = db.prepare(`SELECT c.*, a.name app FROM codes c JOIN apps a ON a.id = c.app_id ORDER BY c.created_at DESC LIMIT 100`).all() as Row[];
    return rows.map((r) => ({
      id: r.id, app: r.app, mode: r.mode, to: [r.phone, r.email].filter(Boolean).map(mask).join(' / '), channel: r.channel,
      status: r.status === 'sent' && r.expires_at <= Date.now() ? 'expired' : r.status,
      delivery: r.delivery, attempts: r.attempts, error: r.error, createdAt: r.created_at,
    }));
  }

  /** Delivery receipts from Meta. Anything not signed with the app secret is ignored. */
  function whatsappReceipt(req: IncomingMessage, raw: Buffer) {
    const secret = config.whatsapp?.appSecret;
    if (!secret) throw new ApiError(404, 'not_found', 'Not found.');
    const expected = `sha256=${createHmac('sha256', secret).update(raw).digest('hex')}`;
    if (!sameText(String(req.headers['x-hub-signature-256'] ?? ''), expected)) throw new ApiError(401, 'bad_signature', 'Invalid signature.');
    const body = parseObject(raw) as Row;
    for (const entry of Array.isArray(body.entry) ? body.entry : []) {
      for (const change of Array.isArray(entry?.changes) ? entry.changes : []) {
        for (const s of Array.isArray(change?.value?.statuses) ? change.value.statuses : []) {
          const code = s?.errors?.[0]?.code;
          if (typeof s?.id === 'string' && isReceipt(s.status)) codes.receipt(s.id, s.status, Number.isInteger(code) ? code : null);
        }
      }
    }
    return { ok: true };
  }

  async function route(req: IncomingMessage, res: ServerResponse): Promise<unknown> {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const path = url.pathname;
    const key = `${req.method} ${path}`;

    if (req.method === 'GET' && Object.hasOwn(assets, path)) {
      const a = assets[path]!;
      res.writeHead(200, { 'Content-Type': a.type, 'Cache-Control': 'no-cache' }).end(a.body);
      return undefined;
    }
    switch (key) {
      case 'GET /healthz': db.prepare('SELECT 1').get(); return { ok: true };
      case 'POST /v1/codes': { const { app, mode } = authenticate(db, req.headers.authorization); res.statusCode = 201; return codes.send(app, mode, await readJson(req)); }
      case 'POST /v1/codes/verify': { const { app, mode } = authenticate(db, req.headers.authorization); return codes.verify(app, mode, await readJson(req)); }
      case 'GET /webhooks/whatsapp': {
        const token = config.whatsapp?.verifyToken;
        if (!token || url.searchParams.get('hub.mode') !== 'subscribe' || !sameText(url.searchParams.get('hub.verify_token') ?? '', token)) throw new ApiError(403, 'forbidden', 'Forbidden.');
        res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' }).end(url.searchParams.get('hub.challenge') ?? '');
        return undefined;
      }
      case 'POST /webhooks/whatsapp': return whatsappReceipt(req, await readBody(req, MAX_WEBHOOK_BODY));
      case 'POST /admin/login': return login(req, res, await readJson(req));
    }

    const lookup = req.method === 'GET' && /^\/v1\/codes\/(vrf_[\w-]+)$/.exec(path);
    if (lookup) { const { app, mode } = authenticate(db, req.headers.authorization); return codes.status(app, mode, lookup[1]!); }

    if (path.startsWith('/admin/')) {
      requireAdmin(req);
      switch (key) {
        case 'POST /admin/logout': {
          db.prepare('DELETE FROM sessions WHERE hash = ?').run(sha256(sessionToken(req)!));
          res.setHeader('Set-Cookie', cookie('', 0));
          return { ok: true };
        }
        case 'GET /admin/overview': return overview();
        case 'GET /admin/activity': return activity();
        case 'GET /admin/apps': return listApps(db);
        case 'POST /admin/apps': res.statusCode = 201; return createApp(db, await readJson(req));
      }
      const m = /^\/admin\/(apps|keys)\/([\w-]+)(?:\/(keys|send|verify|resume))?$/.exec(path);
      if (m) {
        const [, kind, id, action] = m as unknown as [string, string, string, string | undefined];
        switch (`${req.method} ${kind}/${action ?? ''}`) {
          case 'PATCH apps/': return updateApp(db, id, await readJson(req));
          case 'DELETE apps/': deleteApp(db, id); return { ok: true };
          case 'DELETE keys/': revokeKey(db, id); return { ok: true };
          case 'POST apps/keys': { const input = await readJson(req); res.statusCode = 201; return createKey(db, id, input.mode); }
          case 'POST apps/send': return codes.send(getApp(db, id), 'live', await readJson(req));
          case 'POST apps/resume': codes.resume(getApp(db, id), (await readJson(req)).country); return { ok: true };
          case 'POST apps/verify': return codes.verify(getApp(db, id), 'live', await readJson(req));
        }
      }
    }
    throw new ApiError(404, 'not_found', 'Not found.');
  }

  return createServer({ requestTimeout: 15_000, headersTimeout: 10_000 }, async (req, res) => {
    res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'");
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Cache-Control', 'no-store');
    const json = (status: number, body: unknown) => res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' }).end(JSON.stringify(body));
    if (!config.trustProxy && !proxyIgnored && req.headers['x-forwarded-for']) {
      proxyIgnored = true;
      log('[http] Requests come through a proxy, but TRUST_PROXY is off. Everyone counts as one visitor, so a stranger can lock your dashboard login. If the proxy is yours, set TRUST_PROXY=true.');
    }
    try {
      const body = await route(req, res);
      if (!res.writableEnded) json(res.statusCode, body);
    } catch (e) {
      if (res.headersSent) { res.destroy(); return; }
      const known = e instanceof ApiError ? e : new ApiError(500, 'internal', 'Something went wrong.');
      if (!(e instanceof ApiError)) log(`[http] ${req.method} ${req.url?.split('?')[0]} ${(e as Error).stack}`);
      if (known.status === 413) res.setHeader('Connection', 'close');
      if (known.extra.retryAfter) res.setHeader('Retry-After', String(known.extra.retryAfter));
      json(known.status, { error: { code: known.code, message: known.message, ...known.extra } });
    }
  });
}
