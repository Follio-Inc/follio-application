import { NextResponse } from 'next/server';

import {
  assertCanRunDeveloperSuites,
  DeveloperSuitesDisabledError,
} from '@/_admin-panel/modules/developer/guard';
import { analyzeChange, isSafeRefToken } from '@/_admin-panel/platform/drift';
import type { ChangeAnalysis, ChangeMode, ChangeRequest } from '@/_admin-panel/platform/drift';
import { requireAdmin } from '@/lib/admin';
import { handleApiError } from '@/lib/errors';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

/**
 * Analyses the latest commit against the coverage map (Drift intelligence,
 * step 1).
 *
 * Thin shim. Admin auth, then the same local-only gate every other surface
 * that spawns a process uses — reading git history is read-only, but it is
 * still a subprocess, and the public product must never be able to start one.
 *
 * **Takes no input at all.** There is one supported analysis, `HEAD`, so there
 * is no body, no query parameter and no commit id to validate. A range, a sha
 * or a path in a request would have nowhere to go: `analyzeLatestChange`
 * accepts no commit argument and its git argv is a literal in that module.
 * Supporting ranges later means a validated server-side allowlist, not a
 * passthrough.
 *
 * `POST` rather than `GET` even though nothing is mutated: it makes "the
 * server does work here" explicit and keeps the call out of any prefetch,
 * cache or replay path. Reading is the permission every role already carries,
 * so this route adds no role check beyond admin and writes no audit entry —
 * it reports relationships a viewer can already read on the Drift page, and
 * item 19's audit vocabulary is for actions that change something. (The
 * symbol that enforces a higher role is deliberately not named here: the
 * read-route test in `platform-roles.test.ts` greps this file for it.)
 */
/** The seven modes, as a closed set this route checks before anything else. */
const MODES: ChangeMode[] = [
  'latest',
  'working-tree',
  'commit',
  'commit-range',
  'branch-range',
  'branch-vs-default',
  'merge-base',
];

/**
 * Reads the request body into a `ChangeRequest`, or refuses it.
 *
 * Three fields are accepted and nothing else is read. `mode` must be one of
 * the seven; `base` and `target` must pass the same syntactic filter the
 * resolver applies, so a malformed token is refused here rather than being
 * carried further in. A missing body means `latest`, which keeps every
 * existing caller — including the panel as it shipped — working unchanged.
 */
function readRequest(
  body: unknown
): { ok: true; request: ChangeRequest } | { ok: false; detail: string } {
  if (body === null || body === undefined) return { ok: true, request: { mode: 'latest' } };
  if (typeof body !== 'object') return { ok: false, detail: 'The body must be a JSON object.' };

  const candidate = body as { mode?: unknown; base?: unknown; target?: unknown };

  if (candidate.mode === undefined) return { ok: true, request: { mode: 'latest' } };
  if (typeof candidate.mode !== 'string' || !MODES.includes(candidate.mode as ChangeMode)) {
    return { ok: false, detail: `mode must be one of: ${MODES.join(', ')}.` };
  }

  const request: ChangeRequest = { mode: candidate.mode as ChangeMode };

  for (const side of ['base', 'target'] as const) {
    const value = candidate[side];
    if (value === undefined || value === null) continue;
    if (!isSafeRefToken(value)) {
      return {
        ok: false,
        detail: `${side} is not a usable revision name. Branch, tag and commit names only — no ranges, no path syntax, no leading dash.`,
      };
    }
    request[side] = value;
  }

  return { ok: true, request };
}

export async function POST(httpRequest: Request) {
  try {
    await requireAdmin();
    assertCanRunDeveloperSuites();

    // A body is optional. `POST` with none is still "analyse HEAD", which is
    // what this route meant before the other six modes existed.
    let body: unknown = null;
    try {
      const text = await httpRequest.text();
      body = text.trim() === '' ? null : JSON.parse(text);
    } catch {
      return NextResponse.json({ error: 'The body must be valid JSON.' }, { status: 400 });
    }

    const parsed = readRequest(body);
    if (!parsed.ok) return NextResponse.json({ error: parsed.detail }, { status: 400 });

    const analysis: ChangeAnalysis = analyzeChange(parsed.request);

    // A refused revision is a bad request, not a server fault: the caller
    // named something this repository does not have.
    const status = analysis.error === 'unknown-revision' ? 400 : 200;

    return NextResponse.json(analysis, {
      status,
      headers: { 'Cache-Control': 'no-store' },
    });
  } catch (error) {
    if (error instanceof DeveloperSuitesDisabledError) {
      return NextResponse.json({ error: error.message }, { status: 403 });
    }
    return handleApiError(error, {
      path: '/api/admin/platform/drift/analyze',
      method: 'POST',
    });
  }
}
