import { NextRequest } from 'next/server';
import { requireAdmin } from '@/lib/auth';
import { legacyWriteBlocked } from '@/lib/admin/legacy-writes';

// Admin-only: approve or reject a pending donation.
// Retired: see lib/admin/legacy-writes.ts.
export async function PATCH(req: NextRequest) {
  const guard = await requireAdmin(req);
  if (guard) return guard;
  return legacyWriteBlocked();
}

// Retired: see lib/admin/legacy-writes.ts.
export async function PUT(req: NextRequest) {
  const guard = await requireAdmin(req);
  if (guard) return guard;
  return legacyWriteBlocked();
}

// Retired: see lib/admin/legacy-writes.ts.
export async function DELETE(req: NextRequest) {
  const guard = await requireAdmin(req);
  if (guard) return guard;
  return legacyWriteBlocked();
}
