const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');
const { PGlite } = require('@electric-sql/pglite');
const cache = new Map();
function load(file, mocks = {}) {
  const key = path.resolve(file);
  if (cache.has(key)) return cache.get(key);
  const mod = { exports: {} };
  cache.set(key, mod.exports);
  const code = ts.transpileModule(fs.readFileSync(file, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true } }).outputText;
  new Function('require', 'exports', 'module', code)(id => {
    if (id in mocks) return mocks[id];
    if (id.startsWith('./') || id.startsWith('@/')) return load(`${id.startsWith('@/') ? id.slice(2) : path.resolve(path.dirname(file), id)}.ts`, mocks);
    return require(id);
  }, mod.exports, mod);
  cache.set(key, mod.exports);
  return mod.exports;
}
const mocks = { 'server-only': {} };
const guards = load('lib/swish/guards.ts', mocks);
const donate = load('lib/swish/donate.ts', mocks);
const { SwishError } = load('lib/swish/client.ts', mocks);
const CAMPAIGN = '11111111-1111-4111-8111-111111111111';

(async () => {
  // ------------------------------------------------------------- guards
  let t = 0;
  const limited = guards.createRateLimiter(10, 60_000, () => t);
  for (let i = 0; i < 10; i++) assert.equal(limited('ip'), false);
  assert.equal(limited('ip'), true, '11th request in a minute is limited');
  assert.equal(limited('other'), false);
  t = 61_000;
  assert.equal(limited('ip'), false, 'window slides');
  assert.equal(guards.isSameOrigin('https://donera.example', 'donera.example'), true);
  assert.equal(guards.isSameOrigin('https://evil.example', 'donera.example', 'https://donera.example'), false);
  assert.equal(guards.isSameOrigin(null, 'donera.example'), false, 'Origin is required');
  assert.deepEqual(guards.SESSION_COOKIE_OPTIONS, { httpOnly: true, secure: true, sameSite: 'lax', path: '/api/swish', maxAge: 3600 });
  assert.ok(guards.isSessionId(guards.newSessionId()) && !guards.isSessionId('abc') && !guards.isSessionId(undefined));
  assert.notEqual(guards.newSessionId(), guards.newSessionId());
  assert.equal(guards.isSameOrigin('https://donera.example', 'internal:3000', 'https://donera.example'), true);
  assert.match(guards.newPaymentReference(), /^[A-Z2-9]{8}$/);
  assert.equal(await guards.verifyTurnstile(undefined, 'x', { swishEnv: 'test' }), true);
  assert.equal(await guards.verifyTurnstile(undefined, 'x', { swishEnv: 'production' }), false);
  assert.equal(await guards.verifyTurnstile(undefined, 'x', { secret: 's', swishEnv: 'test' }), false);
  assert.equal(await guards.verifyTurnstile('tok', 'x', { secret: 's', swishEnv: 'test', fetchFn: async () => ({ json: async () => ({ success: true }) }) }), true);
  assert.equal(await guards.verifyTurnstile('tok', 'x', { secret: 's', swishEnv: 'test', fetchFn: async () => ({ json: async () => ({ success: false }) }) }), false);

  // ------------------------------------------------------------- schema
  const ok = { campaignId: CAMPAIGN, amountKr: 100, device: 'mobile' };
  assert.ok(donate.donateSchema.safeParse(ok).success);
  for (const bad of [{ amountKr: 9 }, { amountKr: 100001 }, { amountKr: 10.5 }, { amountKr: '100' }, { device: 'tablet' }, { campaignId: 'x' }, { donorPhone: 'abc' }])
    assert.equal(donate.donateSchema.safeParse({ ...ok, ...bad }).success, false, JSON.stringify(bad));
  assert.equal(donate.donateSchema.parse({ ...ok, donorPhone: '070-123 45 67' }).donorPhone, '0701234567');

  // ------------------------------------------- flow with mocked Swish + DB
  const config = { env: 'test', payeeAlias: '1234679304', callbackBaseUrl: 'https://cb.example', callbackPathToken: 'T'.repeat(32) };
  function deps(over = {}) {
    const calls = { record: [], failed: [], swish: [] };
    return {
      calls,
      deps: {
        startRecord: async args => { calls.record.push(args); return { data: { id: 'tx-1', slug: 'bygg26' }, error: null }; },
        markFailed: async (id, reason) => { calls.failed.push([id, reason]); },
        swish: { createPaymentRequest: async (id, body) => { calls.swish.push([id, body]); return { token: 'TOK/1' }; } },
        fetchQr: async token => `data:image/svg+xml;base64,${token}`,
        config, siteUrl: 'https://site.example', ...over
      }
    };
  }
  let d = deps();
  let r = await donate.startDonation(d.deps, donate.donateSchema.parse(ok), 'session-a');
  assert.equal(r.status, 201);
  assert.equal(r.body.transactionId, 'tx-1');
  assert.equal(r.body.next.type, 'app');
  assert.equal(r.body.next.url, `swish://paymentrequest?token=TOK%2F1&callbackurl=${encodeURIComponent('https://site.example/donera/status/tx-1')}`);
  const [instruction, body] = d.calls.swish[0];
  assert.match(instruction, /^[0-9A-F]{32}$/);
  assert.equal(body.amount, '100.00'); assert.equal(body.currency, 'SEK'); assert.equal(body.payeeAlias, '1234679304');
  assert.equal(body.message, 'Gåva bygg26');
  assert.equal(body.callbackUrl, `https://cb.example/api/swish/callback/${'T'.repeat(32)}`);
  assert.ok(!('payerAlias' in body), 'M-commerce: no payerAlias');
  assert.match(body.payeePaymentReference, /^[A-Z2-9]{8}$/);
  const rec = d.calls.record[0];
  assert.equal(rec.p_instruction_id, instruction);
  assert.equal(rec.p_reference, body.payeePaymentReference);
  assert.equal(rec.p_callback_hash, guards.sha256Hex(body.callbackIdentifier), 'only the hash is stored');
  assert.notEqual(rec.p_callback_hash, body.callbackIdentifier);
  assert.equal(rec.p_browser_hash, guards.sha256Hex('session-a'));
  assert.deepEqual(d.calls.failed, []);

  d = deps();
  r = await donate.startDonation(d.deps, donate.donateSchema.parse({ ...ok, device: 'desktop' }), 's');
  assert.equal(r.status, 201); assert.deepEqual(r.body.next, { type: 'qr', qrDataUrl: 'data:image/svg+xml;base64,TOK/1' });
  assert.match(await donate.fetchSwishQr('x', 'test'), /^data:image\/svg\+xml;base64,/);
  let qrCall;
  await donate.fetchSwishQr('REAL', 'production', async (url, init) => { qrCall = [url, JSON.parse(init.body)]; return { ok: true, text: async () => '<svg/>' }; });
  assert.deepEqual(qrCall, ['https://mpc.getswish.net/qrg-swish/api/v1/commerce', { token: 'REAL', format: 'svg', size: 300 }]);

  // Campaign errors never reach Swish.
  for (const [code, status] of [['P0409', 409], ['P0002', 404], ['P0422', 422], ['XX000', 503]]) {
    d = deps({ startRecord: async () => ({ data: null, error: { code } }) });
    r = await donate.startDonation(d.deps, donate.donateSchema.parse(ok), 's');
    assert.equal(r.status, status, code); assert.equal(d.calls.swish.length, 0);
  }

  // Swish error: transaction failed, generic message, provider text never leaks.
  d = deps({ swish: { createPaymentRequest: async () => { throw new SwishError('rejected', 422, [{ errorCode: 'RP03', errorMessage: 'Secret provider text' }]); } } });
  r = await donate.startDonation(d.deps, donate.donateSchema.parse(ok), 's');
  assert.equal(r.status, 502); assert.deepEqual(d.calls.failed, [['tx-1', 'RP03']]);
  assert.ok(!JSON.stringify(r.body).includes('RP03') && !JSON.stringify(r.body).includes('Secret'));
  d = deps({ swish: { createPaymentRequest: async () => { throw new SwishError('unavailable', 503); } } });
  r = await donate.startDonation(d.deps, donate.donateSchema.parse(ok), 's');
  assert.equal(r.status, 503); assert.deepEqual(d.calls.failed, [['tx-1', 'swish_unavailable']]);
  assert.equal(r.body.message, 'Swish är tillfälligt överbelastat. Försök igen om en stund.');
  d = deps({ swish: { createPaymentRequest: async () => ({ token: null }) } });
  r = await donate.startDonation(d.deps, donate.donateSchema.parse(ok), 's');
  assert.equal(r.status, 502); assert.deepEqual(d.calls.failed, [['tx-1', 'no_token']]);

  // ---------------------------------------------- database function (PGlite)
  const db = new PGlite();
  await db.exec("create role anon; create role authenticated; create role service_role; create schema auth; create table auth.users(id uuid primary key); create function auth.uid() returns uuid language sql as 'select null::uuid'; create schema storage; create table storage.buckets(id text primary key, name text, public boolean); create publication supabase_realtime;");
  await db.exec(fs.readFileSync('supabase/setup.sql', 'utf8').replace(/create extension if not exists "pgcrypto";/i, ''));
  for (const f of fs.readdirSync('supabase/migrations').filter(f => f.endsWith('.sql')).sort()) await db.exec(fs.readFileSync(`supabase/migrations/${f}`, 'utf8'));
  let n = 0;
  const call = (c, over = {}) => {
    n++;
    const a = { c, amt: 100, inst: null, b: 'browser-1', ins: String(n).padStart(32, 'A'), cb: 'h', ref: `REF${n}`, name: null, phone: null, sms: false, show: false, ...over };
    return db.query('select start_swish_donation($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) r', [a.c, a.amt, a.inst, a.b, a.ins, a.cb, a.ref, a.name, a.phone, a.sms, a.show]);
  };
  const utkast = (await db.query("insert into campaigns (title, slug, goal_sek) values ('Utkast', 'utkast', 1000) returning id")).rows[0].id;
  await assert.rejects(call(utkast), /not accepting/, 'a campaign that does not accept donations is refused');
  await db.exec("insert into campaigns (title, slug, goal_sek, status, accepts_donations) values ('Bygg', 'bygg26', 1000, 'published', true), ('Paus', 'paus', 1000, 'paused', true), ('Slut', 'slut', 1000, 'ended', true), ('Gammal', 'gammal', 1000, 'published', true)");
  await db.exec("update campaigns set starts_on = current_date - 5, ends_on = current_date - 1 where slug = 'gammal'");

  await db.exec("insert into campaigns (slug, title, goal_sek, fund_type, status) values ('al-rahma-main', 'Al-Rahmas huvudinsamling', 1, 'building', 'draft')");
  // al-rahma-main: draft and unlisted, but takes gifts. 100 kr -> pending transaction, not counted.
  const mainRow = (await db.query("select id, status, accepts_donations a, listed l from campaigns where slug = 'al-rahma-main'")).rows[0];
  assert.deepEqual([mainRow.status, mainRow.a, mainRow.l], ['draft', true, false]);
  const mainTx = (await call(mainRow.id, { b: 'main-1', amt: 100 })).rows[0].r;
  assert.deepEqual((await db.query('select status, amount_sek, source, method from transactions where id = $1', [mainTx.id])).rows[0],
    { status: 'pending_provider', amount_sek: 100, source: 'swish_commerce', method: 'swish' });
  // Homepage switched off by the board: 409 (P0409) for the homepage collection only.
  await db.exec("update campaign_settings set is_live = false where id = 'main'");
  await assert.rejects(call(mainRow.id, { b: 'main-2' }), e => e.code === 'P0409', 'homepage paused');
  await db.exec("update campaign_settings set is_live = true where id = 'main'");
  await call(mainRow.id, { b: 'main-3' });
  // Paused main collection: 409.
  await db.exec("update campaigns set status = 'paused' where slug = 'al-rahma-main'");
  await assert.rejects(call(mainRow.id, { b: 'main-4' }), e => e.code === 'P0409', 'paused main collection');
  await db.exec("update campaigns set status = 'draft' where slug = 'al-rahma-main'");
  const id = async s => (await db.query('select id from campaigns where slug = $1', [s])).rows[0].id;
  await db.exec("update campaign_settings set is_live = false where id = 'main'");
  await call(await id('bygg26'), { b: 'homepage-pause-does-not-block-other-campaigns' });
  await db.exec("update campaign_settings set is_live = true where id = 'main'");
  for (const s of ['paus', 'slut', 'gammal']) await assert.rejects(call(await id(s)), /not accepting/, s);
  await assert.rejects(call('99999999-9999-4999-8999-999999999999'), /Unknown campaign/);
  const bygg = await id('bygg26');
  await assert.rejects(call(bygg, { amt: 9 }), /Invalid amount/);

  const total = async () => (await db.query("select coalesce(sum(amount_sek),0)::int s from transactions where status = 'confirmed'")).rows[0].s;
  const before = await total();
  const one = (await call(bygg, { b: 'sess-x', name: 'Ahmed Ali', phone: '+46701234567', sms: true, show: true })).rows[0].r;
  assert.equal(one.slug, 'bygg26');
  let row = (await db.query('select * from transactions where id = $1', [one.id])).rows[0];
  assert.equal(row.status, 'pending_provider'); assert.equal(row.method, 'swish');
  assert.equal(row.display_name, 'Ahmed'); assert.equal(row.consent_show_name, true); assert.ok(row.donor_id);
  assert.equal(await total(), before, 'pending never counts toward totals');
  const consents = (await db.query('select purpose, granted from donor_consents where donor_id = $1 order by purpose', [row.donor_id])).rows;
  assert.deepEqual(consents, [{ purpose: 'contact_sms', granted: true }, { purpose: 'show_first_name', granted: true }, { purpose: 'storage', granted: true }]);

  // A second click in the same session replaces the first; other sessions are untouched.
  const other = (await call(bygg, { b: 'sess-y' })).rows[0].r;
  const two = (await call(bygg, { b: 'sess-x' })).rows[0].r;
  const states = Object.fromEntries((await db.query('select id, status, failure_reason from transactions where id in ($1,$2,$3)', [one.id, other.id, two.id])).rows.map(x => [x.id, x]));
  assert.equal(states[one.id].status, 'cancelled'); assert.equal(states[one.id].failure_reason, 'replaced');
  assert.equal(states[two.id].status, 'pending_provider'); assert.equal(states[other.id].status, 'pending_provider');
  assert.equal((await db.query("select count(*)::int n from transactions where browser_hash = 'sess-x' and status = 'pending_provider'")).rows[0].n, 1);

  // No consent: no phone stored, no name shown.
  const anon = (await call(bygg, { b: 'sess-z', name: 'Hidden Person', phone: '+46700000000' })).rows[0].r;
  row = (await db.query('select * from transactions where id = $1', [anon.id])).rows[0];
  assert.equal(row.display_name, null); assert.equal(row.donor_id, null); assert.equal(row.consent_show_name, false);
  assert.equal(await total(), before, 'still nothing counted');

  // Instalments must belong to this campaign's active pledge.
  await assert.rejects(call(bygg, { b: 'sess-i', inst: '99999999-9999-4999-8999-999999999999' }), /Invalid instalment/);

  // Not callable by the public.
  const sig = 'start_swish_donation(uuid,integer,uuid,text,text,text,text,text,text,boolean,boolean)';
  const priv = (await db.query(`select has_function_privilege('anon','${sig}','execute') a, has_function_privilege('service_role','${sig}','execute') s`)).rows[0];
  assert.deepEqual(priv, { a: false, s: true });
  await db.close();
  console.log('Swish donate: guards, validation, Swish call shape, errors, campaign gate, one pending per session and privacy assertions passed. No real Swish calls.');
})().catch(e => { console.error(e); process.exit(1); });
