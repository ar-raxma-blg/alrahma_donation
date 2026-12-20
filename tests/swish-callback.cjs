const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');
const cache = new Map();
function load(file, mocks = {}) {
  const key = path.resolve(file);
  if (cache.has(key)) return cache.get(key);
  const mod = { exports: {} };
  cache.set(key, mod.exports);
  const code = ts.transpileModule(fs.readFileSync(file, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true } }).outputText;
  new Function('require', 'exports', 'module', code)(id => {
    if (id in mocks) return mocks[id];
    if (id.startsWith('./')) return load(`${path.resolve(path.dirname(file), id)}.ts`, mocks);
    return require(id);
  }, mod.exports, mod);
  cache.set(key, mod.exports);
  return mod.exports;
}
const mocks = { 'server-only': {} };
const r = load('lib/swish/reconcile.ts', mocks);
const { SwishError } = load('lib/swish/client.ts', mocks);
const { sha256Hex } = load('lib/swish/guards.ts', mocks);

const ID = 'A'.repeat(32), TOKEN = 'T'.repeat(40), IDENT = 'ident-1234';
function makeDeps(over = {}) {
  const calls = { confirm: [], finish: [], security: [], getStatus: 0, logs: [] };
  let nowMs = Date.parse('2026-12-20T12:00:05Z');
  const deps = {
    callbackPathToken: TOKEN,
    getStatus: async () => { calls.getStatus++; return { id: ID, status: 'PAID', paymentReference: 'PAYREF', amount: 100 }; },
    confirm: async a => { calls.confirm.push(a); return 'confirmed'; },
    finish: async (...a) => { calls.finish.push(a); },
    findByInstruction: async id => id === ID ? { id: 'tx-1', callback_hash: sha256Hex(IDENT), created_at: '2026-12-20T12:00:00Z' } : null,
    securityEvent: async (k, d) => { calls.security.push([k, d]); },
    now: () => new Date(nowMs), log: m => calls.logs.push(m),
    setNow: ms => { nowMs = ms; },
    ...over
  };
  return { deps, calls };
}

(async () => {
  // ------------------------------------------------------------- backoff
  assert.deepEqual([...r.BACKOFF_SECONDS], [10, 20, 40, 80, 160]);
  for (const [done, base] of [[0, 10], [1, 20], [2, 40], [3, 80], [4, 160], [9, 160]]) {
    assert.equal(r.backoffSeconds(done, () => 0), base * 0.8);
    assert.equal(r.backoffSeconds(done, () => 0.5), base);
    assert.ok(Math.abs(r.backoffSeconds(done, () => 1) - base * 1.2) < 1e-9);
  }

  // ------------------------------------------------------------ callback
  r.__resetCallbackLogForTests();
  let t = makeDeps();
  const ok = await r.handleCallback(t.deps, TOKEN, { callbackidentifier: IDENT }, { id: ID, status: 'PAID', amount: '100.00' });
  assert.deepEqual(ok, { status: 200, outcome: 'confirmed' });
  assert.equal(t.calls.confirm.length, 1);
  assert.equal(t.calls.confirm[0].paymentReference, 'PAYREF');
  assert.equal(t.calls.confirm[0].amountKr, 100);
  assert.equal(t.calls.logs.filter(m => m.includes('callback shape')).length, 1);
  assert.ok(!t.calls.logs.join().includes(IDENT), 'values are never logged');
  // identifier in the body works too
  assert.equal((await r.handleCallback(makeDeps().deps, TOKEN, {}, { id: ID, callbackIdentifier: IDENT })).status, 200);

  // forged: wrong path token, wrong / missing identifier, unknown id, garbage body
  t = makeDeps();
  assert.equal((await r.handleCallback(t.deps, 'x'.repeat(40), { callbackidentifier: IDENT }, { id: ID })).status, 404);
  assert.equal((await r.handleCallback(t.deps, TOKEN, { callbackidentifier: 'wrong' }, { id: ID })).status, 401);
  assert.equal((await r.handleCallback(t.deps, TOKEN, {}, { id: ID })).status, 401);
  assert.equal((await r.handleCallback(t.deps, TOKEN, { callbackidentifier: IDENT }, { id: 'B'.repeat(32) })).status, 404);
  assert.equal((await r.handleCallback(t.deps, TOKEN, {}, null)).status, 400);
  assert.equal((await r.handleCallback(t.deps, TOKEN, {}, { id: 'short' })).status, 400);
  assert.equal(t.calls.getStatus, 0, 'rejected callbacks never reach Swish');
  assert.equal(t.calls.confirm.length, 0);
  assert.deepEqual(t.calls.security.map(s => s[0]), ['swish.callback_rejected', 'swish.callback_rejected', 'swish.callback_unknown']);

  // body says PAID but Swish says CREATED -> not confirmed
  t = makeDeps({ getStatus: async () => ({ id: ID, status: 'CREATED' }) });
  const mismatch = await r.handleCallback(t.deps, TOKEN, { callbackidentifier: IDENT }, { id: ID, status: 'PAID' });
  assert.deepEqual(mismatch, { status: 200, outcome: 'pending' });
  assert.equal(t.calls.confirm.length, 0);

  // DECLINED -> failed, CANCELLED -> cancelled
  t = makeDeps({ getStatus: async () => ({ id: ID, status: 'DECLINED' }) });
  await r.handleCallback(t.deps, TOKEN, { callbackidentifier: IDENT }, { id: ID });
  assert.deepEqual(t.calls.finish[0].slice(0, 2), [ID, 'failed']);
  t = makeDeps({ getStatus: async () => ({ id: ID, status: 'CANCELLED' }) });
  await r.handleCallback(t.deps, TOKEN, { callbackidentifier: IDENT }, { id: ID });
  assert.deepEqual(t.calls.finish[0].slice(0, 2), [ID, 'cancelled']);

  // Swish unreachable or database failure -> 500 so Swish retries
  t = makeDeps({ getStatus: async () => { throw new SwishError('network'); } });
  assert.equal((await r.handleCallback(t.deps, TOKEN, { callbackidentifier: IDENT }, { id: ID })).status, 500);
  t = makeDeps({ confirm: async () => { throw new Error('db'); } });
  assert.equal((await r.handleCallback(t.deps, TOKEN, { callbackidentifier: IDENT }, { id: ID })).status, 500);

  // ------------------------------------------------- lazy check / cron
  const tx = { id: 'tx-1', instruction_id: ID, status: 'pending_provider', created_at: '2026-12-20T12:00:00Z' };
  // only claims when due: a poll every 2 s makes at most one Swish call
  let claimable = true;
  t = makeDeps({ claim: async () => { if (!claimable) return null; claimable = false; return tx; }, dueIds: async () => [], sleep: async () => {} });
  for (let i = 0; i < 10; i++) await r.lazyCheck(t.deps, 'tx-1');
  assert.equal(t.calls.getStatus, 1, 'status polling never calls Swish more often than the backoff allows');
  assert.equal(t.calls.confirm.length, 1);

  // expiry: still CREATED after 15 min -> cancelled/expired; before that stays pending
  t = makeDeps({ getStatus: async () => ({ id: ID, status: 'CREATED' }) });
  assert.equal(await r.checkTransaction(t.deps, tx), 'pending');
  t.deps.setNow(Date.parse('2026-12-20T12:16:00Z'));
  assert.equal(await r.checkTransaction(t.deps, tx), 'expired');
  assert.deepEqual(t.calls.finish[0], [ID, 'cancelled', 'expired']);
  // 404 after 15 min also expires; a Swish error before that is swallowed
  t = makeDeps({ getStatus: async () => { throw new SwishError('not_found', 404); } });
  assert.equal(await r.checkTransaction(t.deps, tx), 'error');
  t.deps.setNow(Date.parse('2026-12-20T12:16:00Z'));
  assert.equal(await r.checkTransaction(t.deps, tx), 'expired');

  // cron: batch of 50, 1 s apart
  const ids = Array.from({ length: 70 }, (_, i) => `id-${i}`);
  const slept = [];
  t = makeDeps({ dueIds: async () => ids, claim: async id => ({ ...tx, id }), sleep: async ms => { slept.push(ms); } });
  const summary = await r.reconcileDue(t.deps);
  assert.deepEqual(summary, { due: 70, checked: 50, confirmed: 50, expired: 0 });
  assert.equal(slept.length, 49);
  assert.ok(slept.every(ms => ms >= 1000));

  console.log('swish callback tests passed');
})().catch(e => { console.error(e); process.exit(1); });
