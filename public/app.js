const root = document.getElementById('root');
const toastBox = document.getElementById('toast');
const CHANNEL = { whatsapp: 'WhatsApp', sms: 'SMS', email: 'Email' };
const LANGUAGE = { en: 'English', sq: 'Shqip', mk: 'Македонски', de: 'Deutsch', fr: 'Français', it: 'Italiano', es: 'Español', tr: 'Türkçe' };

/** Builds elements from text only, so nothing from the server is ever parsed as HTML. */
function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v == null || v === false) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'class') el.className = v;
    else if (k === 'value' || k === 'checked' || k === 'selected') el[k] = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  el.append(...children.flat(9).filter((c) => c != null && c !== false));
  return el;
}

class RequestError extends Error { constructor(e, status) { super(e.message); Object.assign(this, e, { status }); } }

async function api(path, body, method) {
  const res = await fetch(`/admin/${path}`, {
    method: method ?? (body ? 'POST' : 'GET'),
    ...(body ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}),
  }).catch(() => { throw new RequestError({ message: 'The server cannot be reached.' }, 0); });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    if (data.error?.code === 'login_required') showLogin();
    throw new RequestError(data.error ?? { message: `HTTP ${res.status}` }, res.status);
  }
  return data;
}

let toastTimer;
function toast(text) {
  toastBox.textContent = text;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { toastBox.textContent = ''; }, 4000);
}

/** Runs a form or button action once at a time and shows its error next to it. */
const act = (fn, errBox) => async (ev) => {
  ev.preventDefault();
  const button = ev.submitter ?? ev.currentTarget;
  if (errBox) errBox.textContent = '';
  button.disabled = true;
  try { await fn(ev); } catch (e) { errBox ? (errBox.textContent = e.message) : toast(e.message); } finally { button.disabled = false; }
};

const ago = (ms) => {
  if (!ms) return 'never';
  const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
  return s < 60 ? 'just now' : s < 3600 ? `${Math.floor(s / 60)} min ago` : s < 86400 ? `${Math.floor(s / 3600)} h ago` : new Date(ms).toLocaleDateString();
};
const errorBox = () => h('p', { class: 'err', role: 'alert' });
const brand = () => h('div', { class: 'brand' }, h('img', { src: '/icon.svg', alt: '' }), h('span', {}, 'Latchcode'));

function showLogin() {
  const err = errorBox();
  const password = h('input', { type: 'password', autocomplete: 'current-password', required: true, autofocus: true });
  const code = h('input', { inputmode: 'numeric', autocomplete: 'one-time-code', maxlength: 7 });
  const second = h('label', { hidden: true }, 'Code from your authenticator app', code);
  const login = async () => {
    try { await api('login', { password: password.value, ...(code.value ? { code: code.value } : {}) }); } catch (e) {
      if (e.code === 'code_required' || e.code === 'wrong_login_code') { second.hidden = false; code.value = ''; code.focus(); }
      if (e.code !== 'code_required') throw e;
      return;
    }
    go('overview');
  };
  root.replaceChildren(h('div', { class: 'login' }, h('div', { class: 'panel' }, brand(),
    h('form', { onsubmit: act(login, err) },
      h('label', {}, 'Dashboard password', password), second, err, h('button', { class: 'main' }, 'Log in')),
    h('p', { class: 'hint' }, 'It is the ADMIN_PASSWORD in your .env file.'))));
  password.focus();
}

async function overview() {
  const o = await api('overview');
  const t = o.last24h;
  const rate = t.sent ? `${Math.round((t.verified / t.sent) * 100)}%` : '–';
  const figure = (n, label) => h('div', {}, h('b', {}, String(n)), h('span', { class: 'dim' }, label));
  return [
    h('div', { class: 'head' }, h('h1', {}, 'Last 24 hours')),
    o.dev && h('p', { class: 'note' }, 'Dev mode is on: codes are printed in the terminal, not sent.'),
    o.proxyIgnored && h('p', { class: 'note' }, 'Requests come through a proxy, but TRUST_PROXY is off. Everyone counts as one visitor, so a stranger can lock your login. If the proxy is yours, set TRUST_PROXY=true in .env and restart.'),
    o.paused.length > 0 && h('div', { class: 'note' }, h('p', {}, `Paused for possible SMS fraud: ${o.paused.map((p) => `${p.country} in ${p.app} (${p.used} of ${p.sent} used)`).join(', ')}.`), h('button', { onclick: () => go('apps') }, 'Review in Apps')),
    h('section', { class: 'panel' }, h('div', { class: 'figures' },
      figure(t.sent, 'codes sent'), figure(t.verified, 'verified'), figure(rate, 'of sent codes used'), figure(t.failed, 'could not be sent')),
      o.budget && h('p', { class: 'hint' }, `WhatsApp and SMS cost about ${o.budget.spent.toFixed(2)} of the daily budget of ${o.budget.limit.toFixed(2)}.`)),
    h('section', { class: 'panel' }, h('h2', {}, 'Channels'), h('div', { class: 'scroll' }, h('table', {},
      h('thead', {}, h('tr', {}, ['Channel', 'Status', 'Sent', 'Verified'].map((x) => h('th', {}, x)))),
      h('tbody', {}, o.channels.map((c) => h('tr', {}, h('td', {}, CHANNEL[c.name]),
        h('td', { class: `st ${c.ready ? 'ready' : 'off'}` }, c.ready ? 'Ready' : 'Not set up'), h('td', { class: 'mono' }, String(c.sent)), h('td', { class: 'mono' }, String(c.verified))))))),
      h('p', { class: 'hint' }, 'Channels are set up in the .env file. ', o.receipts ? 'WhatsApp delivery receipts are on.' : 'WhatsApp delivery receipts are off, so people without WhatsApp may get no code.'),
      h('p', { class: 'hint' }, o.alerts ? 'Alerts are on. ' : 'Alerts are off. ', o.twoStep ? 'Two-step login is on.' : 'Two-step login is off.')),
  ];
}

function appForm(app, done) {
  const err = errorBox();
  const name = h('input', { value: app?.name ?? '', maxlength: 40, required: true, placeholder: 'Acme' });
  const order = h('select', {}, [
    ['whatsapp,sms,email', 'WhatsApp, then SMS, then email'], ['whatsapp,email', 'WhatsApp, then email'], ['sms,email', 'SMS, then email'],
    ['email,whatsapp,sms', 'Email, then WhatsApp, then SMS'], ['whatsapp', 'WhatsApp only'], ['sms', 'SMS only'], ['email', 'Email only'],
  ].map(([v, text]) => h('option', { value: v }, text)));
  const current = app?.channels.join(',');
  if (current && ![...order.options].some((o) => o.value === current)) order.append(h('option', { value: current }, app.channels.map((c) => CHANNEL[c]).join(', then ')));
  if (current) order.value = current;
  const number = (v, min, max) => h('input', { type: 'number', value: v, min, max, required: true });
  const length = number(app?.codeLength ?? 6, 6, 8);
  const ttl = number(Math.round((app?.ttlSeconds ?? 300) / 60), 1, 30);
  const cap = number(app?.hourlyLimit ?? 200, 1, 1000000);
  const countryCap = number(app?.countryHourlyLimit ?? 0, 0, 1000000);
  const locale = h('select', {}, Object.entries(LANGUAGE).map(([v, text]) => h('option', { value: v }, text)));
  locale.value = app?.locale ?? 'en';
  const domain = h('input', { value: app?.domain ?? '', placeholder: 'example.com' });
  const prefixes = h('input', { value: app?.allowedPrefixes.join(' ') ?? '', placeholder: '+389 +383 +49' });
  return h('form', { onsubmit: act(async () => {
    const body = { name: name.value, channels: order.value.split(','), codeLength: +length.value, ttlSeconds: ttl.value * 60, hourlyLimit: +cap.value, countryHourlyLimit: +countryCap.value, locale: locale.value, domain: domain.value.trim().toLowerCase(), allowedPrefixes: prefixes.value.split(/[\s,]+/).filter(Boolean) };
    await api(app ? `apps/${app.id}` : 'apps', body, app ? 'PATCH' : 'POST');
    toast(app ? 'Changes saved' : 'App created');
    await done();
  }, err) },
  h('div', { class: 'fields' },
    h('label', {}, 'Name', name, h('small', {}, 'People see this in the message.')),
    h('label', { class: 'wide' }, 'Send by', order, h('small', {}, 'The next one is used if sending or delivery fails.')),
    h('label', {}, 'Code length', length),
    h('label', {}, 'Valid for (minutes)', ttl),
    h('label', {}, 'Most codes per hour', cap, h('small', {}, 'Caps your bill if someone abuses your form.')),
    h('label', {}, 'Most per country per hour', countryCap, h('small', {}, 'WhatsApp and SMS. 0 is no limit.')),
    h('label', {}, 'Allowed calling codes', prefixes, h('small', {}, 'Empty allows every country. Other numbers can still use email.')),
    h('label', {}, 'Main language', locale, h('small', {}, 'Used when a request names none.')),
    h('label', {}, 'Website for SMS autofill', domain, h('small', {}, 'Optional. Phones then fill in the code there.'))),
  err, h('div', { class: 'row' }, h('button', { class: 'main' }, app ? 'Save changes' : 'Create app')));
}

async function apps() {
  const list = await api('apps');
  const refresh = () => go('apps');
  const card = (app) => {
    const secret = h('div');
    const none = h('p', { class: 'hint' }, 'No keys yet. A test key sends nothing and returns the code to you.');
    const makeKey = (mode) => act(async () => {
      const { key } = await api(`apps/${app.id}/keys`, { mode });
      const row = h('tr', {}, h('td', { class: 'mono' }, `lc_${mode}_…${key.slice(-4)}`), h('td', {}, 'just now'), h('td', {}, 'never'), h('td', {}));
      keys.append(row);
      none.remove();
      secret.replaceChildren(h('div', { class: 'secret' }, h('strong', {}, 'Copy this key now. It is shown only once.'), h('code', {}, key),
        h('div', { class: 'row' }, h('button', { type: 'button', class: 'main', onclick: act(async () => { await navigator.clipboard.writeText(key); toast('Key copied'); }) }, 'Copy key'),
          h('button', { type: 'button', onclick: refresh }, 'I have saved it'))));
    });
    const keys = h('tbody', {}, app.keys.map((k) => h('tr', {}, h('td', { class: 'mono' }, k.hint), h('td', {}, ago(k.createdAt)), h('td', {}, ago(k.lastUsedAt)),
      h('td', {}, h('button', { class: 'bad', onclick: act(async () => { if (!confirm(`Revoke ${k.hint}? Anything using it stops working at once.`)) return; await api(`keys/${k.id}`, null, 'DELETE'); toast('Key revoked'); await refresh(); }) }, 'Revoke')))));
    return h('section', { class: 'panel' },
      h('div', { class: 'row between' }, h('h2', {}, app.name), h('div', { class: 'row' }, h('button', { onclick: makeKey('live') }, 'New live key'), h('button', { onclick: makeKey('test') }, 'New test key'))),
      app.paused.map((p) => h('div', { class: 'note row between' }, h('p', {}, h('strong', {}, `${p.country} is paused. `), `Only ${p.used} of ${p.sent} were used, which looks like SMS fraud.`),
        h('button', { onclick: act(async () => { await api(`apps/${app.id}/resume`, { country: p.country }); toast(`${p.country} resumed`); await refresh(); }) }, 'Resume'))),
      secret,
      h('div', { class: 'scroll' }, h('table', {}, h('thead', {}, h('tr', {}, ['API key', 'Created', 'Last used', ''].map((x) => h('th', {}, x)))), keys)),
      !app.keys.length && none,
      h('details', {}, h('summary', {}, 'Settings'), h('br'), appForm(app, refresh), h('br'),
        h('button', { class: 'bad', onclick: act(async () => { if (!confirm(`Delete ${app.name}, its keys and its history?`)) return; await api(`apps/${app.id}`, null, 'DELETE'); toast('App deleted'); await refresh(); }) }, 'Delete app')));
  };
  return [
    h('div', { class: 'head' }, h('h1', {}, 'Apps')),
    list.map(card),
    h('section', { class: 'panel' }, h('h2', {}, list.length ? 'Add another app' : 'Create your first app'), appForm(null, refresh)),
  ];
}

async function tryIt() {
  const list = await api('apps');
  if (!list.length) return [h('h1', {}, 'Try it'), h('section', { class: 'panel' }, h('p', {}, 'Create an app first, then send yourself a code here.'), h('div', {}, h('button', { class: 'main', onclick: () => go('apps') }, 'Create an app')))];
  const err = errorBox();
  const app = h('select', {}, list.map((a) => h('option', { value: a.id }, a.name)));
  const phone = h('input', { type: 'tel', placeholder: '+38970123456' });
  const email = h('input', { type: 'email', placeholder: 'you@example.com' });
  const lang = h('select', {}, h('option', { value: '' }, "The app's language"), Object.entries(LANGUAGE).map(([v, text]) => h('option', { value: v }, text)));
  const step = h('div');
  const send = act(async () => {
    const sent = await api(`apps/${app.value}/send`, { ...(phone.value ? { phone: phone.value } : {}), ...(email.value ? { email: email.value } : {}), ...(lang.value ? { locale: lang.value } : {}) });
    const appId = app.value;
    const size = list.find((a) => a.id === appId).codeLength;
    const err2 = errorBox();
    const button = h('button', { class: 'main' }, 'Check code');
    const cells = Array.from({ length: size }, (_, i) => h('input', { inputmode: 'numeric', autocomplete: i ? 'off' : 'one-time-code', 'aria-label': `Digit ${i + 1} of ${size}` }));
    const latch = h('div', { class: 'latch' }, cells);
    cells.forEach((cell, i) => {
      cell.addEventListener('input', () => {
        const digits = cell.value.replace(/\D/g, '');
        // Pasting or autofill puts the whole code in one cell: spread it out.
        if (digits.length > 1) { const from = digits.length >= size ? 0 : i; [...digits].slice(0, size - from).forEach((d, j) => { cells[from + j].value = d; }); cells[Math.min(from + digits.length, size) - 1].focus(); } else { cell.value = digits; if (digits) cells[i + 1]?.focus(); }
      });
      cell.addEventListener('keydown', (e) => { if (e.key === 'Backspace' && !cell.value && i) { cells[i - 1].focus(); } });
    });
    step.replaceChildren(h('section', { class: 'panel' }, h('h2', {}, `Sent by ${CHANNEL[sent.channel]}`),
      h('form', { onsubmit: act(async () => {
        const r = await api(`apps/${appId}/verify`, { id: sent.id, code: cells.map((c) => c.value).join('') });
        latch.classList.add('shut');
        cells.forEach((c) => { c.readOnly = true; });
        button.replaceWith(h('p', { class: 'st verified', role: 'status' }, `Verified: ${r.phone ?? r.email}`));
      }, err2) }, latch, err2, h('div', {}, button))));
    cells[0].focus();
  }, err);
  return [
    h('h1', {}, 'Try it'),
    h('section', { class: 'panel' }, h('form', { onsubmit: send }, h('div', { class: 'fields' }, h('label', {}, 'App', app), h('label', {}, 'Phone', phone, h('small', {}, 'With the country code.')), h('label', {}, 'Email', email), h('label', {}, 'Language', lang)),
      h('p', { class: 'hint' }, 'This sends a real message and counts toward your limits.'), err, h('div', {}, h('button', { class: 'main' }, 'Send code')))),
    step,
    h('section', { class: 'panel' }, h('h2', {}, 'From your own server'), h('pre', {}, `curl ${location.origin}/v1/codes \\
  -H "Authorization: Bearer $LATCHCODE_KEY" \\
  -H "Content-Type: application/json" \\
  -d '{"phone":"+38970123456"}'

curl ${location.origin}/v1/codes/verify \\
  -H "Authorization: Bearer $LATCHCODE_KEY" \\
  -H "Content-Type: application/json" \\
  -d '{"id":"vrf_…","code":"123456"}'`)),
  ];
}

async function activity() {
  const rows = await api('activity');
  return [
    h('div', { class: 'head' }, h('h1', {}, 'Activity'), h('button', { onclick: () => go('activity') }, 'Refresh')),
    h('section', { class: 'panel' }, rows.length ? h('div', { class: 'scroll' }, h('table', {},
      h('thead', {}, h('tr', {}, ['When', 'App', 'To', 'Channel', 'Status', 'Details'].map((x) => h('th', {}, x)))),
      h('tbody', {}, rows.map((r) => h('tr', {}, h('td', { title: new Date(r.createdAt).toLocaleString() }, ago(r.createdAt)), h('td', {}, r.app), h('td', { class: 'mono' }, r.to), h('td', {}, CHANNEL[r.channel] ?? '–'),
        h('td', { class: `st ${r.status}` }, r.status), h('td', { class: 'wrap dim' }, [r.mode === 'test' && 'test key', r.delivery, r.attempts > 1 && `${r.attempts} tries`, r.error].filter(Boolean).join(', '))))))) : h('p', { class: 'dim' }, 'No codes yet. The last 100 will show here.')),
  ];
}

const PAGES = { overview: ['Overview', overview], apps: ['Apps', apps], activity: ['Activity', activity], try: ['Try it', tryIt] };
let visit = 0;
async function go(page) {
  const mine = ++visit;
  try {
    const content = await PAGES[page][1]();
    if (mine !== visit) return;
    history.replaceState(null, '', `#${page}`);
    root.replaceChildren(h('div', { class: 'shell' },
      h('nav', { class: 'side', 'aria-label': 'Main' }, brand(), Object.entries(PAGES).map(([id, [label]]) => h('button', { 'aria-current': id === page && 'page', onclick: () => go(id) }, label)),
        h('button', { class: 'out', onclick: act(async () => { await api('logout', {}); showLogin(); }) }, 'Log out')),
      h('main', {}, content.flat(9).filter(Boolean))));
  } catch (e) { if (e.code !== 'login_required') toast(e.message); }
}
go(Object.hasOwn(PAGES, location.hash.slice(1)) ? location.hash.slice(1) : 'overview');
