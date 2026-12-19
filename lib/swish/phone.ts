// Swedish mobile numbers for Swish E-commerce. Pure, shared by the form and the server.

/** 07xxxxxxxx, +467xxxxxxxx or 467xxxxxxxx (spaces and dashes allowed) -> 467xxxxxxxx, else null. */
export function normalizeSwedishMobile(input: string, options: { allowTestAlias?: boolean } = {}): string | null {
  const raw = String(input ?? '').replace(/[\s-]/g, '');
  let digits: string;
  if (/^07\d{8}$/.test(raw)) digits = `46${raw.slice(1)}`;
  else if (/^\+467\d{8}$/.test(raw)) digits = raw.slice(1);
  else if (/^467\d{8}$/.test(raw)) digits = raw;
  else if (options.allowTestAlias && raw === '4671234768') digits = raw; // Swish MSS test payer
  else return null;
  return digits;
}

export const MIN_AMOUNT_KR = 10;
export const MAX_AMOUNT_KR = 100_000;

/** Whole kronor, 10-100 000. Returns a Swedish error message, or null when valid. */
export function amountError(value: string): string | null {
  const v = value.trim();
  if (!/^\d+$/.test(v)) return 'Ange ett helt belopp i kronor.';
  const n = Number(v);
  if (n < MIN_AMOUNT_KR) return `Lägsta belopp är ${MIN_AMOUNT_KR} kr.`;
  if (n > MAX_AMOUNT_KR) return 'Högsta belopp är 100 000 kr.';
  return null;
}

export const PHONE_ERROR = 'Ange ett svenskt mobilnummer, till exempel 070 123 45 67.';
export const PHONE_RATE_LIMITED = 'För många försök med det här numret. Vänta en stund.';
