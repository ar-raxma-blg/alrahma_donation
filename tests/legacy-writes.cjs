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
    ['app/api/admin/plans/[id]/route.ts', 'PATCH'], ['app/api/admin/plans/[id]/route.ts', 'PUT'], ['app/api/admin/plans/[id]/route.ts', 'DELETE']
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

  // The one route kept open records the instalment and then gives it a transaction (idempotent backfill).
  allowed = true;
  const payments = load('app/api/admin/plans/[id]/payments/route.ts', { ...mocks, '@/lib/installments': { installmentError: () => null } });
  const ok = await payments.POST(req('POST', { amountSek: 500, method: 'cash', paidOn: '2026-11-01', requestId: 'r1' }), ctx);
  assert.equal(ok.status, 201);
  assert.deepEqual(calls, ['record_installment', 'backfill_legacy_donations']);
  console.log('Legacy writers: donation and plan edits/imports return 409 and never reach the database; the kept payment route backfills its transaction.');
})().catch(e => { console.error(e); process.exitCode = 1; });
