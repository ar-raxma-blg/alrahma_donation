// Server-side readiness check for Swish Handel. Never send secrets to the browser.
// TODO: also validate certificate presence/expiry and payee alias once the Swish client exists.
export function swishCommerceReady(): boolean {
  return process.env.INTEGRATION_SWISH_COMMERCE === 'true';
}
