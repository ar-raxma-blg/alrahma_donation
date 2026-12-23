import { NextRequest } from 'next/server';
import { requireAdmin } from '@/lib/auth';
import { legacyWriteBlocked } from '@/lib/admin/legacy-writes';

// Bulk import donations from a CSV parsed client-side into rows of
// { name, amount, method, status, date }. Imported rows land as 'confirmed'
// by default (treat a CSV as already-reconciled records) unless the row's
// status says otherwise. Rows that fail validation are skipped and reported
// back per-row (line number + reason) instead of silently dropped.
// Retired: see lib/admin/legacy-writes.ts.
export async function POST(req: NextRequest) {
  const guard = await requireAdmin(req);
  if (guard) return guard;
  return legacyWriteBlocked();
}
