import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer as createTcpServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, test } from 'node:test';
import { createApp, createKey } from '../src/apps.ts';
import { createAlerts } from '../src/alerts.ts';
import { createCodeService } from '../src/codes.ts';
import { createChannels, SendError, smsParts, type Channels, type Message } from '../src/channels.ts';
import { loadConfig, type Config } from '../src/config.ts';
import { openDb, purge } from '../src/db.ts';
import { callingCode, mask, numberRange, parseEmail, parsePhone } from '../src/recipient.ts';
import { LOCALES } from '../src/i18n.ts';
import { createHttpServer } from '../src/server.ts';
import { checkTotp, fromBase32, toBase32, totp } from '../src/totp.ts';

const BASE = { LATCHCODE_SECRET: 's'.repeat(32), ADMIN_PASSWORD: 'correct horse battery' };
const META = { WHATSAPP_PHONE_NUMBER_ID: '123', WHATSAPP_ACCESS_TOKEN: 'tok', WHATSAPP_TEMPLATE: 'login', WHATSAPP_APP_SECRET: 'appsecret', WHATSAPP_VERIFY_TOKEN: 'verify-me' };
const PHONE = '+38970123456';
const cleanups: (() => void)[] = [];
after(() => cleanups.forEach((f) => f()));

async function start(opts: { env?: Record<string, string>; app?: Record<string, unknown>; channels?: Channels } = {}) {
  const config: Config = loadConfig({ ...BASE, ...opts.env });
  const db = openDb(':memory:');
  const sent: (Message & { channel: string })[] = [];
  const fake = (channel: string) => async (m: Message) => { sent.push({ ...m, channel }); return `${channel}-${sent.length}`; };
  const channels = opts.channels ?? { whatsapp: fake('whatsapp'), sms: fake('sms'), email: fake('email') };
  const logs: string[] = [];
  const log = (l: string) => { logs.push(l); };
  const notices: string[] = [];
  const fetcher = (async (_url: string, init: RequestInit) => { notices.push(JSON.parse(init.body as string).text); return Response.json({ ok: true }); }) as unknown as typeof fetch;
  const alerts = createAlerts(config, { fetcher, log });
  const codes = createCodeService(db, config, channels, alerts, log);
  const server = createHttpServer({ db, config, channels, codes, alerts, log });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  cleanups.push(() => { server.closeAllConnections(); server.close(); db.close(); });
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const app = createApp(db, { name: 'Acme', ...opts.app });
  const live = createKey(db, app.id, 'live').key;
  const testKey = createKey(db, app.id, 'test').key;
  const call = async (path: string, body?: unknown, o: { key?: string; method?: string; headers?: Record<string, string> } = {}) => {
    const res = await fetch(url + path, {
      method: o.method ?? (body === undefined ? 'GET' : 'POST'),
      headers: { ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), Authorization: `Bearer ${o.key ?? live}`, ...o.headers },
      ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
    });
    const text = await res.text();
    return { status: res.status, headers: res.headers, text, body: (text.startsWith('{') || text.startsWith('[') ? JSON.parse(text) : {}) as any };
  };
  return { db, sent, logs, notices, codes, url, app, live, testKey, call };
}
const wrong = (code: string) => (code === '000000' ? '111111' : '000000');

test('sends a code and verifies it once', async () => {
  const t = await start();
  const s = await t.call('/v1/codes', { phone: '+389 70 123-456' });
  assert.equal(s.status, 201);
  assert.equal(s.body.channel, 'whatsapp');
  assert.equal(s.body.testCode, undefined);
  assert.match(t.sent[0]!.code, /^\d{6}$/);
  const ok = await t.call('/v1/codes/verify', { id: s.body.id, code: t.sent[0]!.code });
  assert.deepEqual(ok.body, { verified: true, id: s.body.id, channel: 'whatsapp', phone: PHONE });
  assert.equal((await t.call('/v1/codes/verify', { id: s.body.id, code: t.sent[0]!.code })).body.error.code, 'already_used');
});

test('the code is never stored or logged in readable form', async () => {
  const t = await start();
  await t.call('/v1/codes', { phone: PHONE });
  assert.ok(!JSON.stringify(t.db.prepare('SELECT hash, error, provider_id FROM codes').all()).includes(t.sent[0]!.code));
  assert.ok(!JSON.stringify(t.db.prepare('SELECT * FROM api_keys').all()).includes(t.live));
});

test('locks after too many wrong codes, even for the right one', async () => {
  const t = await start();
  const { id } = (await t.call('/v1/codes', { phone: PHONE })).body;
  const code = t.sent[0]!.code;
  for (const left of [4, 3, 2, 1]) assert.equal((await t.call('/v1/codes/verify', { id, code: wrong(code) })).body.error.attemptsLeft, left);
  assert.equal((await t.call('/v1/codes/verify', { id, code: wrong(code) })).body.error.code, 'locked');
  assert.equal((await t.call('/v1/codes/verify', { id, code })).body.error.code, 'locked');
});

test('parallel guesses cannot get past the attempt limit', async () => {
  const t = await start();
  const { id } = (await t.call('/v1/codes', { phone: PHONE })).body;
  const rs = await Promise.all(Array.from({ length: 30 }, () => t.call('/v1/codes/verify', { id, code: wrong(t.sent[0]!.code) })));
  assert.equal(rs.filter((r) => r.body.error.code === 'wrong_code').length, 4);
});

test('expired codes are refused', async () => {
  const t = await start();
  const { id } = (await t.call('/v1/codes', { phone: PHONE })).body;
  t.db.prepare('UPDATE codes SET expires_at = ?').run(Date.now() - 1);
  assert.equal((await t.call('/v1/codes/verify', { id, code: t.sent[0]!.code })).status, 410);
});

test('falls back to the next channel with a new code, and reports only what was proven', async () => {
  let first = '', second = '';
  const t = await start({ channels: {
    whatsapp: async (m) => { first = m.code; throw new SendError('whatsapp: timed out'); },
    email: async (m) => { second = m.code; return null; },
  } });
  const s = await t.call('/v1/codes', { phone: PHONE, email: 'Ana@Example.com' });
  assert.equal(s.body.channel, 'email');
  if (first !== second) assert.equal((await t.call('/v1/codes/verify', { id: s.body.id, code: first })).body.error.code, 'code_replaced');
  const ok = (await t.call('/v1/codes/verify', { id: s.body.id, code: second })).body;
  assert.equal(ok.email, 'ana@example.com');
  assert.equal(ok.phone, undefined);
});

test('a total failure hides provider details and allows an immediate retry', async () => {
  const t = await start({ channels: { sms: async () => { throw new SendError('twilio: HTTP 401'); } } });
  for (let i = 0; i < 2; i++) {
    const r = await t.call('/v1/codes', { phone: PHONE });
    assert.equal(r.status, 502);
    assert.ok(!r.text.includes('twilio'));
  }
});

test('cooldown, also when requests arrive together', async () => {
  const t = await start();
  const rs = await Promise.all(Array.from({ length: 8 }, () => t.call('/v1/codes', { phone: PHONE })));
  assert.equal(rs.filter((r) => r.status === 201).length, 1);
  const limited = rs.find((r) => r.status === 429)!;
  assert.equal(limited.body.error.code, 'cooldown');
  assert.ok(Number(limited.headers.get('retry-after')) > 0);
  assert.equal(t.sent.length, 1);
});

test('recipient, IP and app limits', async () => {
  const t = await start({ env: { COOLDOWN_SECONDS: '0', RECIPIENT_PER_HOUR: '2', IP_PER_HOUR: '3' }, app: { hourlyLimit: 5 } });
  const send = async (phone: string, ip?: string) => { const r = await t.call('/v1/codes', { phone, ip }); return r.body.error?.code ?? r.status; };
  assert.equal(await send('+38970000001', '203.0.113.1'), 201);
  assert.equal(await send('+38970000001', '203.0.113.1'), 201);
  assert.equal(await send('+38970000001', '203.0.113.1'), 'recipient_limit');
  assert.equal(await send('+38970000002', '203.0.113.1'), 201);
  assert.equal(await send('+38970000003', '203.0.113.1'), 'ip_limit');
  assert.equal(await send('+38970000003'), 201);
  assert.equal(await send('+38970000004'), 201);
  assert.equal(await send('+38970000005'), 'app_limit');
});

test('only sends to allowed countries and allowed channels', async () => {
  const t = await start({ app: { allowedPrefixes: ['+389'], channels: ['sms'] } });
  assert.equal((await t.call('/v1/codes', { phone: '+4915112345678' })).body.error.code, 'country_not_allowed');
  assert.equal((await t.call('/v1/codes', { phone: PHONE, channels: ['whatsapp'] })).body.error.code, 'invalid_channels');
  assert.equal((await t.call('/v1/codes', { email: 'a@example.com' })).body.error.code, 'no_channel');
  assert.equal((await t.call('/v1/codes', { phone: PHONE })).body.channel, 'sms');
});

test('test keys send nothing and stay apart from live codes', async () => {
  const t = await start();
  const s = (await t.call('/v1/codes', { phone: PHONE }, { key: t.testKey })).body;
  assert.match(s.testCode, /^\d{6}$/);
  assert.equal(t.sent.length, 0);
  assert.equal((await t.call('/v1/codes/verify', { id: s.id, code: s.testCode })).status, 404);
  assert.equal((await t.call('/v1/codes/verify', { id: s.id, code: s.testCode }, { key: t.testKey })).body.verified, true);
});

test('one app cannot verify another app\'s code', async () => {
  const t = await start();
  const other = createKey(t.db, createApp(t.db, { name: 'Other' }).id, 'live').key;
  const { id } = (await t.call('/v1/codes', { phone: PHONE })).body;
  assert.equal((await t.call('/v1/codes/verify', { id, code: t.sent[0]!.code }, { key: other })).status, 404);
});

test('bad requests get clear errors', async () => {
  const t = await start();
  const code = async (...a: Parameters<typeof t.call>) => (await t.call(...a)).body.error.code;
  assert.equal(await code('/v1/codes', { phone: PHONE }, { key: 'nope' }), 'unauthorized');
  assert.equal(await code('/v1/codes', { phone: '070123456' }), 'invalid_phone');
  assert.equal(await code('/v1/codes', {}), 'missing_recipient');
  assert.equal(await code('/v1/codes', '{oops'), 'invalid_json');
  assert.equal(await code('/v1/codes', '[]'), 'invalid_json');
  assert.equal(await code('/v1/codes', { phone: PHONE, ip: 'x' }), 'invalid_ip');
  assert.equal(await code('/v1/codes', JSON.stringify({ phone: 'x'.repeat(40_000) })), 'too_large');
  assert.equal(await code('/v1/codes/verify', { id: 'x', code: 123456 }), 'invalid_request');
  assert.equal((await t.call('/nope')).status, 404);
  assert.equal((await t.call('/constructor')).status, 404);
});

test('admin: login, sessions, apps and keys', async () => {
  const t = await start();
  assert.equal((await t.call('/admin/overview')).status, 401);
  assert.equal((await t.call('/admin/login', { password: 'nope' })).status, 401);
  const form = await fetch(`${t.url}/admin/login`, { method: 'POST', body: new URLSearchParams({ password: BASE.ADMIN_PASSWORD }) });
  assert.equal(form.status, 415);
  const login = await t.call('/admin/login', { password: BASE.ADMIN_PASSWORD });
  const set = login.headers.get('set-cookie')!;
  assert.match(set, /HttpOnly; SameSite=Strict/);
  const headers = { Cookie: set.split(';')[0]! };
  const made = (await t.call('/admin/apps', { name: 'Shop', channels: ['email'] }, { headers })).body;
  const { key, id } = (await t.call(`/admin/apps/${made.id}/keys`, { mode: 'live' }, { headers })).body;
  const list = await t.call('/admin/apps', undefined, { headers });
  assert.ok(!list.text.includes(key));
  assert.equal((await t.call('/v1/codes', { email: 'a@example.com' }, { key })).status, 201);
  assert.ok(!(await t.call('/admin/activity', undefined, { headers })).text.includes('a@example.com'.slice(0, 2)));
  assert.equal((await t.call(`/admin/apps/${made.id}`, { codeLength: 4 }, { headers, method: 'PATCH' })).status, 422);
  assert.equal((await t.call(`/admin/apps/${made.id}`, { codeLength: 8 }, { headers, method: 'PATCH' })).body.codeLength, 8);
  assert.equal((await t.call(`/admin/keys/${id}`, undefined, { headers, method: 'DELETE' })).status, 200);
  assert.equal((await t.call('/v1/codes', { email: 'b@example.com' }, { key })).status, 401);
  assert.equal((await t.call(`/admin/apps/${made.id}`, undefined, { headers, method: 'DELETE' })).status, 200);
  await t.call('/admin/logout', {}, { headers });
  assert.equal((await t.call('/admin/overview', undefined, { headers })).status, 401);
});

test('admin login locks after ten wrong passwords', async () => {
  const t = await start();
  for (let i = 0; i < 10; i++) await t.call('/admin/login', { password: 'nope' });
  assert.equal((await t.call('/admin/login', { password: BASE.ADMIN_PASSWORD })).status, 429);
});

test('WhatsApp receipts need a valid signature and never go backwards', async () => {
  const t = await start({ env: META });
  await t.call('/v1/codes', { phone: PHONE });
  const post = (status: string, secret = 'appsecret') => {
    const body = JSON.stringify({ entry: [{ changes: [{ value: { statuses: [{ id: 'whatsapp-1', status }] } }] }] });
    return t.call('/webhooks/whatsapp', body, { headers: { 'X-Hub-Signature-256': `sha256=${createHmac('sha256', secret).update(body).digest('hex')}` } });
  };
  const delivery = () => (t.db.prepare('SELECT delivery FROM codes').get() as any).delivery;
  assert.equal((await post('read', 'forged')).status, 401);
  assert.equal(delivery(), null);
  await post('read'); await post('delivered');
  assert.equal(delivery(), 'read');
  assert.equal((await t.call('/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=verify-me&hub.challenge=42')).text, '42');
  assert.equal((await t.call('/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=no&hub.challenge=42')).status, 403);
});

test('provider requests have the right shape, and errors never leak the reply', async () => {
  const calls: { url: string; init: RequestInit }[] = [];
  let reply = () => Response.json({ messages: [{ id: 'wamid.1' }], sid: 'SM1' });
  const fetcher = (async (url: string, init: RequestInit) => { calls.push({ url, init }); return reply(); }) as unknown as typeof fetch;
  const m = { to: PHONE, code: '012345', appName: 'Acme', minutes: 5, locale: 'en' as const, domain: null };
  const meta = createChannels(loadConfig({ ...BASE, ...META }), fetcher);
  assert.equal(await meta.whatsapp!(m), 'wamid.1');
  assert.equal(calls[0]!.url, 'https://graph.facebook.com/v24.0/123/messages');
  const sent = JSON.parse(calls[0]!.init.body as string);
  assert.equal(sent.to, '38970123456');
  assert.deepEqual(sent.template.components.map((c: any) => c.parameters[0].text), ['012345', '012345']);

  const twilio = createChannels(loadConfig({ ...BASE, TWILIO_ACCOUNT_SID: 'AC1', TWILIO_AUTH_TOKEN: 'x', TWILIO_FROM: '+15550001111' }), fetcher);
  assert.equal(await twilio.sms!(m), 'SM1');
  assert.equal((calls[1]!.init.body as URLSearchParams).get('To'), PHONE);

  const gateway = createChannels(loadConfig({ ...BASE, SMS_HTTP_URL: 'https://sms.example/send', SMS_HTTP_SECRET: 'k' }), fetcher);
  await gateway.sms!(m);
  const h = calls[2]!.init.headers as Record<string, string>;
  assert.equal(h['X-Latchcode-Signature'], `sha256=${createHmac('sha256', 'k').update(`${h['X-Latchcode-Timestamp']}.${calls[2]!.init.body}`).digest('hex')}`);

  reply = () => Response.json({ error: { code: 131026, message: 'secret 012345' } }, { status: 400 });
  await assert.rejects(meta.whatsapp!(m), { message: 'whatsapp: HTTP 400, error 131026' });
});

test('email goes out over SMTP with the app name escaped', async () => {
  let received = '';
  const smtp = createTcpServer((socket) => {
    let inData = false;
    socket.write('220 test\r\n');
    socket.on('data', (chunk) => {
      const text = chunk.toString();
      if (inData) { received += text; if (received.endsWith('\r\n.\r\n')) { inData = false; socket.write('250 queued\r\n'); } return; }
      if (/^DATA/i.test(text)) { inData = true; socket.write('354 go\r\n'); return; }
      socket.write(/^QUIT/i.test(text) ? '221 bye\r\n' : '250 ok\r\n');
    });
    socket.on('error', () => {});
  });
  await new Promise<void>((r) => smtp.listen(0, '127.0.0.1', r));
  const url = `smtp://127.0.0.1:${(smtp.address() as AddressInfo).port}`;
  const { email } = createChannels(loadConfig({ ...BASE, SMTP_URL: url, EMAIL_FROM: 'Acme <codes@example.com>' }));
  const m = { to: 'ana@example.com', code: '012345', appName: 'A<b>', minutes: 5, locale: 'en' as const, domain: null };
  assert.ok(await email!(m));
  assert.match(received, /^To: ana@example\.com/m);
  assert.match(received, /^Subject: 012345 is your A<b> code/m);
  assert.ok(received.includes('Your A&#60;b&#62; code is:'));
  await new Promise((r) => smtp.close(r));
  await assert.rejects(email!(m), /^Error: smtp: E[A-Z]+/);
});

test('configuration mistakes stop the server', () => {
  const fails = (env: Record<string, string>, re: RegExp) => assert.throws(() => loadConfig(env), re);
  fails({}, /LATCHCODE_SECRET[\s\S]*ADMIN_PASSWORD/);
  fails({ ...BASE, WHATSAPP_ACCESS_TOKEN: 'x' }, /WHATSAPP_PHONE_NUMBER_ID, WHATSAPP_TEMPLATE must be set/);
  fails({ ...BASE, DEV_MODE: 'true', NODE_ENV: 'production' }, /DEV_MODE/);
  fails({ ...BASE, PORT: 'abc' }, /PORT/);
  assert.equal(loadConfig({ ...BASE, NODE_ENV: 'production' }).cookieSecure, true);
});

test('recipients: strict parsing, masking and removal', async () => {
  assert.equal(parsePhone('+1 (555) 000-1111'), '+15550001111');
  for (const bad of ['5550001111', '+0123456789', '+12', '++15550001111', 5, '+1555abc0000']) assert.throws(() => parsePhone(bad));
  for (const bad of ['a@b', 'a b@c.com', 'a@b.com\nBcc: x@y.com', '@b.com']) assert.throws(() => parseEmail(bad));
  assert.equal(mask(PHONE), '+389•••56');
  const t = await start();
  await t.call('/v1/codes', { phone: PHONE });
  purge(t.db, 7);
  assert.equal(t.db.prepare('SELECT COUNT(*) n FROM codes').get()!.n, 1);
  purge(t.db, 7, Date.now() + 8 * 86_400_000);
  assert.equal(t.db.prepare('SELECT COUNT(*) n FROM codes').get()!.n, 0);
});

// ── 0.2 ──

const TELEGRAM = { ALERT_TELEGRAM_BOT_TOKEN: '1:abc', ALERT_TELEGRAM_CHAT_ID: '42' };
/** Posts a signed receipt the way Meta does. */
const receipt = (t: Awaited<ReturnType<typeof start>>, id: string, status: string, code?: number) => {
  const body = JSON.stringify({ entry: [{ changes: [{ value: { statuses: [{ id, status, ...(code ? { errors: [{ code }] } : {}) }] } }] }] });
  return t.call('/webhooks/whatsapp', body, { headers: { 'X-Hub-Signature-256': `sha256=${createHmac('sha256', 'appsecret').update(body).digest('hex')}` } });
};

test('a failed receipt sends a new code on the next channel, under the same id', async () => {
  const t = await start({ env: META });
  const { id } = (await t.call('/v1/codes', { phone: PHONE })).body;
  const old = t.sent[0]!.code;
  await t.call('/v1/codes/verify', { id, code: wrong(old) });
  await receipt(t, 'whatsapp-1', 'failed', 131026);
  await receipt(t, 'whatsapp-1', 'failed', 131026);
  await t.codes.idle();
  assert.deepEqual(t.sent.map((m) => m.channel), ['whatsapp', 'sms']);
  assert.deepEqual([(await t.call(`/v1/codes/${id}`)).body].map((s) => [s.channel, s.status]), [['sms', 'sent']]);
  if (old !== t.sent[1]!.code) {
    for (let i = 0; i < 8; i++) {
      const { error } = (await t.call('/v1/codes/verify', { id, code: old })).body;
      assert.deepEqual([error.code, error.attemptsLeft], ['code_replaced', 4], 'the old code is dead but costs no try, and earlier tries still count');
    }
  }
  assert.equal((await t.call('/v1/codes/verify', { id, code: t.sent[1]!.code })).body.channel, 'sms');
});

test('no resend after a code was delivered, used, locked or expired, or when nothing is left', async () => {
  for (const prepare of ['delivered', 'verified', 'locked', 'expired', 'only'] as const) {
    const t = await start({ env: META });
    const { id } = (await t.call('/v1/codes', { phone: PHONE, ...(prepare === 'only' ? { channels: ['whatsapp'] } : {}) })).body;
    if (prepare === 'delivered') await receipt(t, 'whatsapp-1', 'delivered');
    if (prepare === 'verified') await t.call('/v1/codes/verify', { id, code: t.sent[0]!.code });
    if (prepare === 'locked') for (let i = 0; i < 5; i++) await t.call('/v1/codes/verify', { id, code: wrong(t.sent[0]!.code) });
    if (prepare === 'expired') t.db.prepare('UPDATE codes SET expires_at = 1').run();
    await receipt(t, 'whatsapp-1', 'failed', 131026);
    await t.codes.idle();
    assert.equal(t.sent.length, 1, prepare);
  }
});

test('the webhook answers before the resend is done, and the code waits meanwhile', async () => {
  let release = () => {};
  const t = await start({ env: META, channels: {
    whatsapp: async () => 'wamid.1',
    sms: () => new Promise((r) => { release = () => r(null); }),
  } });
  const { id } = (await t.call('/v1/codes', { phone: PHONE })).body;
  assert.equal((await receipt(t, 'wamid.1', 'failed', 131026)).status, 200);
  assert.equal((await t.call('/v1/codes/verify', { id, code: '123456' })).body.error.code, 'resending');
  release();
  await t.codes.idle();
  assert.equal((await t.call(`/v1/codes/${id}`)).body.status, 'sent');
});

test('a failure that arrives before the message id is saved still causes a resend', async () => {
  const sent: string[] = [];
  const t = await start({ env: META, channels: {
    whatsapp: async () => { await receipt(t, 'wamid.fast', 'failed', 131026); return 'wamid.fast'; },
    sms: async () => { sent.push('sms'); return null; },
  } });
  await t.call('/v1/codes', { phone: PHONE });
  await t.codes.idle();
  assert.deepEqual(sent, ['sms']);
});

test('when every resend fails the code is closed', async () => {
  const t = await start({ env: META, channels: { whatsapp: async () => 'w1', sms: async () => { throw new SendError('sms gateway: HTTP 500'); } } });
  const { id } = (await t.call('/v1/codes', { phone: PHONE })).body;
  await receipt(t, 'w1', 'failed', 131026);
  await t.codes.idle();
  assert.equal((await t.call('/v1/codes/verify', { id, code: '123456' })).body.error.code, 'not_delivered');
  assert.equal((await t.call('/v1/codes', { phone: PHONE, channels: ['whatsapp'] })).status, 201, 'the person can ask again at once');
});

test('another channel skips the cooldown, the same one does not, also in parallel', async () => {
  const t = await start({ env: { RECIPIENT_PER_HOUR: '3' } });
  const both = { phone: PHONE, email: 'ana@example.com' };
  const ask = async (channels?: string[]) => { const r = await t.call('/v1/codes', { ...both, ...(channels ? { channels } : {}) }); return r.body.error?.code ?? r.body.channel; };
  assert.equal(await ask(), 'whatsapp');
  assert.equal(await ask(), 'cooldown');
  const sms = await Promise.all(Array.from({ length: 6 }, () => ask(['sms'])));
  assert.equal(sms.filter((c) => c === 'sms').length, 1);
  assert.equal(await ask(['email']), 'email');
  t.db.prepare('UPDATE codes SET sent_at = sent_at - 61000').run();
  assert.equal(await ask(['sms']), 'recipient_limit');
});

test('a fallback never lands on a channel that was just used', async () => {
  let fail = () => {}, count = 0;
  const t = await start({ channels: {
    whatsapp: () => new Promise((_, reject) => { fail = () => reject(new SendError('whatsapp: HTTP 500')); }),
    sms: async () => { count++; return null; },
  } });
  const slow = t.call('/v1/codes', { phone: PHONE, channels: ['whatsapp', 'sms'] });
  while (!(t.db.prepare('SELECT COUNT(*) n FROM codes').get() as any).n) await new Promise((r) => setTimeout(r, 5));
  assert.equal((await t.call('/v1/codes', { phone: PHONE, channels: ['sms'] })).body.channel, 'sms');
  fail();
  assert.equal((await slow).body.error.code, 'send_failed');
  assert.equal(count, 1);
});

test('a fallback holds both the channel it asked for and the one it used', async () => {
  const t = await start({ channels: { whatsapp: async () => { throw new SendError('whatsapp: HTTP 500'); }, sms: async () => null } });
  assert.equal((await t.call('/v1/codes', { phone: PHONE })).body.channel, 'sms');
  assert.equal((await t.call('/v1/codes', { phone: PHONE })).body.error.code, 'cooldown');
});

test('a 0.1 database is upgraded with its data, once', () => {
  const dir = mkdtempSync(join(tmpdir(), 'latchcode-'));
  const path = join(dir, 'old.db');
  const old = new DatabaseSync(path);
  old.exec(`CREATE TABLE apps (id TEXT PRIMARY KEY, name TEXT NOT NULL, channels TEXT NOT NULL, code_length INTEGER NOT NULL, ttl_seconds INTEGER NOT NULL, allowed_prefixes TEXT NOT NULL, hourly_limit INTEGER NOT NULL, created_at INTEGER NOT NULL) STRICT;
    CREATE TABLE codes (id TEXT PRIMARY KEY, app_id TEXT NOT NULL REFERENCES apps(id) ON DELETE CASCADE, mode TEXT NOT NULL, phone TEXT, email TEXT, ip TEXT, channel TEXT, hash TEXT, status TEXT NOT NULL CHECK (status IN ('sending','sent','verified','locked','failed')), attempts INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, provider_id TEXT, delivery TEXT, error TEXT) STRICT;
    INSERT INTO apps VALUES ('app_1', 'Old', '["sms"]', 6, 300, '[]', 200, 1);
    INSERT INTO codes (id, app_id, mode, phone, channel, hash, status, created_at, expires_at) VALUES ('vrf_1', 'app_1', 'live', '+38970123456', 'sms', 'ab', 'sent', 1, 2);`);
  old.close();
  for (let i = 0; i < 2; i++) {
    const db = openDb(path);
    assert.deepEqual({ ...db.prepare('SELECT a.name, a.locale, a.domain, c.phone FROM apps a JOIN codes c ON c.app_id = a.id').get() }, { name: 'Old', locale: 'en', domain: null, phone: PHONE });
    assert.equal(createApp(db, { name: 'New', locale: 'de' }).locale, 'de');
    db.close();
  }
  const newer = new DatabaseSync(path); newer.exec('PRAGMA user_version = 99'); newer.close();
  assert.throws(() => openDb(path), /newer Latchcode/);
  rmSync(dir, { recursive: true });
});

test('TOTP matches the RFC 6238 vectors and refuses a used step', () => {
  const key = Buffer.from('12345678901234567890');
  for (const [seconds, code] of [[59, '94287082'], [1111111109, '07081804'], [1111111111, '14050471'], [1234567890, '89005924'], [2000000000, '69279037'], [20000000000, '65353130']] as const) {
    assert.equal(totp(key, Math.floor(seconds / 30), 8), code);
  }
  assert.deepEqual(fromBase32(toBase32(key)), key);
  const now = 1_700_000_000_000, step = Math.floor(now / 30_000);
  assert.equal(checkTotp(key, totp(key, step), 0, now), step);
  assert.equal(checkTotp(key, totp(key, step), step, now), null);
  assert.equal(checkTotp(key, totp(key, step - 2), 0, now), null);
});

test('two-step login needs a fresh code, and guessing is limited across addresses', async () => {
  const key = Buffer.from('12345678901234567890');
  const t = await start({ env: { ADMIN_TOTP_SECRET: toBase32(key), TRUST_PROXY: 'true' } });
  let n = 0;
  const login = async (code?: string, password = BASE.ADMIN_PASSWORD) => {
    const r = await t.call('/admin/login', { password, code }, { headers: { 'X-Forwarded-For': `203.0.113.${++n}` } });
    return r.body.error?.code ?? r.status;
  };
  const now = () => totp(key, Math.floor(Date.now() / 30_000));
  const code = now();
  assert.equal(await login(code, 'nope'), 'wrong_password');
  assert.equal(await login(), 'code_required');
  assert.equal(await login(code), 200);
  assert.equal(await login(code), 'wrong_login_code', 'the same code again');
  for (let i = 0; i < 9; i++) assert.equal(await login('abcdef'), 'wrong_login_code');
  assert.equal(await login('abcdef'), 'login_limit');
  assert.equal(await login(code, 'nope'), 'wrong_password', 'someone without the password cannot see or cause that limit');
});

test('warns once about a proxy that is not trusted', async () => {
  const t = await start();
  for (let i = 0; i < 2; i++) await t.call('/healthz', undefined, { headers: { 'X-Forwarded-For': '203.0.113.9' } });
  assert.equal(t.logs.filter((l) => l.includes('TRUST_PROXY')).length, 1);
  const Cookie = (await t.call('/admin/login', { password: BASE.ADMIN_PASSWORD })).headers.get('set-cookie')!.split(';')[0]!;
  assert.equal((await t.call('/admin/overview', undefined, { headers: { Cookie } })).body.proxyIgnored, true);
});

test('the language comes from the request, then the app', async () => {
  const t = await start({ app: { locale: 'sq' }, env: { COOLDOWN_SECONDS: '0', RECIPIENT_PER_HOUR: '9' } });
  for (const locale of ['de-CH', 'mk_MK', 'xx', undefined]) assert.equal((await t.call('/v1/codes', { phone: PHONE, locale })).status, 201);
  assert.deepEqual(t.sent.map((m) => m.locale), ['de', 'mk', 'sq', 'sq']);
  assert.equal((await t.call('/v1/codes', { phone: PHONE, locale: 5 })).body.error.code, 'invalid_locale');
  assert.throws(() => createApp(t.db, { name: 'x', locale: 'xx' }), /locale/);
});

test('every language has the code, name and minutes, and SMS ends with the autofill line', async () => {
  const bodies: any[] = [];
  const fetcher = (async (_u: string, init: RequestInit) => { bodies.push(JSON.parse(init.body as string)); return Response.json({}); }) as unknown as typeof fetch;
  const { sms, whatsapp } = createChannels(loadConfig({ ...BASE, ...META, SMS_HTTP_URL: 'https://sms.example/send', SMS_HTTP_SECRET: 'k', WHATSAPP_TEMPLATE_LANGUAGES: 'de:de, en:en_GB' }), fetcher);
  for (const locale of LOCALES) {
    await sms!({ to: PHONE, code: '012345', appName: '$& Acme', minutes: 7, locale, domain: 'example.com' });
    const [line, blank, last] = bodies.at(-1).text.split('\n');
    for (const part of ['012345', '$& Acme', '7']) assert.ok(line.includes(part), `${locale}: ${line}`);
    assert.deepEqual([blank, last], ['', '@example.com #012345']);
  }
  for (const [locale, expected] of [['de', 'de'], ['en', 'en_GB'], ['mk', 'en_US']] as const) {
    await whatsapp!({ to: PHONE, code: '012345', appName: 'Acme', minutes: 5, locale, domain: null });
    assert.equal(bodies.at(-1).template.language.code, expected);
  }
  assert.throws(() => loadConfig({ ...BASE, WHATSAPP_TEMPLATE_LANGUAGES: 'xx:xx' }), /should look like/);
});

test('the autofill domain must be a plain domain, and can be cleared', async () => {
  const t = await start();
  for (const domain of ['https://example.com', 'example.com/login', 'example', 'a b.com', 'example.com\n@evil.com', '-a.com', '1.2.3.4']) assert.throws(() => createApp(t.db, { name: 'x', domain }), /domain/, domain);
  assert.equal(createApp(t.db, { name: 'x', domain: 'login.example.co.uk' }).domain, 'login.example.co.uk');
  assert.equal(createApp(t.db, { name: 'x', domain: '' }).domain, null);
});

test('calling codes', () => {
  for (const [phone, code] of [['+38970123456', '+389'], ['+4915112345678', '+49'], ['+12125550100', '+1'], ['+18765550100', '+1876'], ['+77011234567', '+7'], ['+8801712345678', '+880']] as const) assert.equal(callingCode(phone), code);
});

test('a country with many unused codes is paused, reported and can be resumed', async () => {
  const t = await start({ env: { ...TELEGRAM, FRAUD_MIN_CODES: '20' }, app: { hourlyLimit: 1000 } });
  const add = (n: number, prefix: string, status: string, expires = 1, extra = '') => {
    for (let i = 0; i < n; i++) {
      t.db.prepare(`INSERT INTO codes (id, app_id, mode, phone, country, channel, status, delivery, created_at, expires_at) VALUES (?, ?, 'live', ?, ?, 'sms', ?, ?, ?, ?)`)
        .run(`x${Math.random()}`, t.app.id, `${prefix}1${i}`, prefix, status, extra || null, Date.now() - 600_000, expires);
    }
  };
  const ask = async (phone: string, more = {}) => { const r = await t.call('/v1/codes', { phone, ...more }); return r.body.error?.code ?? r.body.channel; };
  add(19, '+880', 'sent'); add(30, '+880', 'sent', Date.now() + 60_000); add(30, '+880', 'sent', 1, 'failed'); add(30, '+880', 'failed');
  assert.equal(await ask('+8801712345678'), 'whatsapp', 'codes that are still valid or never arrived are not judged');
  add(18, '+49', 'sent'); add(2, '+49', 'verified');
  assert.equal(await ask('+4915112345678'), 'whatsapp', 'exactly 10% used is allowed');
  add(1, '+880', 'locked');
  assert.equal(await ask('+8801712345679'), 'country_paused');
  assert.equal(await ask('+8801712345679', { email: 'a@example.com' }), 'email', 'email still works');
  assert.equal(await ask('+38970123456'), 'whatsapp', 'other countries still work');
  assert.equal(t.notices.length, 1);
  assert.match(t.notices[0]!, /\+880 are paused for Acme: only 0 of the last 20/);

  const Cookie = (await t.call('/admin/login', { password: BASE.ADMIN_PASSWORD })).headers.get('set-cookie')!.split(';')[0]!;
  assert.equal((await t.call('/admin/apps', undefined, { headers: { Cookie } })).body[0].paused[0].country, '+880');
  assert.equal((await t.call('/admin/overview', undefined, { headers: { Cookie } })).body.paused.length, 1);
  assert.equal((await t.call(`/admin/apps/${t.app.id}/resume`, { country: '+880' }, { headers: { Cookie } })).status, 200);
  assert.equal((await t.call(`/admin/apps/${t.app.id}/resume`, { country: '+880' }, { headers: { Cookie } })).status, 404);
  assert.equal(await ask('+8801712345680'), 'whatsapp', 'old codes do not pause it again');
});

test('a channel that keeps failing raises one alert without codes or numbers', async () => {
  let broken = true, code = '';
  const t = await start({ env: TELEGRAM, channels: { sms: async (m) => { code = m.code; if (broken) throw new SendError('twilio: HTTP 401'); return null; } } });
  const send = (i: number) => t.call('/v1/codes', { phone: `+3897000000${i}` });
  for (let i = 0; i < 4; i++) await send(i);
  broken = false; await send(4); broken = true;
  for (let i = 5; i < 9; i++) await send(i);
  assert.equal(t.notices.length, 0, 'a success in between starts the count again');
  for (let i = 1; i < 4; i++) await send(i);
  assert.deepEqual(t.notices, ['Latchcode: sms sending failed 5 times in a row. Last error: twilio: HTTP 401']);
  assert.ok(!t.notices[0]!.includes(code));
});

test('people without WhatsApp do not count as a broken channel, real delivery errors do', async () => {
  const t = await start({ env: { ...META, ...TELEGRAM } });
  for (const [error, notices] of [[131026, 0], [131042, 1]] as const) {
    for (let i = 0; i < 5; i++) {
      await t.call('/v1/codes', { phone: `+38970${error}${i}` });
      await receipt(t, `whatsapp-${t.sent.length}`, 'failed', error);
      await t.codes.idle();
    }
    assert.equal(t.notices.length, notices);
  }
});

test('an alert that cannot be delivered breaks nothing and keeps the bot token out of the log', async () => {
  const logs: string[] = [];
  const alerts = createAlerts(loadConfig({ ...BASE, ...TELEGRAM }), { fetcher: (async () => { throw new Error('https://api.telegram.org/bot1:abc'); }) as unknown as typeof fetch, log: (l) => logs.push(l) });
  alerts.notify('a', 'text'); alerts.notify('a', 'text');
  await alerts.idle();
  assert.deepEqual(logs, ['[alert] not delivered: telegram: could not connect']);
  assert.throws(() => loadConfig({ ...BASE, ALERT_EMAIL: 'me@example.com' }), /ALERT_EMAIL needs/);
});

// ── 0.3 ──

const DAY = 86_400_000;
const PRICES = { WHATSAPP_PRICES: '0.02', SMS_PRICES: '0.10,+49:0.05,+4915:0.04' };
const asker = (t: Awaited<ReturnType<typeof start>>) => async (phone: string, more = {}) => {
  const r = await t.call('/v1/codes', { phone, ...more });
  return r.body.error?.code ?? r.body.channel;
};
const spent = (t: Awaited<ReturnType<typeof start>>) => t.db.prepare('SELECT COALESCE(SUM(cost), 0) n FROM messages').get()!.n;

test('a country limit counts messages, leaves email and other countries alone, and ends', async () => {
  const t = await start({ env: TELEGRAM, app: { countryHourlyLimit: 2 } });
  const ask = asker(t);
  assert.deepEqual(await Promise.all([1, 2, 3, 4].map((i) => ask(`+3897000000${i}`))).then((r) => r.sort()), ['country_limit', 'country_limit', 'whatsapp', 'whatsapp']);
  const no = await t.call('/v1/codes', { phone: '+38970000009' });
  assert.equal(no.status, 429);
  assert.ok(no.body.error.retryAfter > 3500 && no.body.error.retryAfter <= 3600);
  assert.equal(await ask('+38970000009', { email: 'a@example.com' }), 'email');
  assert.equal(await ask('+4915112345678'), 'whatsapp');
  assert.deepEqual(t.notices, ['Latchcode: Acme reached its limit of 2 messages an hour to +389.']);
  t.db.prepare('UPDATE messages SET created_at = created_at - 3600000').run();
  assert.equal(await ask('+38970000008'), 'whatsapp');
});

test('a fallback also stops at the country limit', async () => {
  const t = await start({ app: { countryHourlyLimit: 1 }, channels: { whatsapp: async () => { throw new SendError('whatsapp: timed out'); }, sms: async () => null, email: async () => null } });
  const ask = asker(t);
  assert.equal(await ask('+38970000001', { email: 'a@example.com' }), 'email');
  assert.match(String(t.db.prepare('SELECT error FROM codes').get()!.error), /sms: country limit/);
});

test('the daily budget warns at half, holds for parallel requests and then uses email', async () => {
  const t = await start({ env: { ...TELEGRAM, ...PRICES, DAILY_BUDGET: '0.10' } });
  const ask = asker(t);
  const rs = await Promise.all(Array.from({ length: 12 }, (_, i) => ask(`+389700000${10 + i}`)));
  assert.equal(rs.filter((r) => r === 'whatsapp').length, 5);
  assert.equal(rs.filter((r) => r === 'budget_reached').length, 7);
  assert.equal(spent(t), 100_000);
  assert.equal(t.notices.length, 2);
  assert.match(t.notices[0]!, /Half of the daily budget of 0.1/);
  assert.match(t.notices[1]!, /used up/);
  assert.equal(await ask('+38970000099', { email: 'a@example.com' }), 'email');
  const Cookie = (await t.call('/admin/login', { password: BASE.ADMIN_PASSWORD })).headers.get('set-cookie')!.split(';')[0]!;
  assert.deepEqual((await t.call('/admin/overview', undefined, { headers: { Cookie } })).body.budget, { limit: 0.1, spent: 0.1 });
  // Deleting an app must not hand its spending back.
  await t.call(`/admin/apps/${t.app.id}`, undefined, { method: 'DELETE', headers: { Cookie } });
  assert.equal(spent(t), 100_000);
});

test('a cheaper channel is still used when the dearer one no longer fits', async () => {
  const t = await start({ env: { ...PRICES, DAILY_BUDGET: '0.05' }, app: { channels: ['sms', 'whatsapp'] } });
  assert.equal(await asker(t)(PHONE), 'whatsapp');
});

test('prices: longest calling code wins, long SMS count more, refused and undelivered messages are free', async () => {
  const cost = async (phone: string, more = {}) => {
    const t = await start({ env: PRICES });
    await t.call('/v1/codes', { phone, channels: ['sms'], ...more });
    return spent(t);
  };
  assert.equal(await cost('+38970123456'), 100_000);
  assert.equal(await cost('+4930123456'), 50_000);
  assert.equal(await cost('+4915112345678'), 40_000);
  assert.equal(await cost('+38970123456', { locale: 'mk' }), 200_000);

  for (const [refused, expected] of [[true, 0], [false, 100_000]] as const) {
    const t = await start({ env: PRICES, channels: { sms: async () => { throw new SendError('twilio: HTTP 400', refused); } } });
    await t.call('/v1/codes', { phone: PHONE });
    assert.equal(spent(t), expected);
  }
  const t = await start({ env: { ...META, ...PRICES } });
  await t.call('/v1/codes', { phone: PHONE });
  await receipt(t, 'whatsapp-1', 'failed', 131026);
  await t.codes.idle();
  assert.equal(spent(t), 100_000, 'only the SMS is left');
});

test('SMS parts follow the SMS alphabet', () => {
  const m = (appName: string): Message => ({ to: PHONE, code: '123456', appName, minutes: 5, locale: 'en', domain: null });
  const fixed = 75;
  assert.equal(smsParts(m('a'.repeat(160 - fixed + 4))), smsParts(m('a')), 'up to 160 is one');
  assert.equal(smsParts(m('a'.repeat(200))), 2);
  assert.equal(smsParts(m('ш')), 2);
  assert.equal(smsParts(m('Jürgen')), 1);
});

test('budget mistakes stop the server', () => {
  assert.throws(() => loadConfig({ ...BASE, ...META, DAILY_BUDGET: '20' }), /needs a price for everywhere in WHATSAPP_PRICES/);
  assert.throws(() => loadConfig({ ...BASE, ...META, DAILY_BUDGET: '20', WHATSAPP_PRICES: '+49:0.1' }), /needs a price for everywhere/);
  assert.throws(() => loadConfig({ ...BASE, DAILY_BUDGET: '-5' }), /DAILY_BUDGET must be/);
  for (const bad of ['1,2', '49:0.1', 'abc', '0.1,+49:x', '1.2.3']) assert.throws(() => loadConfig({ ...BASE, SMS_PRICES: bad }), /SMS_PRICES/);
  assert.equal(loadConfig({ ...BASE, DAILY_BUDGET: '12.50' }).dailyBudget, 12_500_000);
});

test('a block of numbers is paused before its country, and one person cannot cause it', async () => {
  const t = await start({ env: TELEGRAM });
  const ask = asker(t);
  const add = (phone: string, status = 'sent') => t.db.prepare(`INSERT INTO codes (id, app_id, mode, phone, country, range, channel, status, created_at, expires_at) VALUES (?, ?, 'live', ?, '+880', ?, 'sms', ?, ?, 1)`)
    .run(`x${Math.random()}`, t.app.id, phone, numberRange(phone), status, Date.now() - 600_000);
  for (let i = 0; i < 30; i++) add('+8801712340001');
  assert.equal(await ask('+8801712345678'), 'whatsapp', 'one number, many codes');
  for (let i = 0; i < 9; i++) add(`+880171234100${i}`);
  assert.equal(await ask('+8801712345679'), 'country_paused');
  assert.equal(await ask('+8801712345679', { email: 'a@example.com' }), 'email');
  assert.equal(await ask('+8801799345678'), 'whatsapp', 'the rest of the country still works');
  assert.match(t.notices[0]!, /numbers starting with \+880171234 are paused for Acme: only 0 of the last 10 numbers/);
  t.codes.resume(t.app, '+880171234');
  assert.equal(await ask('+8801712345680'), 'whatsapp');
});

test('number ranges', () => {
  assert.equal(numberRange('+38970123456'), '+3897012');
  assert.equal(numberRange('+12125550100'), '+1212555');
  assert.equal(numberRange('+3891234'), null);
});

test('an unusually busy hour is reported, but not on the first day or when it is normal', async () => {
  for (const [name, days, perHour, alert] of [['new', 0, 0, false], ['normal', 7, 12, false], ['busy', 7, 4, true], ['usually quiet', 7, 0, true]] as const) {
    const t = await start({ env: TELEGRAM, app: { hourlyLimit: 1000 } });
    const now = Date.now();
    t.db.prepare("UPDATE meta SET value = ? WHERE key = 'messages_since'").run(now - days * DAY - 7_200_000);
    t.db.prepare('UPDATE apps SET created_at = 1').run();
    const add = t.db.prepare("INSERT INTO messages (app_id, country, cost, created_at) VALUES (?, '+389', 0, ?)");
    for (let d = 1; d <= days; d++) {
      for (let i = 0; i < perHour; i++) add.run(t.app.id, now - d * DAY - 600_000);
      // A rush at another time of day says nothing about this hour.
      for (let i = 0; i < 50; i++) add.run(t.app.id, now - d * DAY - 5 * 3_600_000);
    }
    for (let i = 0; i < 28; i++) add.run(t.app.id, now - 60_000);
    await asker(t)('+38970000001');
    assert.equal(t.notices.length, 0, `${name}: 29 is under the minimum`);
    await asker(t)('+38970000002');
    assert.equal(t.notices.length, alert ? 1 : 0, name);
    if (alert) assert.match(t.notices[0]!, new RegExp(`Acme sent 30 WhatsApp and SMS messages in the last hour.*about ${perHour}\\.`));
  }
});

test('a number outside the allowed countries can still use email', async () => {
  const t = await start({ app: { allowedPrefixes: ['+389'] } });
  const ask = asker(t);
  assert.equal(await ask('+4915112345678'), 'country_not_allowed');
  assert.equal(await ask('+4915112345678', { email: 'a@example.com' }), 'email');
  assert.equal(await ask('+4915112345678', { email: 'b@example.com', channels: ['sms'] }), 'country_not_allowed');
  assert.deepEqual(t.sent.map((m) => m.channel), ['email']);
});

test('a 0.2 database keeps its codes and apps', () => {
  const dir = mkdtempSync(join(tmpdir(), 'latchcode-'));
  const path = join(dir, 'old.db');
  const db = openDb(path);
  const app = createApp(db, { name: 'Old' });
  db.exec(`DROP INDEX codes_range; DROP TABLE messages; DELETE FROM meta; ALTER TABLE apps DROP COLUMN country_hourly_limit;
    ALTER TABLE codes DROP COLUMN range; ALTER TABLE codes DROP COLUMN old_hashes; ALTER TABLE codes DROP COLUMN message_id; PRAGMA user_version = 1;`);
  db.close();
  const again = openDb(path);
  assert.deepEqual({ ...again.prepare('SELECT id, country_hourly_limit n FROM apps').get() }, { id: app.id, n: 0 });
  assert.ok(Number(again.prepare("SELECT value FROM meta WHERE key = 'messages_since'").get()!.value) > 1.7e12);
  again.close();
  rmSync(dir, { recursive: true });
});
