const assert = require('node:assert/strict');
const fs = require('node:fs');
const ts = require('typescript');

// Loads a TS file; `stubs` replaces imports (the real modules need Next's "@/" alias or an mTLS certificate).
function load(file, stubs = {}) {
  const mod = { exports: {} };
  const code = ts.transpileModule(fs.readFileSync(file, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true } }).outputText;
  new Function('require', 'exports', 'module', code)(id => (id in stubs ? stubs[id] : require(id)), mod.exports, mod);
  return mod.exports;
}
const M = load('lib/swish/mcommerce.ts');

// ---- device detection: only a real mobile browser gets the app switch
const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1';
const ANDROID = 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Mobile Safari/537.36';
const DESKTOP = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Safari/605.1.15';
assert.equal(M.detectDevice(IPHONE), 'mobile');
assert.equal(M.detectDevice(ANDROID), 'mobile');
assert.equal(M.detectDevice(DESKTOP), 'desktop');
assert.equal(M.detectDevice(undefined), 'desktop');
for (const ua of [
  IPHONE.replace('Safari/604.1', '[FBAN/FBIOS;FBAV/450.0]'), IPHONE + ' Instagram 330.0.0', IPHONE + ' [FB_IAB/Orca-Android;FBAV/1]',
  ANDROID.replace('Pixel 8)', 'Pixel 8; wv)') + ' Instagram 330', IPHONE + ' Snapchat/12.0', IPHONE + ' musical_ly_30.0', ANDROID + ' Messenger',
]) assert.equal(M.detectDevice(ua), 'inapp', ua);

// ---- callback URL encoding
const ID = '3f2b8c1e-9d4a-4e7b-8a61-0c5d2f7e9b10';
const ORIGIN = 'https://donera2.alrahmaborlange.se';
const url = M.buildSwishAppUrl('TOK+/=&?abc', ID, ORIGIN);
assert.equal(M.statusPageUrl(ORIGIN + '/', ID), `${ORIGIN}/donera/status?id=${ID}`);
assert.ok(url.startsWith('swish://paymentrequest?token='));
const q = new URL(url.replace('swish://', 'https://x/'));
assert.equal(q.searchParams.get('token'), 'TOK+/=&?abc', 'token survives encoding');
assert.equal(q.searchParams.get('callbackurl'), `${ORIGIN}/donera/status?id=${ID}`, 'callback decodes back to the exact status URL');
assert.equal(url.split('&').length, 2, 'the callback URL’s own ? and = are escaped, so exactly two params');
assert.ok(url.includes('callbackurl=https%3A%2F%2Fdonera2.alrahmaborlange.se%2Fdonera%2Fstatus%3Fid%3D' + ID));

// ---- fallback logic (fake clock + fake page visibility)
function fakeEnv(visible = true) {
  const e = { visible, timers: [], hidden: [] };
  e.isVisible = () => e.visible;
  e.onHidden = cb => { e.hidden.push(cb); return () => { e.hidden = e.hidden.filter(x => x !== cb); }; };
  e.setTimer = (cb, ms) => { const t = { cb, ms, live: true }; e.timers.push(t); return t; };
  e.clearTimer = t => { if (t) t.live = false; };
  e.fire = () => e.timers.forEach(t => t.live && (t.live = false, t.cb()));
  e.hide = () => { e.visible = false; e.hidden.slice().forEach(cb => cb()); };
  return e;
}
{ // page still visible after 2 s: fallback fires once
  const e = fakeEnv(); let n = 0; M.armOpenFallback(e, () => n++);
  assert.equal(e.timers[0].ms, 2000);
  e.fire(); e.fire(); assert.equal(n, 1);
}
{ // app opened: page went to the background (visibilitychange), no fallback even if the timer later runs
  const e = fakeEnv(); let n = 0; M.armOpenFallback(e, () => n++);
  e.hide(); e.fire(); assert.equal(n, 0);
  assert.equal(e.hidden.length, 0, 'listeners removed');
}
{ // timer fires while the page is hidden (no event delivered): still no fallback
  const e = fakeEnv(); let n = 0; M.armOpenFallback(e, () => n++);
  e.visible = false; e.fire(); assert.equal(n, 0);
}
{ // cancel (retry / unmount)
  const e = fakeEnv(); let n = 0; const cancel = M.armOpenFallback(e, () => n++);
  cancel(); e.fire(); assert.equal(n, 0); assert.equal(e.hidden.length, 0);
}

// ---- status mapping: from the server's status only
assert.equal(M.statusView('confirmed', 0), 'paid');
assert.equal(M.statusView('cancelled', 0), 'cancelled');
assert.equal(M.statusView('failed', 0), 'declined');
assert.equal(M.statusView('pending', 1000), 'waiting');
assert.equal(M.statusView(undefined, 1000), 'waiting');
assert.equal(M.statusView('pending', M.POLL_MAX_MS), 'unconfirmed');
assert.equal(M.statusView('confirmed', M.POLL_MAX_MS + 1), 'paid', 'a late confirmation still wins');
assert.ok(M.POLL_INTERVAL_MS >= 3000 && M.POLL_INTERVAL_MS <= 5000);
assert.equal(M.POLL_MAX_MS, 180000);

// ---- token flow against a mocked Swish server
const SECRET_TOKEN = 'SECRET-PAYMENT-REQUEST-TOKEN-9f3a';
const calls = [];
function fakeHttps(respond) {
  return { Agent: class {}, request(url, opts, cb) {
    const handlers = {}; let body = '';
    const req = { on(ev, fn) { handlers[ev] = fn; return req; }, destroy() {},
      end(payload) { calls.push({ url: String(url), method: opts.method, body: JSON.parse(payload) });
        const res = { statusCode: respond.status, headers: respond.headers || {}, on(ev, fn) { if (ev === 'data') fn(respond.body || ''); if (ev === 'end') setImmediate(fn); } };
        cb(res); } };
    return req;
  } };
}
const diagnostics = load('lib/swish/diagnostics.ts');
const stubs = https => ({ https, '@/lib/swish-commerce': { createSwishAgent: () => ({}), swishBaseUrl: () => 'https://swish.test/api' }, '@/lib/swish/diagnostics': diagnostics });
const logged = []; const orig = { log: console.log, error: console.error, warn: console.warn, info: console.info };
for (const k of Object.keys(orig)) console[k] = (...a) => logged.push(a);

(async () => {
  try {
    const ok = load('lib/swish/client.ts', stubs(fakeHttps({ status: 201, headers: { paymentrequesttoken: SECRET_TOKEN, location: 'https://swish.test/x' } })));
    const created = await ok.createPaymentRequest('A'.repeat(32), { payeePaymentReference: 'REF', callbackUrl: 'https://c', callbackIdentifier: 'C', payeeAlias: '1234679304', amount: '100.00', currency: 'SEK', message: 'Gåva' });
    assert.equal(created.token, SECRET_TOKEN, 'PaymentRequestToken header is read');
    assert.equal(calls[0].method, 'PUT');
    assert.ok(!('payerAlias' in calls[0].body), 'M-commerce request has no payerAlias');

    // server response is exactly { id, token }: no payee alias or number anywhere
    const resp = M.mcommerceResponse(ID, created.token);
    assert.deepEqual(Object.keys(resp).sort(), ['id', 'token']);
    assert.ok(!JSON.stringify(resp).includes('1234679304'));

    // Swish refuses: error carries codes only, never the token; the failure log has none either
    const bad = load('lib/swish/client.ts', stubs(fakeHttps({ status: 422, headers: { paymentrequesttoken: SECRET_TOKEN }, body: JSON.stringify([{ errorCode: 'RP03', errorMessage: 'Callback URL is missing' }]) })));
    const err = await bad.createPaymentRequest('B'.repeat(32), { payeePaymentReference: 'R', callbackUrl: 'https://c', callbackIdentifier: 'C', payeeAlias: '1234679304', amount: '100.00', currency: 'SEK', message: 'x' }).then(() => null, e => e);
    assert.equal(err.status, 422); assert.equal(err.errorCode, 'RP03');
    diagnostics.logSwishFailure({ err, callbackUrl: 'https://x/api/swish/callback/[token]' });
    assert.ok(logged.length > 0 && !JSON.stringify(logged).includes(SECRET_TOKEN), 'token never appears in logs');
  } finally { Object.assign(console, orig); }

  // ---- static guards on the route and the client
  const route = fs.readFileSync('app/api/swish/donate/route.ts', 'utf8');
  const consoleLines = route.split('\n').filter(l => /console\.(log|error|warn|info|debug)/.test(l));
  assert.ok(consoleLines.length > 5);
  for (const l of consoleLines) assert.ok(!/\btoken\b/i.test(l.replace(/pathToken|callbackPathToken\w*/gi, '')), `token in log line: ${l.trim()}`);
  for (const l of route.split('\n').filter(l => l.includes('NextResponse.json('))) assert.ok(!/alias/i.test(l.slice(l.indexOf('NextResponse.json('))), `alias in response: ${l.trim()}`);
  // the existing guards still run before any record or Swish request exists, and mcommerce is rate limited
  const at = s => { const i = route.indexOf(s); assert.ok(i >= 0, s); return i; };
  assert.ok(at('swishCommerceReady()') < at('swish_commerce_enabled') && at('swish_commerce_enabled') < at('swishProductionBlock(') && at('swishProductionBlock(') < at('.from(\'donations\').insert') && at('.from(\'donations\').insert') < at('createPaymentRequest('));
  assert.ok(route.includes("limited(`m:${ip}`"), 'mcommerce per-IP bucket');
  assert.ok(route.includes('mcommerceResponse(donation.id, token)'));
  const form = fs.readFileSync('components/SwishPayForm.tsx', 'utf8');
  assert.ok(form.includes('buildSwishAppUrl(body.token, id, window.location.origin)'));
  assert.ok(!/console\./.test(form), 'client does not log');
  assert.ok(!/useEffect\([^)]*submit/.test(form) && form.includes('onSubmit={submit}'), 'payment only starts from the form submit (donor tap)');
  console.log('swish mcommerce tests passed');
})().catch(e => { Object.assign(console, orig); console.error(e); process.exit(1); });
