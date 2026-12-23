// Test helper: applies the schema snapshot (supabase/setup.sql) and then every
// file in supabase/migrations, the same order a real project is brought up to date.
const fs = require('node:fs');
const strip = sql => sql.replace(/create extension if not exists "pgcrypto";/i, '');
async function applySchema(db) {
  await db.exec(strip(fs.readFileSync('supabase/setup.sql', 'utf8')));
  for (const file of fs.readdirSync('supabase/migrations').filter(f => f.endsWith('.sql')).sort()) {
    try { await db.exec(strip(fs.readFileSync(`supabase/migrations/${file}`, 'utf8'))); }
    catch (error) { throw new Error(`${file}: ${error.message}`); }
  }
}
module.exports = { applySchema };
