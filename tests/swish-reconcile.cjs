const assert = require('node:assert/strict');
const fs = require('node:fs');
const ts = require('typescript');
const scope = {};
const stubs = { '@/lib/swish/client': { getPaymentRequest() {} }, '@/lib/swish/confirm': { settlePayment() {}, isExpiredByUs: p => p.status === 'cancelled' && p.error_code === 'EXPIRED' } };
new Function('exports', 'require', ts.transpileModule(fs.readFileSync('lib/swish/reconcile.ts', 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } }).outputText)(scope, id => stubs[id]);
const { reconcile, MIN_AGE_MS, EXPIRE_AFTER_MS, LATE_PAID_WINDOW_MS, BATCH, SPACING_MS } = scope;

const NOW = Date.parse('2026-12-22T12:00:00Z');
const row = (id, ageMs) => ({ id, donation_id: `d-${id}`, status: 'pending', amount_sek: 100, instruction_id: id.toUpperCase(), created_at: new Date(NOW - ageMs).toISOString() });
function deps(rows, outcomes, extra = {}) {
  const calls = { list: [], settled: [], expired: [], sleeps: [] };
  return { calls, d: {
    list: async (iso, lateIso, limit) => { calls.list.push([iso, limit, lateIso]); return rows; },
    getStatus: async id => { if (outcomes[id] === 'throw') throw new Error('network'); return { id, status: 'X' }; },
    settle: async r => { calls.settled.push(r.id); return outcomes[r.instruction_id] ?? 'pending'; },
    expire: async r => { calls.expired.push(r.id); },
    now: () => NOW, sleep: async ms => { calls.sleeps.push(ms); }, ...extra
  } };
}

(async () => {
  // Lists only payments older than MIN_AGE_MS, capped at BATCH.
  let t = deps([], {});
  assert.deepEqual(await reconcile(t.d), { checked: 0, confirmed: 0, closed: 0, expired: 0, errors: 0 });
  assert.equal(t.calls.list[0][0], new Date(NOW - MIN_AGE_MS).toISOString());
  assert.equal(t.calls.list[0][1], BATCH);
  assert.equal(t.calls.list[0][2], new Date(NOW - LATE_PAID_WINDOW_MS).toISOString());

  // Mixed outcomes, spacing between Swish calls, only stale pending payments expire.
  t = deps([row('a', 120_000), row('b', 120_000), row('c', 120_000), row('d', EXPIRE_AFTER_MS + 1000), row('e', 120_000), row('f', 120_000)],
    { A: 'confirmed', B: 'failed', C: 'cancelled', E: 'error', F: 'throw' });
  const r = await reconcile(t.d);
  assert.deepEqual(r, { checked: 6, confirmed: 1, closed: 2, expired: 1, errors: 2 });
  assert.deepEqual(t.calls.expired, ['d']);
  assert.deepEqual(t.calls.sleeps, Array(5).fill(SPACING_MS));
  // A Swish failure on one payment does not stop the rest.
  assert.equal(t.calls.settled.length, 5);

  // Young pending payment stays pending, a callback arriving between list and settle is a no-op.
  t = deps([row('g', 90_000)], {});
  assert.equal((await reconcile(t.d)).expired, 0);
  assert.deepEqual(t.calls.expired, []);
  // An already-expired payment is re-checked (late PAID) but never expired twice.
  t = deps([{ ...row('h', EXPIRE_AFTER_MS + 5000), status: 'cancelled', error_code: 'EXPIRED' }], {});
  assert.deepEqual(await reconcile(t.d), { checked: 1, confirmed: 0, closed: 0, expired: 0, errors: 0 });
  assert.deepEqual(t.calls.expired, []);
  console.log('Swish reconcile checks passed.');
})().catch(e => { console.error(e); process.exit(1); });
