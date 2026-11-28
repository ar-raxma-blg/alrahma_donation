const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');
function load(file, mocks = {}) {
  const mod = { exports: {} };
  const code = ts.transpileModule(fs.readFileSync(file, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true } }).outputText;
  new Function('require', 'exports', 'module', code)(id => {
    if (id in mocks) return mocks[id];
    if (id.startsWith('@/') || id.startsWith('.')) {
      const p = id.startsWith('@/') ? id.slice(2) : path.resolve(path.dirname(file), id);
      return load(`${p}.${fs.existsSync(`${p}.ts`) ? 'ts' : 'tsx'}`, mocks);
    }
    return require(id);
  }, mod.exports, mod);
  return mod.exports;
}
(async () => {
  const { NextRequest, NextResponse } = require('next/server');
  const calls = [];
  const db = { from() { throw new Error('legacy write reached the database'); }, rpc: async (name, args) => { calls.push(name); return name === 'record_installment' ? { data: { id: 'p1' }, error: null } : { data: {}, error: null }; } };
  let allowed = true;
  const mocks = {
    '@/lib/auth': { requireAdmin: async () => allowed ? null : NextResponse.json({ error: 'no' }, { status: 401 }) },
    '@/lib/supabase/server': { supabaseAdmin: () => db }
  };
  const req = (method, body) => new NextRequest('http://localhost/api/admin/x', { method, body: body ? JSON.stringify(body) : undefined });
  const ctx = { params: Promise.resolve({ id: '11111111-1111-4111-8111-111111111111' }) };
  const blocked = [
    ['app/api/admin/donations/route.ts', 'POST'], ['app/api/admin/donations/[id]/route.ts', 'PATCH'], ['app/api/admin/donations/[id]/route.ts', 'PUT'],
    ['app/api/admin/donations/[id]/route.ts', 'DELETE'], ['app/api/admin/donations/import/route.ts', 'POST'],
    ['app/api/admin/plans/[id]/route.ts', 'PATCH'], ['app/api/admin/plans/[id]/route.ts', 'PUT']
  ];
  for (const [file, method] of blocked) {
    const route = load(file, mocks);
    allowed = true;
    const res = await route[method](req(method, { amountSek: 1 }), ctx);
    assert.equal(res.status, 409, `${method} ${file} must be blocked`);
    assert.match((await res.json()).error, /Transaktioner/);
    allowed = false;
    assert.equal((await route[method](req(method, {}), ctx)).status, 401, 'auth is checked first');
  }
  assert.deepEqual(calls, [], 'blocked routes never touch the database');

  // Cancelling a legacy-only plan: reason required, refused for mirrored plans, audit-logged, rolled back without a log entry.
  const state = { mirrored: false, plan: { id: 'p1', display_name: 'X' }, updates: [] };
  const fake = { from(table) {
    const q = { _t: table, _u: null, select() { return q; }, eq() { return q; }, update(v) { q._u = v; return q; },
      maybeSingle: async () => table === 'pledges' ? { data: state.mirrored ? { id: 'pl' } : null, error: null } : (state.updates.push(q._u), { data: state.plan, error: null }),
      then(res) { state.updates.push(q._u); return Promise.resolve({ error: null }).then(res); } };
    return q; } };
  const audits = []; let auditFails = false;
  const cancel = load('app/api/admin/plans/[id]/route.ts', { ...mocks, '@/lib/supabase/server': { supabaseAdmin: () => fake },
    '@/lib/auth': { requireAdmin: async () => null, getAdminUser: async () => ({ id: 'u1', name: 'Admin' }) },
    '@/lib/admin/audit': { writeAudit: async e => { if (auditFails) throw new Error('x'); audits.push(e); } } });
  assert.equal((await cancel.DELETE(req('DELETE', {}), ctx)).status, 400, 'reason required');
  assert.equal((await cancel.DELETE(req('DELETE', { reason: 'ab' }), ctx)).status, 400);
  state.mirrored = true;
  assert.equal((await cancel.DELETE(req('DELETE', { reason: 'Duplicate plan' }), ctx)).status, 409, 'mirrored plans are cancelled in Löften');
  state.mirrored = false;
  assert.equal((await cancel.DELETE(req('DELETE', { reason: 'Duplicate plan' }), ctx)).status, 200);
  assert.equal(audits.length, 1); assert.equal(audits[0].action, 'plan.cancel'); assert.equal(audits[0].changes.reason.to, 'Duplicate plan');
  auditFails = true; state.updates.length = 0;
  assert.equal((await cancel.DELETE(req('DELETE', { reason: 'Duplicate plan' }), ctx)).status, 500);
  assert.equal(state.updates.at(-1).status, 'active', 'cancellation is undone when the log entry fails');

  // The one route kept open records the instalment and then gives it a transaction (idempotent backfill).
  allowed = true;
  const payments = load('app/api/admin/plans/[id]/payments/route.ts', { ...mocks, '@/lib/installments': { installmentError: () => null } });
  const ok = await payments.POST(req('POST', { amountSek: 500, method: 'cash', paidOn: '2026-11-01', requestId: 'r1' }), ctx);
  assert.equal(ok.status, 201);
  assert.deepEqual(calls, ['record_installment', 'backfill_legacy_donations']);
  console.log('Legacy writers: donation and plan edits/imports return 409 and never reach the database; the kept payment route backfills its transaction.');
})().catch(e => { console.error(e); process.exitCode = 1; });
