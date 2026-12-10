/**
 * The Change Intelligence HTTP boundary (P0).
 *
 * Asserted against the real route handlers. The analysis itself is mocked —
 * `platform-change-modes.test.ts` covers that — so what is under test here is
 * only the gate: who may call, what a body is allowed to say, and which
 * requests reach the analyser at all.
 *
 * The negative cases are the point. A client cannot name a revision the
 * server did not validate, cannot smuggle an option through a ref, and
 * cannot reach the analyser with a mode that does not exist.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const requireAdminMock = vi.fn();
const assertGateMock = vi.fn();
const analyzeChangeMock = vi.fn();
const buildRevisionCatalogMock = vi.fn();

vi.mock('@/lib/admin', () => ({
  requireAdmin: () => requireAdminMock(),
}));

class FakeGateError extends Error {
  readonly status = 403;
  constructor() {
    super('Test suites are only available locally with DEVTOOLS_ENABLED=true');
    this.name = 'DeveloperSuitesDisabledError';
  }
}

vi.mock('@/_admin-panel/modules/developer/guard', () => ({
  assertCanRunDeveloperSuites: () => assertGateMock(),
  DeveloperSuitesDisabledError: FakeGateError,
}));

// The real validator is kept: it is the thing being tested. Only the
// analysis and the catalogue are stand-ins.
vi.mock('@/_admin-panel/platform/drift', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/_admin-panel/platform/drift')>();
  return {
    ...actual,
    analyzeChange: (...args: unknown[]) => analyzeChangeMock(...args),
    buildRevisionCatalog: () => buildRevisionCatalogMock(),
  };
});

const { POST } = await import('@/app/api/admin/platform/drift/analyze/route');
const { GET } = await import('@/app/api/admin/platform/drift/refs/route');

/** A minimal successful analysis, enough for the route to pass it through. */
function analysis(overrides: Record<string, unknown> = {}) {
  return {
    commit: null,
    scope: { mode: 'latest', label: 'x', limitations: [], analyzedAt: '2026-01-01T00:00:00.000Z' },
    files: [],
    features: [],
    transitiveFeatures: [],
    unmapped: [],
    unresolved: [],
    unitTests: [],
    pathways: [],
    summary: { changedFiles: 0 },
    error: null,
    detail: 'nothing',
    ...overrides,
  };
}

function post(body: unknown): Request {
  return new Request('http://localhost/api/admin/platform/drift/analyze', {
    method: 'POST',
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  requireAdminMock.mockResolvedValue({ adminId: 'admin_1', clerkId: 'user_1', email: 'a@b.c' });
  assertGateMock.mockReturnValue(undefined);
  analyzeChangeMock.mockReturnValue(analysis());
  buildRevisionCatalogMock.mockReturnValue({ branches: [], remotes: [], commits: [] });
});

describe('the analyze route refuses before it analyses', () => {
  it('requires an admin', async () => {
    requireAdminMock.mockRejectedValue(
      Object.assign(new Error('Admin access required'), { statusCode: 403 })
    );

    const response = await POST(post({ mode: 'latest' }));

    expect(response.status).toBeGreaterThanOrEqual(400);
    expect(analyzeChangeMock).not.toHaveBeenCalled();
  });

  it('requires the local-only gate', async () => {
    assertGateMock.mockImplementation(() => {
      throw new FakeGateError();
    });

    const response = await POST(post({ mode: 'latest' }));

    expect(response.status).toBe(403);
    expect(analyzeChangeMock).not.toHaveBeenCalled();
  });

  it('rejects a mode it does not have', async () => {
    const response = await POST(post({ mode: 'rebase-everything' }));

    expect(response.status).toBe(400);
    expect(analyzeChangeMock).not.toHaveBeenCalled();
    expect(await response.json()).toMatchObject({ error: expect.stringContaining('mode must be') });
  });

  it.each([
    '--upload-pack=touch /tmp/x',
    'main..HEAD',
    '../../etc/passwd',
    'main; rm -rf /',
    'HEAD^',
    'a~1',
  ])('rejects %j as a revision', async (token) => {
    const response = await POST(post({ mode: 'commit', target: token }));

    expect(response.status).toBe(400);
    expect(analyzeChangeMock).not.toHaveBeenCalled();
  });

  it('rejects a body that is not JSON', async () => {
    const request = new Request('http://localhost/api/admin/platform/drift/analyze', {
      method: 'POST',
      body: 'not json at all',
    });

    const response = await POST(request);

    expect(response.status).toBe(400);
    expect(analyzeChangeMock).not.toHaveBeenCalled();
  });
});

describe('the analyze route passes on only what it validated', () => {
  it('analyses HEAD when the body is empty, as it always did', async () => {
    const response = await POST(
      new Request('http://localhost/api/admin/platform/drift/analyze', { method: 'POST' })
    );

    expect(response.status).toBe(200);
    expect(analyzeChangeMock).toHaveBeenCalledWith({ mode: 'latest' });
  });

  it('forwards a valid mode and revisions', async () => {
    await POST(post({ mode: 'branch-range', base: 'main', target: 'feature/x' }));

    expect(analyzeChangeMock).toHaveBeenCalledWith({
      mode: 'branch-range',
      base: 'main',
      target: 'feature/x',
    });
  });

  it('drops a field the mode did not ask about rather than inventing one', async () => {
    await POST(post({ mode: 'latest', extra: 'ignored', base: 'main' }));

    // `extra` never reaches the analyser; `base` does, and the analyser is
    // what decides the mode has no use for it.
    expect(analyzeChangeMock).toHaveBeenCalledWith({ mode: 'latest', base: 'main' });
  });

  it('answers 400 when the analyser refuses the revision', async () => {
    analyzeChangeMock.mockReturnValue(
      analysis({ error: 'unknown-revision', detail: 'no such branch' })
    );

    const response = await POST(post({ mode: 'commit', target: 'abcdef1' }));

    expect(response.status).toBe(400);
  });

  it('is never cached', async () => {
    const response = await POST(post({ mode: 'latest' }));

    expect(response.headers.get('Cache-Control')).toBe('no-store');
  });
});

describe('the refs route', () => {
  it('requires an admin and the gate', async () => {
    assertGateMock.mockImplementation(() => {
      throw new FakeGateError();
    });

    const response = await GET();

    expect(response.status).toBe(403);
    expect(buildRevisionCatalogMock).not.toHaveBeenCalled();
  });

  it('returns the catalogue uncached', async () => {
    const response = await GET();

    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(buildRevisionCatalogMock).toHaveBeenCalledTimes(1);
  });
});
