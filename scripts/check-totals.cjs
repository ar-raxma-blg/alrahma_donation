// npm run check:totals — compares the legacy totals with the new ones (confirmed transactions).
// Needs NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SECRET_KEY (service role). Read-only.
// Exit code 0 only when every *_diff is 0 and no confirmed legacy gift is unlinked.
const { createClient } = require('@supabase/supabase-js');

async function main() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL, key = process.env.SUPABASE_SECRET_KEY;
  if (!url || !key) { console.error('Set NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SECRET_KEY (e.g. node --env-file=.env.local scripts/check-totals.cjs).'); process.exit(2); }
  const { data, error } = await createClient(url, key, { auth: { persistSession: false } }).rpc('check_totals');
  if (error) { console.error('check_totals failed:', error.message, '\nIs migration 202611280001_totals_single_source.sql applied?'); process.exit(2); }
  const { info, ...checks } = data;
  const kr = n => `${Number(n).toLocaleString('sv-SE')} kr`;
  console.log('Checks (must all be 0):');
  for (const [name, value] of Object.entries(checks)) console.log(`  ${Number(value) === 0 ? 'OK  ' : 'FAIL'} ${name} = ${value}`);
  console.log('\nInformation:');
  for (const [name, value] of Object.entries(info)) console.log(`  ${name} = ${kr(value)}`);
  const failed = Object.values(checks).some(v => Number(v) !== 0);
  console.log(failed ? '\ncheck:totals FAILED' : '\ncheck:totals OK (0 differences)');
  process.exit(failed ? 1 : 0);
}
main();
