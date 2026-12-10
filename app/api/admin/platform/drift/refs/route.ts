import { NextResponse } from 'next/server';

import {
  assertCanRunDeveloperSuites,
  DeveloperSuitesDisabledError,
} from '@/_admin-panel/modules/developer/guard';
import { buildRevisionCatalog } from '@/_admin-panel/platform/drift';
import type { RevisionCatalog } from '@/_admin-panel/platform/drift';
import { requireAdmin } from '@/lib/admin';
import { handleApiError } from '@/lib/errors';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * The branches, remote-tracking refs and recent commits a selector can offer
 * (Change Intelligence, P0).
 *
 * Thin shim. Admin auth, then the same local-only gate every surface that
 * spawns a process uses — reading refs is read-only, but it is still a
 * subprocess, and the public product must never be able to start one.
 *
 * **Takes no input.** There is nothing to validate because there is nothing
 * to supply: the catalogue is whatever this repository has. The validation
 * that matters happens on the way back in, when the caller sends one of
 * these names to the analyze route.
 *
 * `GET` because it reads and nothing more. Reading is the permission every
 * role already carries, so this adds no role check beyond admin and writes
 * no audit entry — a viewer may already read every ref name on the Drift
 * page's existing panels.
 *
 * ## What is deliberately not here
 *
 * Anything from the remote that this clone has not fetched. The catalogue
 * reports `lastFetchedAt` so a reader can see how old the remote-tracking
 * copy is, and nothing in this route fetches to freshen it: a fetch is a
 * network write to someone else's server and a mutation of local refs, and
 * an analysis endpoint should not perform either as a side effect.
 */
export async function GET() {
  try {
    await requireAdmin();
    assertCanRunDeveloperSuites();

    const catalog: RevisionCatalog = buildRevisionCatalog();

    return NextResponse.json(catalog, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    if (error instanceof DeveloperSuitesDisabledError) {
      return NextResponse.json({ error: error.message }, { status: 403 });
    }
    return handleApiError(error, {
      path: '/api/admin/platform/drift/refs',
      method: 'GET',
    });
  }
}
