const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const ts = require('typescript');
function load(file) {
  const mod = { exports: {} };
  const code = ts.transpileModule(fs.readFileSync(file, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true } }).outputText;
  new Function('require', 'exports', 'module', code)(id => require(id), mod.exports, mod);
  return mod.exports;
}
const b64 = s => Buffer.from(s).toString('base64');
const SECRET = 'TOP-SECRET-KEY-MATERIAL';
const good = {
  INTEGRATION_SWISH_COMMERCE: 'true', SWISH_ENV: 'test', SWISH_PAYEE_ALIAS: '1234679304',
  SWISH_CERT_PEM_BASE64: b64('-----BEGIN CERTIFICATE-----\nabc\n-----END CERTIFICATE-----'),
  SWISH_KEY_PEM_BASE64: b64(`-----BEGIN PRIVATE KEY-----\n${SECRET}\n-----END PRIVATE KEY-----`),
  SWISH_CA_PEM_BASE64: b64('-----BEGIN CERTIFICATE-----\nca\n-----END CERTIFICATE-----'),
  SWISH_CALLBACK_PATH_TOKEN: 'a'.repeat(40), CALLBACK_BASE_URL: 'https://example.org/'
};

const { loadSwishConfig, SwishConfigError, swishEnabled, getSwishConfig } = load('lib/swish/config.ts');
const cfg = loadSwishConfig(good);
assert.equal(cfg.baseUrl, 'https://mss.cpc.getswish.net/swish-cpcapi/api');
assert.equal(cfg.callbackBaseUrl, 'https://example.org');
assert.equal(loadSwishConfig({ ...good, SWISH_ENV: 'production', SWISH_CA_PEM_BASE64: '' }).baseUrl, 'https://cpc.getswish.net/swish-cpcapi/api');
const names = env => { try { loadSwishConfig(env); } catch (e) { assert.ok(e instanceof SwishConfigError); assert.ok(!e.message.includes(SECRET)); return e.variables; } throw new Error('expected config error'); };
assert.deepEqual(names({ ...good, SWISH_PAYEE_ALIAS: '123' }), ['SWISH_PAYEE_ALIAS']);
assert.deepEqual(names({ ...good, SWISH_CALLBACK_PATH_TOKEN: 'short' }), ['SWISH_CALLBACK_PATH_TOKEN']);
assert.deepEqual(names({ ...good, CALLBACK_BASE_URL: 'http://example.org' }), ['CALLBACK_BASE_URL']);
assert.deepEqual(names({ ...good, SWISH_CA_PEM_BASE64: '' }), ['SWISH_CA_PEM_BASE64'], 'MSS needs the Swish root CA');
assert.equal(swishEnabled({}), false);
assert.equal(swishEnabled({ INTEGRATION_SWISH_COMMERCE: 'true' }), true);
assert.throws(() => getSwishConfig(), /disabled/, 'lazy: nothing is read while Swish is off');

const { expiryLevel, certificateInfo, warnCertificateExpiry } = load('lib/swish/cert.ts');
assert.deepEqual([-1, 0, 7, 8, 30, 31, 90, 91].map(expiryLevel), ['expired', '7', '7', '30', '30', '90', '90', null]);
let haveOpenssl = true;
try { execFileSync('openssl', ['version'], { stdio: 'ignore' }); } catch { haveOpenssl = false; }
if (haveOpenssl) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'swish-cert-'));
  try {
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', path.join(dir, 'k.key'), '-out', path.join(dir, 'c.crt'), '-days', '20', '-subj', '/CN=test'], { stdio: 'ignore' });
    const info = certificateInfo(fs.readFileSync(path.join(dir, 'c.crt'), 'utf8'), new Date());
    assert.ok(info.daysLeft >= 19 && info.daysLeft <= 20);
    assert.equal(info.level, '30');
    const log = [];
    assert.equal(warnCertificateExpiry(info, new Date('2026-12-01T00:00:00Z'), m => log.push(m)), true);
    assert.equal(warnCertificateExpiry(info, new Date('2026-12-01T20:00:00Z'), m => log.push(m)), false, 'once per level per day');
    assert.equal(warnCertificateExpiry(info, new Date('2026-12-02T01:00:00Z'), m => log.push(m)), true);
    assert.ok(log.every(m => !m.includes('PRIVATE')), 'no key material in logs');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
} else console.log('openssl not available: skipped the certificate expiry check.');
console.log('Swish config validation and certificate expiry checks passed.');
