import { NextResponse } from 'next/server';

// Money is recorded in Transaktioner and Löften (the `transactions` table), which is the only
// source of the public totals. The retired legacy admin routes still exist, but they no longer
// write, so nothing can change a total without going through approval and the audit log.
export function legacyWriteBlocked() {
  return NextResponse.json(
    { error: 'Den här åtgärden är avstängd. Registrera, importera och godkänn betalningar i Transaktioner och Löften.' },
    { status: 409, headers: { 'Cache-Control': 'no-store' } }
  );
}
