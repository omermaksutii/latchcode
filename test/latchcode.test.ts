import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { createServer as createTcpServer, type AddressInfo } from 'node:net';
import { after, test } from 'node:test';
import { createApp, createKey } from '../src/apps.ts';
import { createChannels, SendError, type Channels, type Message } from '../src/channels.ts';
import { loadConfig, type Config } from '../src/config.ts';
import { openDb, purge } from '../src/db.ts';
import { mask, parseEmail, parsePhone } from '../src/recipient.ts';
import { createHttpServer } from '../src/server.ts';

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
  const server = createHttpServer({ db, config, channels, log: (l) => logs.push(l) });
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
  return { db, sent, logs, url, app, live, testKey, call };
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
  if (first !== second) assert.equal((await t.call('/v1/codes/verify', { id: s.body.id, code: first })).body.error.code, 'wrong_code');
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
  const m = { to: PHONE, code: '012345', appName: 'Acme', minutes: 5 };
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
  const m = { to: 'ana@example.com', code: '012345', appName: 'A<b>', minutes: 5 };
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
