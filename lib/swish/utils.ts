import crypto from 'crypto';

// 32 uppercase hex chars (a UUIDv4 without dashes) – the id Swish expects in the PUT path.
export const newInstructionId = () => crypto.randomUUID().replace(/-/g, '').toUpperCase();
// Short, alphanumeric reference (max 35 chars for Swish). 8 chars from an unambiguous alphabet.
export function newPayeeReference() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  return Array.from(crypto.randomBytes(8), b => alphabet[b % alphabet.length]).join('');
}
export const toSwishAmount = (kr: number) => kr.toFixed(2);
export const sha256 = (v: string) => crypto.createHash('sha256').update(v).digest('hex');

// Swish message: max 50 chars, letters/digits/space and a few symbols. Emoji etc. stripped.
export function sanitizeMessage(text: string) {
  return text.replace(/[^A-Za-z0-9åäöÅÄÖéÉüÜ .,:;!?()\-_+\/]/g, '').trim().slice(0, 50);
}

// 0701234567 | +46701234567 | 46701234567 -> 46701234567. Swedish mobile numbers only.
// Swish MSS test payer (4671234768) is accepted only when SWISH_ENV is not 'production'.
export const SWISH_TEST_PAYER = '4671234768';
export function normalizeMobile(input: string): string | null {
  const v = input.replace(/[\s-]/g, '').replace(/^\+/, '');
  if (process.env.SWISH_ENV !== 'production' && v === SWISH_TEST_PAYER) return v;
  const m = v.match(/^(?:0046|46|0)(7[02369]\d{7})$/);
  return m ? `46${m[1]}` : null;
}

export function mapStatus(status: string): 'confirmed' | 'failed' | 'cancelled' | 'pending' {
  if (status === 'PAID') return 'confirmed';
  if (status === 'DECLINED' || status === 'ERROR') return 'failed';
  if (status === 'CANCELLED') return 'cancelled';
  return 'pending';
}
