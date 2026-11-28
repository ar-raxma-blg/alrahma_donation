const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const https = require('node:https');
const { execFileSync } = require('node:child_process');
const ts = require('typescript');
function load(file, mocks = {}) {
  const mod = { exports: {} };
  const code = ts.transpileModule(fs.readFileSync(file, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true } }).outputText;
  new Function('require', 'exports', 'module', code)(id => {
    if (id in mocks) return mocks[id];
    if (id.startsWith('./') || id.startsWith('@/')) {
      const p = id.startsWith('@/') ? id.slice(2) : path.resolve(path.dirname(file), id);
      return load(`${p}.ts`, mocks);
    }
    return require(id);
  }, mod.exports, mod);
  return mod.exports;
}
const mocks = { 'server-only': {} };
const b64 = s => Buffer.from(s).toString('base64');

(async () => {
  // ---------------------------------------------------------------- utils
  const u = load('lib/swish/utils.ts', mocks);
  for (let i = 0; i < 50; i++) assert.match(u.newInstructionId(), /^[0-9A-F]{32}$/);
  assert.notEqual(u.newInstructionId(), u.newInstructionId());
  assert.equal(u.toSwishAmount(250), '250.00');
  assert.equal(u.toSwishAmount(1000), '1000.00');
  for (const bad of [0, -5, 1.5, NaN, '10']) assert.throws(() => u.toSwishAmount(bad));
  assert.equal(u.sanitizeMessage('Gåva bygg26'), 'Gåva bygg26');
  assert.equal(u.sanitizeMessage('Gåva 🕌 för moskén ❤️'), 'Gåva för mosken');
  assert.equal(u.sanitizeMessage('a<b>&c;"d"'), 'abc;"d"');
  assert.ok(u.sanitizeMessage('x'.repeat(80)).length === 50);
  assert.equal(u.sanitizeMessage('  många   mellanslag  '), 'många mellanslag');
  assert.equal(u.sanitizeMessage('🕌'), '');
  assert.equal(u.sanitizeReference('D7K2-QX9M/ ✓'), 'D7K2QX9M');
  assert.equal(u.sanitizeReference('A'.repeat(50)).length, 35);
  assert.deepEqual(['PAID', 'DECLINED', 'ERROR', 'CANCELLED', 'CREATED'].map(u.mapStatus), ['confirmed', 'failed', 'failed', 'cancelled', 'pending']);
  assert.throws(() => u.mapStatus('paid'), /Unknown/);
  assert.throws(() => u.mapStatus(''));

  // --------------------------------------------------------------- config
  const { loadSwishConfig, SwishConfigError, swishEnabled, getSwishConfig } = load('lib/swish/config.ts', mocks);
  const SECRET = 'SUPERSECRETVALUE';
  const good = {
    SWISH_ENV: 'test', SWISH_PAYEE_ALIAS: '1234679304', SWISH_CERT_PEM_BASE64: b64('-----BEGIN CERTIFICATE-----\nx\n-----END CERTIFICATE-----'),
    SWISH_KEY_PEM_BASE64: b64(`-----BEGIN PRIVATE KEY-----\n${SECRET}\n-----END PRIVATE KEY-----`), SWISH_KEY_PASSPHRASE: 'swish',
    SWISH_CA_PEM_BASE64: b64('-----BEGIN CERTIFICATE-----\nca\n-----END CERTIFICATE-----'), SWISH_CALLBACK_PATH_TOKEN: 'a'.repeat(40),
    CALLBACK_BASE_URL: 'https://abc.trycloudflare.com/', NEXT_PUBLIC_SITE_URL: 'https://donera.alrahmaborlange.se'
  };
  const cfg = loadSwishConfig(good);
  assert.equal(cfg.baseUrl, 'https://mss.cpc.getswish.net/swish-cpcapi/api');
  assert.equal(cfg.callbackBaseUrl, 'https://abc.trycloudflare.com');
  assert.equal(loadSwishConfig({ ...good, SWISH_ENV: 'production', SWISH_CA_PEM_BASE64: '', CALLBACK_BASE_URL: '' }).callbackBaseUrl, 'https://donera.alrahmaborlange.se');
  assert.equal(loadSwishConfig({ ...good, SWISH_ENV: 'production', SWISH_CA_PEM_BASE64: '' }).baseUrl, 'https://cpc.getswish.net/swish-cpcapi/api');
  const names = env => { try { loadSwishConfig(env); } catch (e) { assert.ok(e instanceof SwishConfigError); assert.ok(!e.message.includes(SECRET) && !e.message.includes('swish') || e.message.includes('Swish configuration'), 'no values in errors'); assert.ok(!JSON.stringify(e.variables).includes(SECRET)); return e.variables; } throw new Error('expected config error'); };
  assert.deepEqual(names({ ...good, SWISH_CALLBACK_PATH_TOKEN: 'short' }), ['SWISH_CALLBACK_PATH_TOKEN']);
  assert.deepEqual(names({ ...good, SWISH_KEY_PEM_BASE64: b64(`not a key ${SECRET}`) }), ['SWISH_KEY_PEM_BASE64']);
  assert.deepEqual(names({ ...good, SWISH_CERT_PEM_BASE64: undefined }), ['SWISH_CERT_PEM_BASE64']);
  assert.deepEqual(names({ ...good, SWISH_CA_PEM_BASE64: '' }), ['SWISH_CA_PEM_BASE64'], 'MSS needs the Swish CA');
  assert.deepEqual(names({ ...good, SWISH_PAYEE_ALIAS: '123' }), ['SWISH_PAYEE_ALIAS']);
  assert.deepEqual(names({ ...good, CALLBACK_BASE_URL: 'http://insecure.example' }), ['CALLBACK_BASE_URL']);
  assert.deepEqual(names({ ...good, SWISH_ENV: 'staging' }), ['SWISH_ENV']);
  assert.equal(swishEnabled({ INTEGRATION_SWISH_COMMERCE: 'false' }), false);
  assert.equal(swishEnabled({ INTEGRATION_SWISH_COMMERCE: 'true' }), true);
  assert.throws(() => getSwishConfig(), /disabled/, 'lazy: nothing is read while Swish is off');

  // ----------------------------------------------------------------- cert
  const { certificateInfo, warnCertificateExpiry, expiryLevel } = load('lib/swish/cert.ts', mocks);
  assert.deepEqual([-1, 0, 7, 8, 30, 31, 90, 91].map(expiryLevel), ['expired', '7', '7', '30', '30', '90', '90', null]);

  // ----------------------------------------------- client (mocked HTTP layer)
  const { createSwishClient, SwishError, checkDeprecation, getDeprecationWarnings, SWISH_ENDPOINTS } = load('lib/swish/client.ts', mocks);
  const calls = [];
  const fake = (status, headers = {}, body = '') => async (url, opts) => { calls.push({ url, ...opts }); return { statusCode: status, headers, body: { text: async () => body } }; };
  const id = 'A'.repeat(32);
  const body = { payeePaymentReference: 'D7K2QX9M', callbackUrl: 'https://x/cb', payeeAlias: '1234679304', amount: '100.00', currency: 'SEK', message: 'Gåva', callbackIdentifier: 'cid' };
  let logs = [];
  let client = createSwishClient({ config: cfg, requestFn: fake(201, { location: `https://x/api/v1/paymentrequests/${id}`, paymentrequesttoken: 'TOK' }), log: m => logs.push(m) });
  const created = await client.createPaymentRequest(id, body);
  assert.deepEqual(created, { id, location: `https://x/api/v1/paymentrequests/${id}`, token: 'TOK' });
  assert.equal(calls[0].method, 'PUT'); assert.ok(calls[0].url.endsWith(`/v2/paymentrequests/${id}`), 'create uses v2');
  assert.equal(JSON.parse(calls[0].body).payerAlias, undefined, 'M-commerce: no payerAlias');
  await assert.rejects(client.createPaymentRequest('lowercase', body), RangeError);
  await assert.rejects(createSwishClient({ config: cfg, requestFn: fake(200) }).createPaymentRequest(id, body), e => e instanceof SwishError && e.kind === 'unexpected');

  client = createSwishClient({ config: cfg, requestFn: fake(200, {}, JSON.stringify({ id, status: 'PAID', paymentReference: 'REF' })) });
  assert.equal((await client.getPaymentRequest(id)).status, 'PAID');
  assert.ok(calls.at(-1)) ; assert.equal(SWISH_ENDPOINTS.getPaymentRequest.template, '/v1/paymentrequests/{id}');

  const errBody = JSON.stringify([{ errorCode: 'RP03', errorMessage: 'Callback URL is missing', additionalInformation: 'secret detail' }]);
  const rejected = await createSwishClient({ config: cfg, requestFn: fake(422, {}, errBody) }).createPaymentRequest(id, body).catch(e => e);
  assert.ok(rejected instanceof SwishError); assert.equal(rejected.kind, 'rejected'); assert.deepEqual(rejected.errorCodes, ['RP03']);
  assert.ok(!rejected.publicMessage.includes('RP03') && !rejected.publicMessage.includes('secret'), 'provider errors never reach donors');
  assert.ok(!rejected.message.includes('secret detail'), 'additionalInformation is not put in the message');
  const gone = await createSwishClient({ config: cfg, requestFn: fake(404) }).getPaymentRequest(id).catch(e => e);
  assert.equal(gone.kind, 'not_found'); assert.equal(gone.status, 404);
  for (const status of [500, 502, 503, 429]) {
    const e = await createSwishClient({ config: cfg, requestFn: fake(status) }).createPaymentRequest(id, body).catch(x => x);
    assert.equal(e.kind, 'unavailable'); assert.equal(e.publicMessage, 'Swish är tillfälligt överbelastat. Försök igen om en stund.');
  }
  const net = await createSwishClient({ config: cfg, requestFn: async () => { throw new Error('ECONNRESET secret'); } }).getPaymentRequest(id).catch(e => e);
  assert.equal(net.kind, 'network'); assert.ok(!net.message.includes('secret'));
  const count = calls.length; await createSwishClient({ config: cfg, requestFn: fake(503) }).createPaymentRequest(id, body).catch(() => {});
  assert.equal(calls.length, count + 1, 'one request only: no automatic retry on an overload');

  // Deprecation headers: logged once per day per endpoint, exposed for Kopplingar.
  logs = [];
  const day1 = new Date('2026-12-01T10:00:00Z'), day2 = new Date('2026-12-02T10:00:00Z');
  const depHeaders = { deprecation: 'true', sunset: 'Wed, 01 Jul 2027 00:00:00 GMT', link: '<https://developer.swish.nu/>; rel="deprecation"' };
  checkDeprecation('GET /v1/x', depHeaders, day1, m => logs.push(m)); checkDeprecation('GET /v1/x', depHeaders, day1, m => logs.push(m));
  assert.equal(logs.length, 1); assert.match(logs[0], /GET \/v1\/x/); assert.match(logs[0], /2027/); assert.match(logs[0], /developer\.swish\.nu/);
  checkDeprecation('GET /v1/x', depHeaders, day2, m => logs.push(m)); assert.equal(logs.length, 2);
  checkDeprecation('GET /v1/none', {}, day1, m => logs.push(m)); assert.equal(logs.length, 2);
  assert.ok(getDeprecationWarnings().some(w => w.endpoint === 'GET /v1/x' && w.sunset));
  logs = [];
  await createSwishClient({ config: cfg, requestFn: fake(200, { sunset: 'Wed, 01 Jul 2027 00:00:00 GMT' }, JSON.stringify({ id, status: 'CREATED' })), now: () => new Date('2027-01-01T00:00:00Z'), log: m => logs.push(m) }).getPaymentRequest(id);
  assert.equal(logs.length, 1, 'a response with Sunset logs a warning');

  // ----------------------------- real mutual TLS against a local server
  let haveOpenssl = true;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'swish-test-'));
  const keyFile = path.join(dir, 'k.pem'), crtFile = path.join(dir, 'c.pem');
  try { execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', keyFile, '-out', crtFile, '-days', '20', '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1'], { stdio: 'ignore' }); } catch { haveOpenssl = false; }
  if (!haveOpenssl) console.log('openssl not available: skipped the local mutual-TLS test.');
  else {
    const key = fs.readFileSync(keyFile, 'utf8'), crt = fs.readFileSync(crtFile, 'utf8');
    const info = certificateInfo(crt, new Date());
    assert.equal(info.level, '30'); assert.ok(info.daysLeft >= 19 && info.daysLeft <= 20);
    const warn = []; assert.equal(warnCertificateExpiry(info, new Date('2026-12-01T00:00:00Z'), m => warn.push(m)), true);
    assert.equal(warnCertificateExpiry(info, new Date('2026-12-01T20:00:00Z'), m => warn.push(m)), false, 'once per day');
    assert.equal(warnCertificateExpiry(info, new Date('2026-12-02T01:00:00Z'), m => warn.push(m)), true);
    assert.ok(warn.every(m => !m.includes('BEGIN')), 'certificate contents are never logged');
    const seen = [];
    const server = https.createServer({ key, cert: crt, ca: [crt], requestCert: true, rejectUnauthorized: true, minVersion: 'TLSv1.2' }, (req, res) => {
      const peer = req.socket.getPeerCertificate(); seen.push({ method: req.method, url: req.url, cn: peer && peer.subject && peer.subject.CN, proto: req.socket.getProtocol() });
      if (req.url.includes('/v1/paymentrequests/')) { res.writeHead(404, { 'content-type': 'application/json' }); return res.end(JSON.stringify([{ errorCode: 'RP04', errorMessage: 'Not found' }])); }
      res.writeHead(201, { location: `https://localhost/api/v1/paymentrequests/${id}`, paymentrequesttoken: 'TOK', sunset: 'Wed, 01 Jul 2027 00:00:00 GMT' }); res.end();
    });
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    const baseUrl = `https://localhost:${server.address().port}`;
    const real = createSwishClient({ config: { ...cfg, cert: crt, key, passphrase: undefined, ca: crt }, baseUrl, log: m => logs.push(m) });
    const missing = await real.getPaymentRequest(newId()).catch(e => e);
    assert.ok(missing instanceof SwishError && missing.kind === 'not_found' && missing.status === 404, 'mTLS works: a 404, not a TLS error');
    assert.equal(seen[0].cn, 'localhost', 'client certificate presented');
    assert.match(seen[0].proto, /TLSv1\.[23]/);
    assert.equal((await real.createPaymentRequest(id, body)).token, 'TOK');
    await real.getPaymentRequest(newId()).catch(() => {});
    // Without a client certificate the server refuses the connection.
    await assert.rejects(new Promise((resolve, reject) => https.get(baseUrl + '/v1/paymentrequests/x', { ca: crt }, resolve).on('error', reject)));
    // A client that does not trust the server cannot connect either (surfaces as a network error).
    const distrust = createSwishClient({ config: { ...cfg, cert: crt, key, passphrase: undefined, ca: undefined }, baseUrl });
    assert.equal((await distrust.getPaymentRequest(newId()).catch(e => e)).kind, 'network');
    await new Promise(r => server.close(r));
    fs.rmSync(dir, { recursive: true, force: true });
  }
  function newId() { return u.newInstructionId(); }
  console.log('Swish phase 1: utils, config validation, error mapping, deprecation warnings, certificate expiry and mutual TLS passed.');
})().catch(e => { console.error(e); process.exitCode = 1; });
