const assert = require('node:assert/strict');
const fs = require('node:fs');
const ts = require('typescript');
const scope = {};
const utils = {}; // mapStatus from the real utils.ts
new Function('exports', 'require', ts.transpileModule(fs.readFileSync('lib/swish/utils.ts', 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } }).outputText)(utils, require);
new Function('exports', 'require', ts.transpileModule(fs.readFileSync('lib/swish/confirm.ts', 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } }).outputText)(scope, id => (id === '@/lib/swish/utils' ? utils : {}));
const { settlePayment } = scope;

// Minimal in-memory Supabase: update(values).eq(col, v).in(col, [..]) applied to a table of rows.
function fakeDb(tables) {
  const rpc = async (fn, a) => {
    assert.equal(fn, 'settle_swish_donation');
    const d = tables.donations.find(x => x.id === a.p_donation);
    if (a.p_state === 'confirmed') {
      if (['pending', 'rejected'].includes(d.status)) d.status = 'confirmed';
      if (!tables.transactions.some(t => t.legacy_id === d.id)) tables.transactions.push({ legacy_id: d.id, status: 'confirmed', ref: a.p_ref }); // upsert
    } else if (d.status === 'pending') d.status = 'rejected';
    return { error: null };
  };
  return { rpc, from: name => ({ update: values => {
    const filters = [];
    const q = { eq: (c, v) => (filters.push(r => r[c] === v), q), in: (c, vs) => (filters.push(r => vs.includes(r[c])), q),
      then: res => { for (const r of tables[name]) if (filters.every(f => f(r))) Object.assign(r, values); res({ error: null }); } };
    return q;
  } }) };
}
const setup = (donationStatus, payment) => {
  const tables = { transactions: [], donations: [{ id: 'd1', status: donationStatus }], swish_payments: [{ id: 'p1', donation_id: 'd1', amount_sek: 250, ...payment }] };
  return { tables, db: fakeDb(tables), row: () => tables.swish_payments[0] };
};
const PAID = { id: 'x', status: 'PAID', amount: '250.00', paymentReference: 'REF1' };

(async () => {
  // Normal path, repeated callback is harmless.
  let s = setup('pending', { status: 'pending' });
  assert.equal(await settlePayment(s.db, s.row(), PAID), 'confirmed');
  assert.equal(await settlePayment(s.db, s.row(), PAID), 'confirmed');
  assert.equal(s.tables.donations[0].status, 'confirmed');
  assert.equal(s.tables.swish_payments[0].swish_payment_reference, 'REF1');
  assert.equal(s.tables.transactions.length, 1, 'exactly one transactions row, however often it is settled');
  assert.equal(s.tables.transactions[0].ref, 'REF1');

  // A late PAID wins after our own 15-minute expiry.
  s = setup('rejected', { status: 'cancelled', error_code: 'EXPIRED' });
  assert.equal(await settlePayment(s.db, s.row(), PAID), 'confirmed');
  assert.equal(s.tables.donations[0].status, 'confirmed');
  assert.equal(s.tables.swish_payments[0].status, 'confirmed');
  assert.equal(s.tables.swish_payments[0].error_code, null);
  assert.equal(s.tables.transactions.length, 1, 'late PAID also reaches transactions');

  // ...but a payment Swish itself declined or cancelled, or an admin-rejected donation, is never revived.
  s = setup('rejected', { status: 'failed', error_code: 'RF07' });
  await settlePayment(s.db, s.row(), PAID);
  assert.equal(s.tables.donations[0].status, 'rejected');
  assert.equal(s.tables.swish_payments[0].status, 'failed');
  assert.equal(s.tables.transactions.length, 0);
  s = setup('rejected', { status: 'cancelled', error_code: null });
  await settlePayment(s.db, s.row(), PAID);
  assert.equal(s.tables.donations[0].status, 'rejected');

  // Wrong amount is never counted.
  s = setup('pending', { status: 'pending' });
  assert.equal(await settlePayment(s.db, s.row(), { ...PAID, amount: '999.00' }), 'error');
  assert.equal(s.tables.donations[0].status, 'pending');
  assert.equal(s.tables.transactions.length, 0);

  // Declined: donation rejected, no transaction.
  s = setup('pending', { status: 'pending' });
  assert.equal(await settlePayment(s.db, s.row(), { id: 'x', status: 'DECLINED', errorCode: 'RF07' }), 'failed');
  assert.equal(s.tables.donations[0].status, 'rejected');
  assert.equal(s.tables.transactions.length, 0);
  console.log('Swish settlePayment checks passed (late PAID wins).');
})().catch(e => { console.error(e); process.exit(1); });
