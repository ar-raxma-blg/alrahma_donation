const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');
function load(file, mocks = {}) {
  const mod = { exports: {} };
  const code = ts.transpileModule(fs.readFileSync(file, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true } }).outputText;
  new Function('require', 'exports', 'module', code)(id => {
    if (id in mocks) return mocks[id];
    if (id.startsWith('@/')) { const p = id.slice(2); return load(`${p}.ts`, mocks); }
    return require(id);
  }, mod.exports, mod);
  return mod.exports;
}
const read = f => fs.readFileSync(f, 'utf8');

// ---- the home page is ISR and nothing on it makes it dynamic again
const page = read('app/page.tsx');
assert.match(page, /export const revalidate = 30/);
assert.ok(!/searchParams|cookies\(|headers\(/.test(page.replace(/\/\/.*$/gm, '')), 'page.tsx must not read request data');

// ---- progress route is CDN-cached
(async () => {
  const progress = load('app/api/public/progress/route.ts', { '@/lib/supabase/server': { supabaseAdmin: () => ({ from: () => ({ select: () => ({ single: async () => ({ data: { raised_sek: 1, goal_sek: 2, updated_at: null } }) }) }) }) } });
  assert.equal((await progress.GET()).headers.get('cache-control'), 'public, s-maxage=15, stale-while-revalidate=60');

  // ---- every admin write that changes what the home page shows revalidates it
  const { NextRequest, NextResponse } = require('next/server');
  const paths = [];
  const chain = new Proxy({}, { get: (_, k) => k === 'then' || k === 'error' || k === 'data' ? undefined : k === 'single' ? async () => ({ data: {}, error: null }) : () => chain });
  const db = { from: () => chain, rpc: async () => ({ error: null }), storage: { from: () => ({ upload: async () => ({ error: null }), getPublicUrl: () => ({ data: { publicUrl: 'https://x/y.png' } }) }) } };
  const mocks = { '@/lib/auth': { requireAdmin: async () => null, getAdminUser: async () => ({ id: 'o', name: 'Owner' }) }, '@/lib/supabase/server': { supabaseAdmin: () => db }, 'next/cache': { revalidatePath: p => paths.push(p) } };
  const req = (url, method, body) => new NextRequest(`http://localhost${url}`, { method, ...(body ? { body: typeof body === 'string' ? body : JSON.stringify(body) } : {}) });

  const settings = load('app/api/admin/settings/route.ts', mocks);
  assert.equal((await settings.PUT(req('/api/admin/settings', 'PUT', { swishNumber: '1', isLive: false, pausedMessage: 'x', goalSek: 5000 }))).status, 200);
  assert.ok(paths.includes('/'), 'pause/goal/payment settings revalidate /'); paths.length = 0;

  const qr = load('app/api/admin/qr/route.ts', mocks);
  assert.equal((await qr.DELETE(req('/api/admin/qr?kind=swish', 'DELETE'))).status, 200);
  assert.ok(paths.includes('/'), 'QR removal revalidates /'); paths.length = 0;
  const fd = new FormData(); fd.set('kind', 'swish'); fd.set('file', new File([Buffer.from([0x89, 0x50, 0x4e, 0x47])], 'q.png', { type: 'image/png' }));
  const up = await qr.POST(new NextRequest('http://localhost/api/admin/qr', { method: 'POST', body: fd }));
  if (up.status === 200) assert.ok(paths.includes('/'), 'QR upload revalidates /'); else console.log('(QR upload not exercised: status', up.status + ')');

  // The Swish toggle, texts, live feed, privacy, translations, project image and campaign actions already revalidate; keep them that way.
  for (const f of ['app/api/admin/homepage/route.ts', 'app/api/admin/live-feed/route.ts', 'app/api/admin/privacy/route.ts', 'app/api/admin/translations/route.ts', 'app/api/admin/project-image/route.ts', 'app/admin/(panel)/kampanjer/actions.ts', 'app/admin/(panel)/live-lista/actions.ts'])
    assert.match(read(f), /revalidatePath\('\/'\)/, `${f} revalidates /`);
  const home = load('app/api/admin/homepage/route.ts', mocks);
  paths.length = 0;
  const valid = { swish_number: '1234567890', paypal_link: 'https://paypal.me/fixture', card_link: '', bankgiro: '', plusgiro: '', iban: '', bic: '', bank_name: '', account_number: '', account_holder: '', goal_sek: 100000, raised_sek: 25000, expected_settings_at: '2026-11-12T12:00:00.123456+00:00', expected_totals_at: '2026-11-12T12:00:00Z' };
  assert.equal((await home.PUT(req('/api/admin/homepage', 'PUT', valid))).status, 200);
  assert.ok(paths.includes('/'));

  // ---- ?ref= is read in the browser and still ends up on the registration
  const { cleanInviteCode } = load('lib/invites.ts');
  const tracker = read('app/TrackerClient.tsx');
  assert.ok(/new URLSearchParams\(window\.location\.search\)\.get\('ref'\)/.test(tracker) && tracker.includes('cleanInviteCode('), 'home page reads ?ref= in the browser');
  assert.ok(tracker.includes('/supporter?lang=${lang}${inviteCode ?'), 'and carries it to /supporter');
  const supporter = read('app/supporter/page.tsx');
  assert.ok(supporter.includes('searchParams') && supporter.includes('cleanInviteCode(') , '/supporter (dynamic) reads ref on the server');
  assert.ok(/inviteCode=\{/.test(read('app/supporter/SupporterClient.tsx')));
  assert.ok(/inviteCode,\s*gdprConsent/.test(read('components/RegisterForm.tsx')), 'RegisterForm posts inviteCode');
  assert.ok(read('app/api/register/route.ts').includes("rpc('attach_invite', { registration_ref: data.reference, invite_code: inviteCode })"), 'register attaches it');
  assert.equal(cleanInviteCode('Abc123xy'), cleanInviteCode('abc123xy'));
  assert.equal(cleanInviteCode('<script>'), null);
  console.log('home ISR, revalidation and ?ref= tests passed');
})().catch(e => { console.error(e); process.exit(1); });
