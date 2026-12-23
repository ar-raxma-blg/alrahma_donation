const fs = require('node:fs');
const assert = require('node:assert/strict');
const { PGlite } = require('@electric-sql/pglite');
// Replays the 10 kr situation in an isolated in-memory database and runs the one-off correction (twice).
(async () => {
  const db = new PGlite();
  try {
    await db.exec("create role anon; create role authenticated; create role service_role; create schema auth; create table auth.users(id uuid primary key); create function auth.uid() returns uuid language sql as 'select null::uuid'; create schema storage; create table storage.buckets(id text primary key, name text, public boolean); create publication supabase_realtime;");
    for (const f of ['../setup.sql', ...fs.readdirSync('supabase/migrations').filter(f => f.endsWith('.sql')).sort()]) await db.exec(fs.readFileSync(`supabase/migrations/${f}`, 'utf8').replace(/create extension if not exists "pgcrypto";/i, ''));
    const owner = '6f3af71b-353f-467f-80ed-5ddc5af46e29';
    await db.exec(`insert into auth.users(id) values ('${owner}'); insert into admins(user_id, full_name, role) values ('${owner}', 'Test Owner', 'owner');
      insert into donations (id, display_name, amount_sek, method, status, is_anonymous) values ('60557650-e0ab-4ab4-81fd-4842f842c576', 'Abdulahi', 10, 'swish', 'pending', false);
      insert into swish_payments (donation_id, instruction_id, payee_reference, callback_id_hash, amount_sek) values ('60557650-e0ab-4ab4-81fd-4842f842c576', repeat('E', 32), 'X', 'h', 10);
      select settle_swish_donation('60557650-e0ab-4ab4-81fd-4842f842c576', 'confirmed', '9CA525F0F83146A680C2C79276553878');
      update transactions set id = 'ea7708f3-da29-4f04-91f4-df0224c5793e' where legacy_id = '60557650-e0ab-4ab4-81fd-4842f842c576';`);
    const total = async () => Number((await db.query('select raised_sek from homepage_totals')).rows[0].raised_sek);
    const base = (await total()) - 10;
    // The button as it was: status flip + audit row.
    await db.exec(`update transactions set status = 'refunded', refund_reason = 'tester' where id = 'ea7708f3-da29-4f04-91f4-df0224c5793e';
      insert into audit_log(user_id, user_name, action, object_type, object_id, object_label, changes) values ('${owner}', 'Test Owner', 'transaction.refund', 'transaction', 'ea7708f3-da29-4f04-91f4-df0224c5793e', '10 kr', '{}');`);
    assert.equal(await total(), base);
    const script = fs.readFileSync('scripts/oneoff/2026-12-23-fix-swish-refund.sql', 'utf8');
    await db.exec('begin;' + script + 'commit;');
    assert.equal(await total(), base + 10);
    const row = (await db.query("select status, refund_reason from transactions where id = 'ea7708f3-da29-4f04-91f4-df0224c5793e'")).rows[0];
    assert.deepEqual(row, { status: 'confirmed', refund_reason: null });
    assert.equal((await db.query("select count(*)::int n from transactions where legacy_id = '60557650-e0ab-4ab4-81fd-4842f842c576'")).rows[0].n, 1);
    const audit = (await db.query("select user_id, changes from audit_log where action = 'transaction.correction'")).rows;
    assert.equal(audit.length, 1); assert.equal(audit[0].user_id, owner);
    assert.match(audit[0].changes.comment.to, /Pengarna finns kvar/);
    await db.exec('begin;' + script + 'commit;'); // second run: nothing changes
    assert.equal((await db.query("select count(*)::int n from audit_log where action = 'transaction.correction'")).rows[0].n, 1);
    assert.equal(await total(), base + 10);
    // A database without the row stops instead of guessing.
    const empty = new PGlite();
    await assert.rejects(empty.exec(script));
    await empty.close();
    console.log('one-off Swish refund correction passed (fixed once, repeat is a no-op, audited).');
  } finally { await db.close(); }
})().catch(e => { console.error(e.message); process.exitCode = 1; });
