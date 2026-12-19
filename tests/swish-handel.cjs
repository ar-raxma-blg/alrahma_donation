const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');

const cache = new Map();
function load(file, mocks = {}) {
  const key = path.resolve(file);
  if (cache.has(key)) return cache.get(key);
  const mod = { exports: {} };
  cache.set(key, mod.exports);
  const code = ts.transpileModule(fs.readFileSync(file, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true, jsx: ts.JsxEmit.ReactJSX } }).outputText;
  new Function('require', 'exports', 'module', code)(id => {
    if (id in mocks) return mocks[id];
    if (id.startsWith('./') || id.startsWith('@/')) {
      const p = id.startsWith('@/') ? id.slice(2) : path.resolve(path.dirname(file), id);
      return load(`${p}.${fs.existsSync(`${p}.ts`) ? 'ts' : 'tsx'}`, mocks);
    }
    return require(id);
  }, mod.exports, mod);
  cache.set(key, mod.exports);
  return mod.exports;
}
const mocks = { 'server-only': {} };
const phone = load('lib/swish/phone.ts', mocks);
const donate = load('lib/swish/donate.ts', mocks);
const readiness = load('lib/swish/readiness.ts', mocks);
const CAMPAIGN = '11111111-1111-4111-8111-111111111111';
const MAIN = '22222222-2222-4222-8222-222222222222';

(async () => {
  // ------------------------------------------------------------ validation
  for (const bad of ['9', '100001', '10.5', '', 'abc', '-10']) assert.notEqual(phone.amountError(bad), null, `amount ${bad} rejected`);
  for (const good of ['10', '100', '100000']) assert.equal(phone.amountError(good), null, `amount ${good} accepted`);
  for (const input of ['0701234567', '+46701234567', '46701234567', '070-123 45 67', ' 070 123 45 67 ']) assert.equal(phone.normalizeSwedishMobile(input), '46701234567', input);
  for (const bad of ['0812345678', '+46812345678', '0701234', '070123456789', 'abc', '', '+4570123456', '4671234768']) assert.equal(phone.normalizeSwedishMobile(bad), null, `non-mobile ${bad} rejected`);
  assert.equal(phone.normalizeSwedishMobile('4671234768', { allowTestAlias: true }), '4671234768', 'MSS test payer only when allowed');

  // --------------------------------------------------------------- schema
  const sch = donate.donateSchema;
  assert.equal(sch.parse({ amountKr: 100, payerPhone: '0701234567' }).payerPhone, '46701234567');
  assert.equal(sch.safeParse({ amountKr: 100, payerPhone: '0812345678' }).success, false);
  assert.equal(sch.safeParse({ amountKr: 100 }).success, false, 'needs campaignId or payerPhone');
  assert.equal(sch.safeParse({ amountKr: 9, payerPhone: '0701234567' }).success, false);

  // ---------------------------------------------- E-commerce request flow
  const config = { env: 'test', payeeAlias: '1234679304', callbackBaseUrl: 'https://cb.example', callbackPathToken: 'T'.repeat(32) };
  function setup({ enabled = true, attempts = 0 } = {}) {
    const calls = { record: [], failed: [], swish: [], payer: [] };
    return {
      calls,
      deps: {
        startRecord: async args => { calls.record.push(args); return { data: { id: 'tx-1', slug: 'al-rahma-main' }, error: null }; },
        markFailed: async (id, reason) => { calls.failed.push([id, reason]); },
        swish: { createPaymentRequest: async (id, body) => { calls.swish.push([id, body]); return { token: null }; } },
        fetchQr: async () => { throw new Error('no QR for phone requests'); },
        config, siteUrl: 'https://site.example',
        commerce: {
          enabled: async () => enabled, homepageCampaignId: async () => MAIN,
          hashPhone: p => `hash:${p}`, recentAttempts: async () => attempts, allowTestAlias: true,
          markPayer: async (id, hash) => { calls.payer.push([id, hash]); }
        }
      }
    };
  }
  const req = { amountKr: 100, payerPhone: '0701234567', campaignId: CAMPAIGN };
  let s = setup();
  let r = await donate.startDonation(s.deps, sch.parse(req), 'session-a');
  assert.equal(r.status, 201);
  assert.deepEqual(r.body.next, { type: 'phone' });
  assert.equal(s.calls.swish[0][1].payerAlias, '46701234567', 'body carries payerAlias');
  assert.equal(s.calls.swish[0][1].amount, '100.00');
  assert.equal(s.calls.record[0].p_campaign, MAIN, 'destination is al-rahma-main, not the client-sent id');
  assert.equal(s.calls.record[0].p_phone, null, 'no clear-text number without SMS consent');
  assert.deepEqual(s.calls.payer, [['tx-1', 'hash:46701234567']], 'hash stored on the transaction (pending_provider via the RPC)');
  assert.equal(JSON.stringify(s.calls.record).includes('46701234567'), false, 'record carries no clear-text number');

  s = setup();
  await donate.startDonation(s.deps, sch.parse({ ...req, consentSms: true }), 's');
  assert.equal(s.calls.record[0].p_phone, '46701234567', 'clear text only with SMS consent');

  // M-commerce is unchanged when no payerPhone is sent.
  s = setup();
  s.deps.swish.createPaymentRequest = async (id, body) => { s.calls.swish.push([id, body]); return { token: 'TOK' }; };
  r = await donate.startDonation(s.deps, sch.parse({ amountKr: 100, campaignId: CAMPAIGN, device: 'mobile' }), 's');
  assert.equal(r.body.next.type, 'app');
  assert.equal('payerAlias' in s.calls.swish[0][1], false);

  // Toggle off in the database: 404, and Swish is never called.
  s = setup({ enabled: false });
  r = await donate.startDonation(s.deps, sch.parse(req), 's');
  assert.equal(r.status, 404);
  assert.equal(s.calls.swish.length + s.calls.record.length, 0);
  s = setup(); delete s.deps.commerce;
  assert.equal((await donate.startDonation(s.deps, sch.parse(req), 's')).status, 404, 'no commerce support at all -> 404');

  // 3 per number per hour: the 4th gets 429 and nothing is created.
  for (const [attempts, status] of [[0, 201], [2, 201], [3, 429]]) {
    s = setup({ attempts });
    r = await donate.startDonation(s.deps, sch.parse(req), 's');
    assert.equal(r.status, status, `${attempts} earlier attempts`);
  }
  assert.equal(r.body.message, 'För många försök med det här numret. Vänta en stund.');
  assert.equal(s.calls.swish.length, 0);

  // The MSS test payer is refused outside the test environment.
  s = setup(); s.deps.commerce.allowTestAlias = false;
  assert.equal((await donate.startDonation(s.deps, sch.parse({ ...req, payerPhone: '4671234768' }), 's')).status, 422);

  // Paused / ended campaign or paused homepage: 409.
  s = setup(); s.deps.startRecord = async () => ({ data: null, error: { code: 'P0409' } });
  assert.equal((await donate.startDonation(s.deps, sch.parse(req), 's')).status, 409);

  // Swish refuses -> failed, not left pending.
  s = setup(); s.deps.swish.createPaymentRequest = async () => { throw new (load('lib/swish/client.ts', { ...mocks, undici: {}, './config': {}, './cert': {} }).SwishError)('rejected', 422, [{ errorCode: 'RP03' }]); };
  r = await donate.startDonation(s.deps, sch.parse(req), 's');
  assert.equal(r.status, 502);
  assert.equal(s.calls.failed.length, 1);

  // --------------------------------------------------- admin readiness
  const pem = require('node:child_process').execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', '/dev/stdout', '-subj', '/CN=t', '-days', '30'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  const b64 = v => Buffer.from(v).toString('base64');
  const env = { INTEGRATION_SWISH_COMMERCE: 'true', SWISH_ENV: 'production', SWISH_PAYEE_ALIAS: '1231234567', SWISH_CERT_PEM_BASE64: b64(pem.slice(pem.indexOf('-----BEGIN CERTIFICATE'))), SWISH_KEY_PEM_BASE64: b64(pem.slice(0, pem.indexOf('-----BEGIN CERTIFICATE'))), SWISH_CALLBACK_PATH_TOKEN: 'a'.repeat(40), NEXT_PUBLIC_SITE_URL: 'https://site.example' };
  assert.deepEqual(readiness.swishCommerceReadiness(env), { ready: true });
  assert.equal(readiness.swishCommerceReadiness({ ...env, INTEGRATION_SWISH_COMMERCE: 'false' }).ready, false, 'flag off');
  assert.equal(readiness.swishCommerceReadiness({ ...env, SWISH_PAYEE_ALIAS: '' }).ready, false, 'payee alias missing');
  assert.equal(readiness.swishCommerceReadiness({ ...env, SWISH_CERT_PEM_BASE64: '' }).ready, false, 'certificate missing');
  assert.equal(readiness.swishCommerceReadiness(env, new Date(Date.now() + 400 * 86_400_000)).ready, false, 'certificate expired');
  assert.equal(JSON.stringify(readiness.swishCommerceReadiness({ ...env, SWISH_PAYEE_ALIAS: '' })).includes('1231234567'), false);

  // ------------------------------------------------------- homepage card
  const t = (lang, key) => key; // translation keys are enough to compare markup
  const renderMocks = { ...mocks, '@/components/TranslationProvider': { useT: () => t } };
  const PaymentQR = load('components/PaymentQR.tsx', renderMocks).default;
  const Baseline = process.env.UPDATE_SNAPSHOT ? load('components/PaymentQRBaseline.tmp.tsx', renderMocks).default : null;
  const bank = { kind: 'bank', rows: [['bankgiro', '123-4567']] };
  const paypal = { kind: 'paypal', imageUrl: 'https://img.example/paypal.png', detail: 'paypal.me/alrahma', href: 'https://paypal.me/alrahma' };
  const staticSwish = { kind: 'swish', imageUrl: 'https://img.example/swish-qr.png', detail: '1231234567' };
  const render = (C, codes) => renderToStaticMarkup(React.createElement(C, { lang: 'sv', codes }));

  // Toggle off: identical to the markup before this change (snapshot taken from the previous PaymentQR).
  const off = render(Baseline || PaymentQR, { swish: staticSwish, paypal, bank });
  const snapshot = 'tests/fixtures/payment-qr-toggle-off.html';
  if (process.env.UPDATE_SNAPSHOT) fs.writeFileSync(snapshot, off);
  assert.equal(off, fs.readFileSync(snapshot, 'utf8'), 'toggle off renders exactly as before (snapshot from the pre-toggle PaymentQR)');
  assert.ok(off.includes('1231234567') && off.includes('swish-qr.png'));

  // Toggle on: form, no 123-number, no static QR; PayPal unchanged.
  const on = render(PaymentQR, { swish: { kind: 'swish', commerce: { campaignId: MAIN, testMode: false } }, paypal, bank });
  assert.ok(on.includes('Betala med Swish') && on.includes('Belopp (kr)') && on.includes('Ditt mobilnummer'));
  assert.ok(on.includes('inputMode="numeric"') || on.includes('inputmode="numeric"'));
  assert.equal(on.includes('1231234567'), false, 'the 123- number is not in the HTML');
  assert.equal(on.includes('swish-qr.png'), false, 'the static Swish QR is not in the HTML');
  assert.equal(on.includes('swishQrAlt') || on.includes('swishNumber') || on.includes('scanSwish'), false, 'no Swish QR alt, Swish Copy button or scan hint');
  const paypalCard = h => h.slice(h.indexOf('>paypal</h3>'));
  assert.equal(paypalCard(on).replace(/\s+/g, ' '), paypalCard(off).replace(/\s+/g, ' '), 'PayPal card unchanged');
  console.log('Swish Handel tests passed.');
})().catch(e => { console.error(e); process.exitCode = 1; });
