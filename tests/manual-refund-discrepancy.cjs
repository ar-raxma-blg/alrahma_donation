const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');
const { PGlite } = require('@electric-sql/pglite');
const { fixtureClient } = require('../scripts/fixture-client.cjs');
function load(file, mocks) { const mod = { exports: {} }; const code = ts.transpileModule(fs.readFileSync(file, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true } }).outputText; new Function('require', 'exports', 'module', code)(id => { if (id in mocks) return mocks[id]; if (id.startsWith('@/') || id.startsWith('.')) return load((id.startsWith('@/') ? id.slice(2) : path.resolve(path.dirname(file), id)) + '.ts', mocks); return require(id); }, mod.exports, mod); return mod.exports; }

(async () => {
  // ---- 1. No Swish/status-flip refund button or route is left.
  const files = ['app', 'lib', 'components'].flatMap(d => fs.readdirSync(d, { recursive: true }).map(f => path.join(d, String(f)))).filter(f => /\.(ts|tsx)$/.test(f));
  const grep = pattern => files.filter(f => new RegExp(pattern).test(fs.readFileSync(f, 'utf8'))).join('\n');
  assert.equal(grep('refundTransaction|\\bRefundForm\\b|Återbetala gåvan'), '', 'old refund action/button must be gone');
  assert.equal(grep('/refunds|v[0-9]/refunds'), '', 'no Swish refund API call anywhere');
  assert.ok(!fs.existsSync('app/admin/(panel)/transaktioner/[id]/RefundForm.tsx'));
  assert.equal(fs.readdirSync('app/api', { recursive: true }).filter(f => /refund/i.test(String(f))).length, 0, 'no refund route');
  assert.equal(load('app/admin/(panel)/transaktioner/actions.ts', { '@/lib/supabase/server': {}, '@/lib/auth': {}, 'next/cache': {}, 'next/headers': {}, '@/lib/admin/audit': {}, '@/lib/admin/main-collection': {} }).refundTransaction, undefined);

  // ---- 2. Server actions against an isolated PostgreSQL.
  const db = new PGlite();
  try {
    await db.exec("create role anon; create role authenticated; create role service_role; create schema auth; create table auth.users(id uuid primary key); create function auth.uid() returns uuid language sql as 'select null::uuid'; create schema storage; create table storage.buckets(id text primary key, name text, public boolean); create publication supabase_realtime;");
    await require('../scripts/apply-sql.cjs').applySchema(db);
    const O = 'aaaaaaaa-1111-4111-8111-111111111111', K1 = 'bbbbbbbb-2222-4222-8222-222222222222', K2 = 'cccccccc-3333-4333-8333-333333333333';
    await db.query('insert into auth.users values ($1),($2),($3)', [O, K1, K2]);
    await db.query("insert into admins(user_id, full_name, role) values ($1,'Owen Owner','owner'), ($2,'Kim Kassör','admin'), ($3,'Kai Kassör','admin')", [O, K1, K2]);
    await db.exec("insert into campaigns (slug, title, goal_sek, fund_type, status, pledges_count_public) values ('al-rahma-main','Al-Rahmas huvudinsamling',1,'building','draft',false)");
    const camp = (await db.query("select id from campaigns where slug='al-rahma-main'")).rows[0].id;
    const addTx = async amount => (await db.query("insert into transactions (campaign_id, amount_sek, method, status, approved_by, approved_at, registered_by) values ($1,$2,'cash','confirmed','11111111-1111-4111-8111-111111111111', now(), '22222222-2222-4222-8222-222222222222') returning id", [camp, amount])).rows[0].id;
    const raised = async () => Number((await db.query('select raised_sek from homepage_totals')).rows[0].raised_sek);
    const checks = async () => { const c = (await db.query('select check_totals() c')).rows[0].c; return [c.homepage_diff, c.linked_diff, c.legacy_counter_diff]; };
    let actor = { id: O, name: 'Owen Owner', role: 'owner' };
    const client = fixtureClient(db);
    const mocks = { '@/lib/supabase/server': { supabaseAdmin: () => client }, '@/lib/auth': { getAdminUser: async role => (role === 'owner' && actor?.role !== 'owner' ? null : actor) }, 'next/cache': { revalidatePath: () => {} }, 'next/headers': { headers: async () => new Headers({ 'x-forwarded-for': '203.0.113.9' }) } };
    const actions = load('app/admin/(panel)/transaktioner/actions.ts', mocks);

    // Manual refund: owner only, comment required, whole amount, takes the transaction out of the total, audited.
    await db.query("alter table transactions disable trigger user"); // fixture rows are inserted without the legacy counter; checks below use homepage_totals only
    await db.query("alter table transactions enable trigger user");
    const base = await raised();
    const t1 = await addTx(300);
    assert.equal(await raised(), base + 300);
    const ok = { refunded_on: '2026-12-23', amount_sek: 300, comment: 'Återbetalt via Swedbank 2026-12-23, ref 42' };
    actor = { id: K1, name: 'Kim Kassör', role: 'admin' };
    assert.equal((await actions.registerManualRefund(t1, ok)).ok, false, 'non-owner must be refused');
    actor = { id: O, name: 'Owen Owner', role: 'owner' };
    assert.equal((await actions.registerManualRefund(t1, { ...ok, comment: '  ' })).ok, false, 'comment required');
    assert.equal((await actions.registerManualRefund(t1, { ...ok, amount_sek: 100 })).error, 'Endast hel återbetalning stöds just nu.');
    assert.equal((await actions.registerManualRefund(t1, { ...ok, amount_sek: 12.5 })).ok, false, 'whole kronor');
    assert.equal(await raised(), base + 300, 'refused refunds change nothing');
    assert.equal((await actions.registerManualRefund(t1, ok)).ok, true);
    assert.equal(await raised(), base, 'whole transaction leaves the total');
    const row = (await db.query('select status, refunded_by, refunded_by_name, refund_amount_sek, refunded_on::text, refund_reason from transactions where id=$1', [t1])).rows[0];
    assert.deepEqual(row, { status: 'refunded', refunded_by: O, refunded_by_name: 'Owen Owner', refund_amount_sek: 300, refunded_on: '2026-12-23', refund_reason: ok.comment });
    const audit = (await db.query("select user_id, user_name, ip, changes from audit_log where action='transaction.manual_refund' and object_id=$1", [t1])).rows;
    assert.equal(audit.length, 1); assert.equal(audit[0].user_id, O); assert.equal(audit[0].ip, '203.0.113.9'); assert.equal(audit[0].changes.status.to, 'refunded'); assert.equal(audit[0].changes.comment.to, ok.comment);
    assert.equal((await actions.registerManualRefund(t1, ok)).ok, false, 'cannot refund twice');

    // Discrepancy: excluded from the total, four eyes, counts again afterwards, check_totals stays 0.
    const t2 = await addTx(50);
    assert.equal(await raised(), base + 50);
    actor = { id: K1, name: 'Kim Kassör', role: 'admin' };
    assert.equal((await actions.markDiscrepancy(t2, '')).ok, false);
    assert.equal((await actions.markDiscrepancy(t2, 'Finns inte på kontoutdraget 2026-12-24')).ok, true);
    assert.equal(await raised(), base, 'open discrepancy is not counted');
    assert.equal((await db.query('select confirmed_sek from campaign_stats where campaign_id=$1', [camp])).rows[0].confirmed_sek, 0);
    assert.deepEqual(await checks(), [0, 0, 0]);
    assert.equal((await actions.resolveDiscrepancy(t2, 'Själv')).ok, false, 'marker may not resolve');
    assert.equal(await raised(), base);
    actor = { id: K2, name: 'Kai Kassör', role: 'admin' };
    assert.equal((await actions.resolveDiscrepancy(t2, '')).ok, false);
    assert.equal((await actions.resolveDiscrepancy(t2, 'Hittad på kontot 2026-12-28')).ok, true);
    assert.equal(await raised(), base + 50, 'resolved: counts again');
    assert.deepEqual(await checks(), [0, 0, 0]);
    const hist = (await db.query("select action, user_id from audit_log where object_id=$1 and action like 'transaction.discrepancy_%' order by id", [t2])).rows;
    assert.deepEqual(hist.map(h => h.action), ['transaction.discrepancy_mark', 'transaction.discrepancy_resolve']);
    assert.deepEqual(hist.map(h => h.user_id), [K1, K2]);

    // Not logged in / not admin.
    actor = null;
    assert.equal((await actions.markDiscrepancy(t2, 'x y z')).ok, false);
    assert.equal((await actions.registerManualRefund(t2, ok)).ok, false);
  } finally { await db.close(); }

  // ---- 3. "Dagens betalningar": only today's rows, correct sum.
  const { summarizeToday, todayDonorLabel } = load('lib/admin/today-summary.ts', {});
  const row = (id, amount, o = {}) => ({ id, amount_sek: amount, method: 'swish', status: 'confirmed', discrepancy: false, display_name: null, received_on: '2026-12-23', at: '2026-12-23T10:00:00Z', campaign_title: 'K', ...o });
  const day = summarizeToday([
    row('a', 100, { at: '2026-12-23T08:00:00Z' }), row('b', 250, { at: '2026-12-23T12:00:00Z', display_name: 'Fatima Ali' }),
    row('old', 999, { received_on: '2026-12-22' }), row('tomorrow', 5, { received_on: '2026-12-24' }),
    row('pending', 70, { status: 'pending_provider' }), row('await', 80, { status: 'awaiting_approval' }), row('rej', 90, { status: 'rejected' }),
    row('ref', 40, { status: 'refunded', at: '2026-12-23T09:00:00Z' }), row('dis', 30, { discrepancy: true, at: '2026-12-23T11:00:00Z' })
  ], '2026-12-23');
  assert.deepEqual(day.rows.map(r => r.id), ['b', 'dis', 'ref', 'a'], 'newest first; only confirmed rows (a refunded one stays visible with its badge)');
  assert.equal(day.count, 2); assert.equal(day.sum, 350, 'refunded and open discrepancies are not in the day sum');
  assert.deepEqual(summarizeToday([row('x', 1, { received_on: '2026-12-22' })], '2026-12-23'), { rows: [], count: 0, sum: 0 });
  assert.equal(todayDonorLabel('Fatima Ali'), 'Fatima'); assert.equal(todayDonorLabel(null), 'Anonym'); assert.equal(todayDonorLabel('  '), 'Anonym');
  console.log('Manual refund, discrepancy (four eyes, totals, audit), removed refund button and Dagens betalningar passed.');
})().catch(e => { console.error(e); process.exitCode = 1; });
