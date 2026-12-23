const assert = require('node:assert/strict');
const fs = require('node:fs');
const ts = require('typescript');
const mod = { exports: {} };
const code = ts.transpileModule(fs.readFileSync('lib/swish/diagnostics.ts', 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
new Function('require', 'exports', 'module', code)(require, mod.exports, mod);
const { maskAlias, swishFailureContext, pickSwishErrors } = mod.exports;

assert.equal(maskAlias('46701234567'), '*********67');
assert.equal(maskAlias(undefined), null);

const env = { SWISH_ENV: 'production', VERCEL_ENV: 'production', SWISH_CERT_PEM_BASE64: 'SECRETCERT', SWISH_KEY_PEM_BASE64: 'SECRETKEY',
  SWISH_KEY_PASSPHRASE: 'hunter2', SWISH_CA_PEM_BASE64: 'SECRETCA', SWISH_PAYEE_ALIAS: '1231181189' };
const err = { status: 0, tlsCode: 'ECONNRESET', detail: 'socket hang up', swishErrors: pickSwishErrors([{ errorCode: 'RP03', errorMessage: 'Callback URL is missing', additionalInformation: 'x' }]) };
const ctx = swishFailureContext({ err, env, callbackUrl: 'https://donera2.alrahmaborlange.se/api/swish/callback/SECRETTOKEN', payerAlias: '46701234567' });
assert.equal(ctx.tlsCode, 'ECONNRESET');
assert.equal(ctx.callbackHost, 'donera2.alrahmaborlange.se');
assert.equal(ctx.payerAliasMasked, '*********67');
assert.deepEqual([ctx.hasCert, ctx.hasPassphrase, ctx.hasCa, ctx.payeeAliasSet], [true, true, true, true]);
assert.deepEqual(ctx.swishErrors, [{ errorCode: 'RP03', errorMessage: 'Callback URL is missing' }]);
const out = JSON.stringify(ctx);
for (const secret of ['SECRETCERT', 'SECRETKEY', 'hunter2', 'SECRETCA', 'SECRETTOKEN', '46701234567', '1231181189']) assert.ok(!out.includes(secret), `leaked ${secret}`);
assert.equal(swishFailureContext({ err: new Error('x'), env: {} }).hasCert, false);
console.log('swish diagnostics tests passed');
