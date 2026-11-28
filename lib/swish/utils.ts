import { randomUUID } from 'node:crypto';

/** 32 uppercase hex characters (a v4 UUID without dashes), chosen by us as the instruction id. */
export function newInstructionId() {
  return randomUUID().replace(/-/g, '').toUpperCase();
}

/** Whole kronor to Swish's amount string, e.g. 250 -> "250.00". Our transactions hold whole kr. */
export function toSwishAmount(kr: number) {
  if (!Number.isSafeInteger(kr) || kr < 1) throw new RangeError('Amount must be a positive whole number of kronor');
  return `${kr}.00`;
}

// Conservative subset of Swish's message character set: letters (with å ä ö), digits, space and :;.,?!()"
// Other characters, including emoji and accents, are dropped or reduced to their base letter.
const KEEP = /^[A-Za-z0-9åäöÅÄÖ :;.,?!()"]$/;
function clean(text: string) {
  let out = '';
  for (const ch of String(text ?? '')) {
    if (KEEP.test(ch)) { out += ch; continue; }
    const base = ch.normalize('NFD').replace(/\p{M}/gu, '');
    out += [...base].filter(c => KEEP.test(c)).join('');
  }
  return out.replace(/\s+/g, ' ').trim();
}

/** Message shown in the payer's Swish app: max 50 characters, allowed characters only. */
export function sanitizeMessage(text: string) {
  return clean(text).slice(0, 50).trim();
}

/** payeePaymentReference: alphanumeric, max 35 characters. */
export function sanitizeReference(text: string) {
  return String(text ?? '').replace(/[^A-Za-z0-9]/g, '').slice(0, 35);
}

export type SwishStatus = 'CREATED' | 'PAID' | 'DECLINED' | 'ERROR' | 'CANCELLED';
export type DonationState = 'pending' | 'confirmed' | 'failed' | 'cancelled';

/** Swish status to our state. Unknown statuses throw, so they can never be mistaken for a payment. */
export function mapStatus(status: string): DonationState {
  switch (status) {
    case 'PAID': return 'confirmed';
    case 'DECLINED':
    case 'ERROR': return 'failed';
    case 'CANCELLED': return 'cancelled';
    case 'CREATED': return 'pending';
    default: throw new Error('Unknown Swish status');
  }
}
