// Verifies the mTLS setup: GET on an unknown payment request should return HTTP 404 from MSS.
const fs = require('fs');
const https = require('https');
const path = require('path');
const crypto = require('crypto');

const envFile = path.join(__dirname, '..', '.env.local');
if (fs.existsSync(envFile)) {
  for (const line of fs.readFileSync(envFile, 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
}

const env = process.env.SWISH_ENV === 'production' ? 'production' : 'test';
if (env === 'production' && process.env.SWISH_PING_ALLOW_PRODUCTION !== 'true') {
  console.error('Refusing to ping production from a script. Use SWISH_ENV=test locally.');
  process.exit(1);
}
const b64 = n => (process.env[n] ? Buffer.from(process.env[n], 'base64') : undefined);
const passphrase = process.env.SWISH_KEY_PASSPHRASE || undefined;
const ca = b64('SWISH_CA_PEM_BASE64');
const pfx = b64('SWISH_PFX_BASE64');
const cert = b64('SWISH_CERT_PEM_BASE64');
const key = b64('SWISH_KEY_PEM_BASE64');
if (!pfx && !(cert && key)) {
  console.error('Missing SWISH_PFX_BASE64 or SWISH_CERT_PEM_BASE64 + SWISH_KEY_PEM_BASE64 in .env.local');
  process.exit(1);
}
const agent = new https.Agent(pfx ? { pfx, passphrase, ca, minVersion: 'TLSv1.2' } : { cert, key, passphrase, ca, minVersion: 'TLSv1.2' });
const base = env === 'production' ? 'https://cpc.getswish.net/swish-cpcapi/api' : 'https://mss.cpc.getswish.net/swish-cpcapi/api';
const id = crypto.randomBytes(16).toString('hex').toUpperCase();

https.get(`${base}/v1/paymentrequests/${id}`, { agent }, res => {
  res.resume();
  console.log(`${env}: HTTP ${res.statusCode}`, res.statusCode === 404 ? '(expected — TLS client auth works)' : '');
  process.exit(res.statusCode === 404 ? 0 : 1);
}).on('error', e => { console.error('Ping failed:', e.message); process.exit(1); });
