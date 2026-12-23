const assert = require('node:assert/strict');
const fs = require('node:fs');
const ts = require('typescript');
const mod = { exports: {} };
const code = ts.transpileModule(fs.readFileSync('lib/swish/guard.ts', 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
new Function('require', 'exports', 'module', code)(require, mod.exports, mod);
const { swishProductionBlock: block } = mod.exports;
const prod = { SWISH_ENV: 'production', VERCEL_ENV: 'production' };
const custom = 'https://donera2.alrahmaborlange.se';

// Allowed
assert.equal(block(prod, custom), null);
assert.equal(block({ SWISH_ENV: 'test', VERCEL_ENV: 'preview' }, 'https://x-git-y.vercel.app'), null, 'test mode may use previews');
assert.equal(block({ SWISH_ENV: 'test' }, 'https://abc.trycloudflare.com'), null);

// 1. production Swish outside Vercel Production
for (const v of ['preview', 'development', undefined]) assert.match(block({ SWISH_ENV: 'production', VERCEL_ENV: v }, custom), /VERCEL_ENV/, `VERCEL_ENV=${v}`);

// 2. production Swish with a vercel.app callback host, even in Vercel Production
assert.match(block(prod, 'https://alrahma-donation-musa.vercel.app'), /vercel\.app/);
assert.match(block(prod, 'https://ALRAHMA.Vercel.App/'), /vercel\.app/);
assert.match(block(prod, 'https://vercel.app'), /vercel\.app/);
assert.equal(block(prod, 'https://notvercel.app.example.se'), null, 'only the vercel.app suffix counts');
assert.match(block(prod, 'not a url'), /ogiltig/);

// Reasons never contain secrets or the path token
assert.ok(!block(prod, 'https://a.vercel.app/api/swish/callback/SECRETTOKEN').includes('SECRETTOKEN'));
console.log('swish guard tests passed');
