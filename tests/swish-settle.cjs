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
  return { from: name => ({ update: values => {
    const filters = [];
    const q = { eq: (c, v) => (filters.push(r => r[c] === v), q), in: (c, vs) => (filters.push(r => vs.includes(r[c])), q),
      then: res => { for (const r of tables[name]) if (filters.every(f => f(r))) Object.assign(r, values); res({ error: null }); } };
    return q;
  } }) };
}
const setup = (donationStatus, payment) => {
  const tables = { donations: [{ id: 'd1', status: donationStatus }], swish_payments: [{ id: 'p1', donation_id: 'd1', amount_sek: 250, ...payment }] };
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

  // A late PAID wins after our own 15-minute expiry.
  s = setup('rejected', { status: 'cancelled', error_code: 'EXPIRED' });
  assert.equal(await settlePayment(s.db, s.row(), PAID), 'confirmed');
  assert.equal(s.tables.donations[0].status, 'confirmed');
  assert.equal(s.tables.swish_payments[0].status, 'confirmed');
  assert.equal(s.tables.swish_payments[0].error_code, null);

  // ...but a payment Swish itself declined or cancelled, or an admin-rejected donation, is never revived.
  s = setup('rejected', { status: 'failed', error_code: 'RF07' });
  await settlePayment(s.db, s.row(), PAID);
  assert.equal(s.tables.donations[0].status, 'rejected');
  assert.equal(s.tables.swish_payments[0].status, 'failed');
  s = setup('rejected', { status: 'cancelled', error_code: null });
  await settlePayment(s.db, s.row(), PAID);
  assert.equal(s.tables.donations[0].status, 'rejected');

  // Wrong amount is never counted.
  s = setup('pending', { status: 'pending' });
  assert.equal(await settlePayment(s.db, s.row(), { ...PAID, amount: '999.00' }), 'error');
  assert.equal(s.tables.donations[0].status, 'pending');
  console.log('Swish settlePayment checks passed (late PAID wins).');
})().catch(e => { console.error(e); process.exit(1); });
