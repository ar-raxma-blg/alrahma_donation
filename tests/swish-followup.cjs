const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');
const { NextRequest } = require('next/server');
function load(file, mocks = {}) {
  const mod = { exports: {} };
  const code = ts.transpileModule(fs.readFileSync(file, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true } }).outputText;
  new Function('require', 'exports', 'module', code)(id => {
    if (id in mocks) return mocks[id];
    if (id.startsWith('@/')) return load(`${id.slice(2)}.ts`, mocks);
    return require(id);
  }, mod.exports, mod);
  return mod.exports;
}
const M = load('lib/swish/mcommerce.ts');
const S = load('lib/swish/session.ts');
const ENV = { SUPABASE_SECRET_KEY: 'unit-test-secret', NODE_ENV: 'production' };

// ============================================================ 1. polling with backoff
function pollEnv(visible = true) {
  const e = { t: 0, visible, timers: [], subs: [] };
  e.isVisible = () => e.visible; e.now = () => e.t;
  e.onVisibility = cb => { e.subs.push(cb); return () => { e.subs = e.subs.filter(x => x !== cb); }; };
  e.setTimer = (cb, ms) => { const h = { cb, at: e.t + ms, ms, live: true }; e.timers.push(h); return h; };
  e.clearTimer = h => { if (h) h.live = false; };
  e.setVisible = v => { e.visible = v; e.subs.slice().forEach(cb => cb(v)); };
  // advance the fake clock to the next live timer and run it
  e.next = async () => { const h = e.timers.find(x => x.live); if (!h) return false; h.live = false; e.t = h.at; h.cb(); await tick(); return h.ms; };
  return e;
}
const tick = () => new Promise(r => setImmediate(r));
assert.deepEqual([0, 1, 2, 3, 4, 20].map(M.pollDelay), [2000, 3000, 5000, 10000, 10000, 10000]);
(async () => {
  { // immediate check, then 2 s, 3 s, 5 s, then every 10 s
    const e = pollEnv(); const seen = [];
    M.startPolling(e, async el => { seen.push(el); return false; });
    await tick(); assert.deepEqual(seen, [0], 'immediate check');
    const delays = []; for (let i = 0; i < 6; i++) delays.push(await e.next());
    assert.deepEqual(delays, [2000, 3000, 5000, 10000, 10000, 10000]);
    assert.deepEqual(seen, [0, 2000, 5000, 10000, 20000, 30000, 40000]);
  }
  { // stops on a final status
    const e = pollEnv(); let n = 0;
    M.startPolling(e, async () => ++n === 3);
    await tick(); await e.next(); await e.next();
    assert.equal(n, 3); assert.equal(await e.next(), false, 'no timer left');
  }
  { // pauses while hidden, checks at once on return and restarts the schedule
    const e = pollEnv(); const seen = [];
    M.startPolling(e, async el => { seen.push(el); return false; });
    await tick(); await e.next(); await e.next(); await e.next(); // 0, 2000, 5000, 10000 -> next delay is 10 s
    const before = seen.length;
    e.setVisible(false); assert.equal(e.timers.filter(x => x.live).length, 0, 'timer cleared while hidden');
    e.t += 60000; await tick(); assert.equal(seen.length, before, 'no requests while hidden');
    e.setVisible(true); await tick(); assert.equal(seen.length, before + 1, 'immediate check on return');
    assert.equal(await e.next(), 2000, 'schedule restarts at 2 s');
  }
  { // starts paused when the page is hidden at the start
    const e = pollEnv(false); let n = 0; M.startPolling(e, async () => (n++, false));
    await tick(); assert.equal(n, 0); e.setVisible(true); await tick(); assert.equal(n, 1);
  }
  { // gives up after 3 minutes with one last check at exactly 3 min
    const e = pollEnv(); const seen = []; M.startPolling(e, async el => { seen.push(el); return false; });
    await tick(); while (await e.next());
    assert.equal(seen[seen.length - 1], M.POLL_MAX_MS); assert.ok(seen.every(x => x <= M.POLL_MAX_MS));
    assert.equal(M.statusView('pending', M.POLL_MAX_MS), 'unconfirmed');
  }
  { // returning after the 3 minutes: one check, then stop
    const e = pollEnv(); let n = 0; M.startPolling(e, async () => (n++, false));
    await tick(); e.setVisible(false); e.t += 5 * 60000; e.setVisible(true); await tick();
    assert.equal(n, 2); assert.equal(await e.next(), false);
  }
  { // a failing check does not kill polling
    const e = pollEnv(); let n = 0; M.startPolling(e, async () => { n++; throw new Error('net'); });
    await tick(); await e.next(); assert.equal(n, 2);
  }

  // ============================================================ 2. fallback after 4 s + token reuse
  assert.equal(M.OPEN_FALLBACK_MS, 4000);
  assert.equal(M.canReuseToken(0, 149_999), true);
  assert.equal(M.canReuseToken(0, 150_000), false);
  assert.equal(M.canReuseToken(1000, 500), false, 'clock going backwards is not trusted');
  const form = fs.readFileSync('components/SwishPayForm.tsx', 'utf8');
  assert.ok(/function retryOpen\(\)[\s\S]*canReuseToken\(issued\.at, Date\.now\(\)\)[\s\S]*openApp\(issued\.id, issued\.token\)[\s\S]*void submit\(\)/.test(form), 'retry reuses a young token, else creates a new request');
  assert.ok(form.includes('issuedRef.current = { id, token: body.token, at: Date.now() }'));
  assert.ok(!/localStorage|sessionStorage|console\./.test(form), 'token stays in memory');
  const i18n = fs.readFileSync('lib/i18n.ts', 'utf8');
  assert.ok(i18n.includes("swishNotOpened: 'Öppnades inte Swish? Tryck här för att försöka igen'"));
  assert.ok(i18n.includes("swishTimeout: 'Vi bekräftar din gåva, du kan stänga sidan. Den syns i totalen inom några minuter.'"));
  const statusClient = fs.readFileSync('app/donera/status/StatusClient.tsx', 'utf8');
  assert.ok(statusClient.includes("view === 'unconfirmed' ? t(lang, 'swishTimeout')") && statusClient.includes('startPolling(browserPollEnv()'));

  // ============================================================ 3. signed session cookie
  const c = S.newSessionCookie(ENV);
  assert.equal(S.readSession(c.value, ENV), c.id);
  const [id, sig] = c.value.split('.');
  for (const bad of [undefined, '', id, `${id}.`, `${id}.${sig}x`, `${id}.${sig.slice(1)}`, `x${id}.${sig}`, `${id}.${sig}.z`, 'a.b'])
    assert.equal(S.readSession(bad, ENV), null, String(bad));
  assert.equal(S.readSession(c.value, { SUPABASE_SECRET_KEY: 'other' }), null, 'signed with the server secret');
  assert.notEqual(S.newSessionCookie(ENV).id, c.id);
  assert.equal(S.sessionHash(c.id).length, 64); assert.ok(!S.sessionHash(c.id).includes(c.id));
  assert.deepEqual([S.SESSION_MAX_STARTS, S.SESSION_WINDOW_MS, S.IP_MAX, S.IP_WINDOW_MS], [3, 600000, 100, 600000]);
  assert.deepEqual(S.sessionCookieOptions(ENV), { httpOnly: true, secure: true, sameSite: 'lax', path: '/api/swish', maxAge: 2592000 });
  { let t = 0; const lim = S.createLimiter(() => t);
    for (let i = 0; i < 100; i++) assert.equal(lim('ip:1', 100, 600000), false);
    assert.equal(lim('ip:1', 100, 600000), true, '101st in 10 min is refused');
    assert.equal(lim('ip:2', 100, 600000), false, 'other IPs unaffected');
    t = 600001; assert.equal(lim('ip:1', 100, 600000), false, 'window slides'); }

  // ============================================================ 4. donate route: session limit, IP limit, logging
  const db = makeDb({ campaign_settings: [{ id: 'main', swish_commerce_enabled: true, is_live: true }], donations: [], swish_payments: [] });
  const logs = []; const origErr = console.error; console.error = (...a) => logs.push(a);
  process.env.SWISH_PAYEE_ALIAS = '1234679304'; process.env.SWISH_CALLBACK_PATH_TOKEN = 'p'.repeat(40); process.env.CALLBACK_BASE_URL = 'https://donera2.example.se';
  process.env.SUPABASE_SECRET_KEY = 'unit-test-secret'; process.env.NODE_ENV = 'test'; delete process.env.SWISH_ENV;
  let created = 0;
  const mocks = { '@/lib/supabase/server': { supabaseAdmin: () => db }, '@/lib/swish-commerce': { swishCommerceReady: () => true, logSwishConfigIssues() {} },
    '@/lib/swish/client': { SwishError: class extends Error { constructor(s, c) { super('x'); this.status = s; this.errorCode = c; } }, createPaymentRequest: async () => ({ token: 'TOK' + (++created) }) } };
  const route = load('app/api/swish/donate/route.ts', mocks);
  const post = (body, cookie, ip = '203.0.113.5') => route.POST(new NextRequest('http://localhost/api/swish/donate', { method: 'POST', body: JSON.stringify(body), headers: { 'x-forwarded-for': ip, ...(cookie ? { cookie: `swish_sid=${cookie}` } : {}) } }));
  const refused = () => logs.filter(l => l[0] === '[swish] create refused').map(l => l[1]);

  const first = await post({ amountKr: 100, flow: 'mcommerce' });
  assert.equal(first.status, 200);
  assert.deepEqual(await first.json(), { id: db.t.donations[0].id, token: 'TOK1' });
  const setCookie = first.headers.get('set-cookie');
  assert.match(setCookie, /swish_sid=/); assert.match(setCookie, /HttpOnly/i); assert.match(setCookie, /Path=\/api\/swish/); assert.match(setCookie, /SameSite=lax/i);
  const cookieValue = decodeURIComponent(setCookie.match(/swish_sid=([^;]+)/)[1]);
  assert.ok(S.readSession(cookieValue, ENV), 'cookie is validly signed');
  assert.equal(db.t.swish_payments[0].payer_phone_hash, S.sessionHash(S.readSession(cookieValue, ENV)), 'session hash stored, not the id');
  assert.equal((await post({ amountKr: 100, flow: 'mcommerce' }, cookieValue)).status, 200);
  assert.equal((await post({ amountKr: 100, flow: 'mcommerce' }, cookieValue)).status, 200);
  const fourth = await post({ amountKr: 100, flow: 'mcommerce' }, cookieValue);
  assert.equal(fourth.status, 429, '4th start in 10 min from the same session');
  assert.deepEqual(refused().at(-1), { reason: 'rate_limited', scope: 'session' });
  assert.equal(db.t.swish_payments.length, 3, 'nothing created for the refused request');
  // another device, same IP: fine (shared Wi-Fi)
  assert.equal((await post({ amountKr: 100, flow: 'mcommerce' }, undefined, '203.0.113.5')).status, 200);
  // after the window the same session can start again
  db.t.swish_payments.forEach(r => { r.created_at = new Date(Date.now() - 11 * 60000).toISOString(); });
  assert.equal((await post({ amountKr: 100, flow: 'mcommerce' }, cookieValue)).status, 200);
  // a forged cookie is treated as no cookie (gets a fresh session)
  const forged = await post({ amountKr: 100, flow: 'mcommerce' }, `${S.readSession(cookieValue, ENV)}.AAAA`);
  assert.equal(forged.status, 200); assert.match(forged.headers.get('set-cookie'), /swish_sid=/);
  // per-IP: 100 per 10 min, then refused with scope ip (requests refused before any record is made)
  const ipRoute = load('app/api/swish/donate/route.ts', mocks);
  for (let i = 0; i < 100; i++) { const r = await ipRoute.POST(new NextRequest('http://localhost/api/swish/donate', { method: 'POST', body: '{', headers: { 'x-forwarded-for': '198.51.100.9' } })); assert.equal(r.status, 400); }
  const over = await ipRoute.POST(new NextRequest('http://localhost/api/swish/donate', { method: 'POST', body: '{', headers: { 'x-forwarded-for': '198.51.100.9' } }));
  assert.equal(over.status, 429); assert.deepEqual(refused().at(-1), { reason: 'rate_limited', scope: 'ip' });
  // per phone keeps working, with the same log shape
  const phone = { amountKr: 100, flow: 'ecommerce', payerPhone: '0701234567' };
  for (let i = 0; i < 3; i++) assert.equal((await post(phone, undefined, '203.0.113.77')).status, 200);
  assert.equal((await post(phone, undefined, '203.0.113.77')).status, 429);
  assert.deepEqual(refused().at(-1), { reason: 'rate_limited', scope: 'phone' });
  // the token is never logged
  assert.ok(!JSON.stringify(logs).includes('TOK'), 'token not logged');
  console.error = origErr;

  // ============================================================ 5. status route: lost callback
  process.env.SWISH_ENV = 'test';
  const iid = 'A'.repeat(32), donation = '3f2b8c1e-9d4a-4e7b-8a61-0c5d2f7e9b10';
  const mkPayment = ageMs => ({ id: 'p1', donation_id: donation, status: 'pending', amount_sek: 100, error_code: null, instruction_id: iid, created_at: new Date(Date.now() - ageMs).toISOString(), updated_at: new Date(Date.now() - ageMs).toISOString() });
  let swishCalls = []; let swishStatus = { id: iid, status: 'PAID', amount: 100, paymentReference: 'REF1' };
  function statusRoute(rows) {
    const sdb = makeDb({ swish_payments: rows, donations: [{ id: donation }] }, { rpc: (name, args) => { sdb.rpcs.push([name, args]); return { error: null }; } });
    sdb.rpcs = [];
    const r = load('app/api/swish/status/[donationId]/route.ts', { '@/lib/supabase/server': { supabaseAdmin: () => sdb }, '@/lib/swish-commerce': { swishCommerceReady: () => true },
      '@/lib/swish/client': { getPaymentRequest: async id => { swishCalls.push(id); if (swishStatus instanceof Error) throw swishStatus; return swishStatus; } } });
    const get = async () => { const res = await r.GET(new NextRequest(`http://localhost/api/swish/status/${donation}`), { params: Promise.resolve({ donationId: donation }) }); return { res, body: await res.json() }; };
    return { get, sdb };
  }
  { // young payment: no Swish call
    const { get, sdb } = statusRoute([mkPayment(5000)]);
    const { res, body } = await get();
    assert.equal(res.headers.get('cache-control'), 'no-store'); assert.deepEqual(body, { status: 'pending' }); assert.equal(swishCalls.length, 0);
    assert.equal(sdb.queries, 1, 'one query on the common path');
  }
  { // older than 15 s: exactly one Swish GET, settled through settle_swish_donation, then confirmed
    swishCalls = []; const { get, sdb } = statusRoute([mkPayment(20000)]);
    const { body } = await get();
    assert.deepEqual(body, { status: 'confirmed' }); assert.deepEqual(swishCalls, [iid]);
    assert.deepEqual(sdb.rpcs[0], ['settle_swish_donation', { p_donation: donation, p_state: 'confirmed', p_ref: 'REF1' }]);
    assert.equal(sdb.t.swish_payments[0].status, 'confirmed');
    swishCalls = []; await get(); assert.equal(swishCalls.length, 0, 'settled: no more Swish calls');
  }
  { // still pending at Swish: next poll within 10 s does NOT call Swish again; after 10 s it does
    swishCalls = []; swishStatus = { id: iid, status: 'CREATED', amount: 100 };
    const { get, sdb } = statusRoute([mkPayment(20000)]);
    assert.equal((await get()).body.status, 'pending'); assert.equal(swishCalls.length, 1);
    for (let i = 0; i < 5; i++) assert.equal((await get()).body.status, 'pending');
    assert.equal(swishCalls.length, 1, 'at most one check per 10 s');
    sdb.t.swish_payments[0].updated_at = new Date(Date.now() - 10_001).toISOString();
    await get(); assert.equal(swishCalls.length, 2);
    // concurrent polls: the atomic claim lets exactly one through
    sdb.t.swish_payments[0].updated_at = new Date(Date.now() - 11_000).toISOString(); swishCalls = [];
    await Promise.all([get(), get(), get()]); assert.equal(swishCalls.length, 1);
  }
  { // declined / cancelled at Swish; amount mismatch is never counted; Swish down keeps it pending
    for (const [st, want] of [['DECLINED', 'failed'], ['CANCELLED', 'cancelled']]) {
      swishStatus = { id: iid, status: st, amount: 100 }; const { get } = statusRoute([mkPayment(20000)]);
      assert.equal((await get()).body.status, want);
    }
    swishStatus = { id: iid, status: 'PAID', amount: 5 }; const mism = statusRoute([mkPayment(20000)]);
    const origE = console.error; console.error = () => {}; assert.equal((await mism.get()).body.status, 'pending'); console.error = origE;
    swishStatus = new Error('down'); const down = statusRoute([mkPayment(20000)]);
    assert.equal((await down.get()).body.status, 'pending');
  }
  { // unknown / invalid ids
    const { sdb } = statusRoute([]); const r = load('app/api/swish/status/[donationId]/route.ts', { '@/lib/supabase/server': { supabaseAdmin: () => sdb }, '@/lib/swish-commerce': { swishCommerceReady: () => true }, '@/lib/swish/client': { getPaymentRequest: async () => { throw new Error('no'); } } });
    assert.equal((await r.GET(new NextRequest('http://x/'), { params: Promise.resolve({ donationId: 'nope' }) })).status, 404);
    assert.equal((await r.GET(new NextRequest('http://x/'), { params: Promise.resolve({ donationId: donation }) })).status, 404);
  }
  const src = fs.readFileSync('app/api/swish/status/[donationId]/route.ts', 'utf8');
  assert.ok(!/createPaymentRequest/.test(src + fs.readFileSync('lib/swish/status.ts', 'utf8')), 'status path never creates a payment request');
  assert.ok(fs.readFileSync('lib/swish/status.ts', 'utf8').includes('settlePayment(db, row, real)'), 'same settle function as the callback');
  console.log('swish follow-up tests passed');
})().catch(e => { console.error(e); process.exit(1); });

// Minimal in-memory Supabase stand-in: select/insert/update with eq/neq/gte/lte/in, count heads, single/maybeSingle.
function makeDb(tables, { rpc } = {}) {
  const t = JSON.parse(JSON.stringify(tables)); let seq = 0;
  const api = { t, queries: 0, rpcs: [], rpc: async (n, a) => (rpc ? rpc(n, a) : { error: null }) };
  api.from = name => {
    const st = { op: 'select', filters: [], vals: null, count: false, head: false };
    const rows = () => (t[name] || []).filter(r => st.filters.every(f => f(r)));
    const q = {
      select(_c, o) { if (st.op === 'select') { st.op = 'select'; api.queries++; } st.count = !!o?.count; st.head = !!o?.head; return q; },
      insert(v) { st.op = 'insert'; st.vals = v; return q; }, update(v) { st.op = 'update'; st.vals = v; return q; },
      eq(k, v) { st.filters.push(r => r[k] === v); return q; }, neq(k, v) { st.filters.push(r => r[k] !== v); return q; },
      gte(k, v) { st.filters.push(r => r[k] >= v); return q; }, lte(k, v) { st.filters.push(r => r[k] <= v); return q; },
      in(k, vs) { st.filters.push(r => vs.includes(r[k])); return q; },
      single: async () => { const r = run(); return { data: r.data?.[0] ?? null, error: null }; },
      maybeSingle: async () => { const r = run(); return { data: r.data?.[0] ?? null, error: null }; },
      then: (res, rej) => Promise.resolve(run()).then(res, rej)
    };
    function run() {
      if (st.op === 'insert') { const row = { id: `${name}-${++seq}`.replace(/^donations-/, '9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6d'.slice(0, 31) + String(seq).padStart(5, '0')), created_at: new Date().toISOString(), updated_at: new Date().toISOString(), status: 'pending', ...st.vals }; (t[name] ||= []).push(row); return { data: [row], error: null }; }
      if (st.op === 'update') { const hit = rows(); hit.forEach(r => Object.assign(r, st.vals)); return { data: hit.map(r => ({ id: r.id })), error: null }; }
      const hit = rows(); return st.head ? { count: hit.length, data: null, error: null } : { data: hit, count: hit.length, error: null };
    }
    return q;
  };
  return api;
}
