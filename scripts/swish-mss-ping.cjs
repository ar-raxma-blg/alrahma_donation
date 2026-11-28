// npm run swish:ping — Phase 1 check against the Swish Merchant Swish Simulator (MSS).
// Sends GET /v1/paymentrequests/<random id> over mutual TLS. A 404 proves the certificate works;
// a TLS error means it does not. Prints ONLY the HTTP status and a verdict, never certificate contents.
//
//   SWISH_CERT_FILE=/path/cert.pem SWISH_KEY_FILE=/path/key.pem SWISH_CA_FILE=/path/Swish_TLS_RootCA.pem npm run swish:ping
//
// Defaults: payee 1234679304, key passphrase "swish" (Swish's published MSS test values). Override with
// SWISH_KEY_PASSPHRASE. If you only have the .p12 from Swish's test package, convert it first:
//   openssl pkcs12 -in Swish_Merchant_TestCertificate_1234679304.p12 -passin pass:swish -clcerts -nokeys -out cert.pem
//   openssl pkcs12 -in Swish_Merchant_TestCertificate_1234679304.p12 -passin pass:swish -nocerts -passout pass:swish -out key.pem
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');
function load(file, mocks = {}) {
  const mod = { exports: {} };
  const code = ts.transpileModule(fs.readFileSync(file, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true } }).outputText;
  new Function('require', 'exports', 'module', code)(id => id in mocks ? mocks[id] : id.startsWith('./') ? load(path.resolve(path.dirname(file), id) + '.ts', mocks) : require(id), mod.exports, mod);
  return mod.exports;
}
(async () => {
  const read = name => { const f = process.env[name]; if (!f) { console.error(`Set ${name} to a file path.`); process.exit(2); } return fs.readFileSync(f).toString('base64'); };
  const env = {
    SWISH_ENV: 'test', SWISH_PAYEE_ALIAS: '1234679304', SWISH_KEY_PASSPHRASE: process.env.SWISH_KEY_PASSPHRASE || 'swish',
    SWISH_CERT_PEM_BASE64: read('SWISH_CERT_FILE'), SWISH_KEY_PEM_BASE64: read('SWISH_KEY_FILE'), SWISH_CA_PEM_BASE64: read('SWISH_CA_FILE'),
    SWISH_CALLBACK_PATH_TOKEN: 'x'.repeat(32), CALLBACK_BASE_URL: 'https://example.invalid'
  };
  const mocks = { 'server-only': {} };
  let client, utils;
  try {
    const { loadSwishConfig } = load('lib/swish/config.ts', mocks);
    client = load('lib/swish/client.ts', mocks).createSwishClient({ config: loadSwishConfig(env) });
    utils = load('lib/swish/utils.ts', mocks);
  } catch (e) { console.error(`Configuration problem: ${e.message}`); process.exit(2); }
  try {
    await client.getPaymentRequest(utils.newInstructionId());
    console.log('HTTP 200 (unexpected for a random id)');
  } catch (e) {
    if (e.kind === 'not_found') { console.log(`HTTP ${e.status}: mutual TLS works (Swish answered, the random id does not exist).`); return; }
    if (e.kind === 'network') { console.log('No HTTP response: TLS/network failure. Check the certificate, key, passphrase and Swish CA.'); process.exit(1); }
    console.log(`HTTP ${e.status ?? '?'} (${e.kind})`); process.exit(1);
  }
})();
