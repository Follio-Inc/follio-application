/**
 * `list_rewrite_proposals` — reading stored rewrite proposals over MCP.
 *
 * The safe tool of the three, and the assertions are about proving that: it
 * must run no model, write nothing, meter nothing, and refuse a resume or a
 * batch that is not the caller's. The one thing it genuinely has to get right
 * is not flattening three different fields into one — `verificationStatus` is
 * the agent's verdict, `decision` is the user's, `state` is where the proposal
 * sits in review, and a tool that blurred them would let an assistant tell a
 * user a change was approved when nobody had approved it.
 *
 * The proposal service is mocked here. Its own behaviour — ownership scoping,
 * staleness, the state machine — is covered by
 * `__tests__/resume-proposals-service.test.ts`,
 * `__tests__/resume-proposals-security.test.ts` and the Postgres integration
 * suite; re-testing it here would be testing the proposal system rather than
 * this integration.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { McpAuthContext, McpToolHandlers } from '@/lib/mcp/server';

const requireOwnedResumeMock = vi.fn();
const listProposalBatchesMock = vi.fn();
const loadBatchMock = vi.fn();
const runResumeOrchestratorMock = vi.fn();
const persistProposalBatchMock = vi.fn();
const findBatchByIdempotencyKeyMock = vi.fn();

import { createFakeReservationDb, type FakeReservationDb } from './utils/fake-reservation-db';

const reservationDb = createFakeReservationDb();

vi.mock('@/lib/db', () => ({
  db: {
    $queryRaw: (...args: unknown[]) => reservationDb.$queryRaw(...args),
    $transaction: (...args: Parameters<FakeReservationDb['$transaction']>) =>
      reservationDb.$transaction(...args),
    agentRunReservation: {
      deleteMany: (...args: Parameters<FakeReservationDb['agentRunReservation']['deleteMany']>) =>
        reservationDb.agentRunReservation.deleteMany(...args),
      findMany: (...args: Parameters<FakeReservationDb['agentRunReservation']['findMany']>) =>
        reservationDb.agentRunReservation.findMany(...args),
      create: (...args: Parameters<FakeReservationDb['agentRunReservation']['create']>) =>
        reservationDb.agentRunReservation.create(...args),
      updateMany: (...args: Parameters<FakeReservationDb['agentRunReservation']['updateMany']>) =>
        reservationDb.agentRunReservation.updateMany(...args),
    },
  },
}));

vi.mock('@/lib/ai-client', () => ({ isAIAvailable: () => true }));
vi.mock('@/lib/features', () => ({ isMultiAgentResumeEnabled: () => true }));

vi.mock('@/lib/ai-connector/resume-target', async () => {
  const actual = await vi.importActual<typeof import('@/lib/ai-connector/resume-target')>(
    '@/lib/ai-connector/resume-target'
  );
  return { ...actual, requireOwnedResume: (...a: unknown[]) => requireOwnedResumeMock(...a) };
});

vi.mock('@/services/agents/resume/orchestrator.agent', async () => {
  // ORCHESTRATOR_MODES backs a sibling tool's input schema, so the real
  // constant has to survive the mock. The runner is replaced purely so this
  // file can assert it is never called.
  const actual = await vi.importActual<
    typeof import('@/services/agents/resume/orchestrator.agent')
  >('@/services/agents/resume/orchestrator.agent');
  return { ...actual, runResumeOrchestrator: (...a: unknown[]) => runResumeOrchestratorMock(...a) };
});

vi.mock('@/services/resume-proposals.service', () => ({
  listProposalBatches: (...a: unknown[]) => listProposalBatchesMock(...a),
  loadBatch: (...a: unknown[]) => loadBatchMock(...a),
  persistProposalBatch: (...a: unknown[]) => persistProposalBatchMock(...a),
  findBatchByIdempotencyKey: (...a: unknown[]) => findBatchByIdempotencyKeyMock(...a),
}));

import { Errors } from '@/lib/errors';
import { REVIEW_BATCH_PARAM, builderReviewPath } from '@/lib/resume-proposals/review-link';
import { MCP_TOOLS, toolInputSchemas } from '@/lib/mcp/tools';
import { listConnectorRewriteProposals } from '@/services/resume-analysis.service';

import { createTestMcp } from './utils/mcp-client';

const USER_ID = 'user_internal_1';
const RESUME_ID = 'resume_abc123';
const BATCH_ID = 'batch_1';

const OWNED_RESUME = {
  resumeId: RESUME_ID,
  title: 'Backend Engineer',
  handle: 'alex',
  headline: null,
  status: 'DRAFT',
  visibility: 'PRIVATE',
  updatedAt: '2026-01-01T00:00:00.000Z',
  isActive: false,
};

function batchSummary(overrides: Record<string, unknown> = {}) {
  return {
    id: BATCH_ID,
    resumeId: RESUME_ID,
    mode: 'jd',
    status: 'COMPLETE',
    rootRunId: 'run_root_1',
    summary: 'Two bullets could carry numbers.',
    openQuestions: ['How many users did the migration affect?'],
    limitations: ['Could not verify the headcount claim.'],
    revisionAttempts: 1,
    counts: {
      total: 2,
      pendingReview: 1,
      approved: 1,
      rejected: 0,
      applied: 0,
      unavailable: 0,
      stale: 0,
    },
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-02T00:00:00.000Z',
    ...overrides,
  };
}

function storedProposals() {
  return [
    {
      id: 'prop_pending',
      batchId: BATCH_ID,
      agentProposalId: 'p1',
      targetRef: 'experience:exp1:bullets:0',
      section: 'experience',
      targetRecordId: 'exp1',
      fieldName: 'bullets',
      arrayIndex: 0,
      label: 'experience · bullets #1',
      originalText: 'Worked on the payments service.',
      proposedText: 'Rebuilt the payments service, cutting p99 latency to [__] ms.',
      explanation: 'Names the work and invites a figure.',
      sourceEvidence: ['payments service'],
      keywordsAddressed: ['payments'],
      uncertainties: [],
      verificationStatus: 'APPROVED',
      verificationReason: 'Every claim is supported by the resume.',
      deterministicIssues: null,
      revisionRound: 1,
      decision: 'NONE',
      state: 'PENDING_REVIEW',
      stateReason: null,
      stale: false,
      staleDetail: null,
      applicable: false,
      createdAt: '2026-01-01T00:00:00.000Z',
      decidedAt: null,
      appliedAt: null,
    },
    {
      id: 'prop_stale',
      batchId: BATCH_ID,
      agentProposalId: 'p2',
      targetRef: 'experience:exp1:bullets:1',
      section: 'experience',
      targetRecordId: 'exp1',
      fieldName: 'bullets',
      arrayIndex: 1,
      label: 'experience · bullets #2',
      originalText: 'Wrote the on-call runbook.',
      proposedText: 'Wrote the on-call runbook now used by [__] engineers.',
      explanation: 'Invites a figure.',
      sourceEvidence: ['on-call runbook'],
      keywordsAddressed: [],
      uncertainties: ['Headcount unknown.'],
      verificationStatus: 'APPROVED',
      verificationReason: 'Supported.',
      deterministicIssues: null,
      revisionRound: 1,
      decision: 'APPROVED',
      state: 'STALE',
      stateReason: 'The resume changed after this suggestion was written.',
      stale: true,
      staleDetail: 'The bullet no longer reads the way this suggestion expects.',
      applicable: false,
      createdAt: '2026-01-01T00:00:00.000Z',
      decidedAt: '2026-01-02T00:00:00.000Z',
      appliedAt: null,
    },
  ];
}

beforeEach(() => {
  vi.resetAllMocks();
  reservationDb.reset();
  requireOwnedResumeMock.mockResolvedValue(OWNED_RESUME);
  listProposalBatchesMock.mockResolvedValue([batchSummary()]);
  loadBatchMock.mockResolvedValue({ batch: batchSummary(), proposals: storedProposals() });
});

// ============================================================================
// CATALOG
// ============================================================================

describe('the MCP tool catalog', () => {
  const tool = MCP_TOOLS.find((entry) => entry.name === 'list_rewrite_proposals');

  it('registers the tool and raises the catalog to twenty-five', () => {
    expect(tool).toBeDefined();
    expect(MCP_TOOLS).toHaveLength(25);
    expect(Object.keys(toolInputSchemas)).toHaveLength(25);
  });

  it('asks only for read, never draft or apply', () => {
    // A read must never be the reason a connection holds write authority.
    expect(tool?.requiredScope).toBe('follio.read');
  });

  it('advertises itself as read-only and non-destructive', () => {
    expect(tool?.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
  });

  it('takes resumeId and an optional batchId, and nothing else', () => {
    const schema = tool?.inputSchema as {
      properties: Record<string, unknown>;
      required?: string[];
      additionalProperties?: boolean;
    };
    expect(Object.keys(schema.properties).sort()).toEqual(['batchId', 'resumeId']);
    expect(schema.required).toEqual(['resumeId']);
    expect(schema.additionalProperties).toBe(false);
  });

  it('accepts a call with no batchId and rejects one with no resume', () => {
    const schema = toolInputSchemas.list_rewrite_proposals;
    expect(schema.safeParse({ resumeId: RESUME_ID }).success).toBe(true);
    expect(schema.safeParse({ resumeId: RESUME_ID, batchId: BATCH_ID }).success).toBe(true);
    expect(schema.safeParse({}).success).toBe(false);
    expect(schema.safeParse({ resumeId: RESUME_ID, batchId: '' }).success).toBe(false);
  });
});

// ============================================================================
// WHAT IT MUST NOT DO
// ============================================================================

describe('reading proposals is never a run', () => {
  it('invokes no agent and spends no tokens', async () => {
    await listConnectorRewriteProposals(USER_ID, { resumeId: RESUME_ID, batchId: BATCH_ID });

    expect(runResumeOrchestratorMock).not.toHaveBeenCalled();
  });

  it('consumes no rate-limit slot, so reading never locks a user out', async () => {
    for (let i = 0; i < 12; i++) {
      await listConnectorRewriteProposals(USER_ID, { resumeId: RESUME_ID, batchId: BATCH_ID });
    }

    // The window allows five slots. Twelve reads leaving the ledger empty is
    // the point: a user who paid for one rewrite can still look at it.
    expect(reservationDb.rows()).toHaveLength(0);
  });

  it('writes nothing through the proposal service', async () => {
    await listConnectorRewriteProposals(USER_ID, { resumeId: RESUME_ID, batchId: BATCH_ID });

    expect(persistProposalBatchMock).not.toHaveBeenCalled();
  });

  it('refuses before reading anything when the resume is not the caller\u2019s', async () => {
    requireOwnedResumeMock.mockRejectedValueOnce(Errors.badRequest('No resume matched.'));

    await expect(
      listConnectorRewriteProposals(USER_ID, { resumeId: 'resume_someone_else' })
    ).rejects.toThrow();

    expect(listProposalBatchesMock).not.toHaveBeenCalled();
    expect(loadBatchMock).not.toHaveBeenCalled();
  });

  it('passes the authenticated user id to every read, never one from the call', async () => {
    await listConnectorRewriteProposals(USER_ID, { resumeId: RESUME_ID, batchId: BATCH_ID });

    expect(requireOwnedResumeMock).toHaveBeenCalledWith(USER_ID, RESUME_ID);
    expect(listProposalBatchesMock).toHaveBeenCalledWith(USER_ID, RESUME_ID);
    expect(loadBatchMock).toHaveBeenCalledWith(USER_ID, RESUME_ID, BATCH_ID);
  });

  it('lets a not-found batch surface rather than inventing an empty one', async () => {
    // Ownership scoping lives in the service's `where` clause, so "not yours"
    // and "does not exist" are the same 404. Swallowing it here would turn a
    // refusal into a confident "no proposals".
    loadBatchMock.mockRejectedValueOnce(Errors.notFound('Proposal batch'));

    await expect(
      listConnectorRewriteProposals(USER_ID, { resumeId: RESUME_ID, batchId: 'batch_not_mine' })
    ).rejects.toThrow();
  });
});

// ============================================================================
// RESULT SHAPE
// ============================================================================

describe('what the assistant gets back', () => {
  it('lists batch summaries without proposals when no batchId is given', async () => {
    const result = await listConnectorRewriteProposals(USER_ID, { resumeId: RESUME_ID });

    expect(loadBatchMock).not.toHaveBeenCalled();
    expect(result.batches).toHaveLength(1);
    expect(result.batches[0]).toMatchObject({
      batchId: BATCH_ID,
      mode: 'jd',
      status: 'COMPLETE',
      counts: { total: 2, pendingReview: 1, approved: 1 },
    });
    expect(result.proposals).toBeUndefined();
    expect(result.batchId).toBeUndefined();
    // And it says how to get them, so the model does not guess.
    expect(result.note).toContain('batchId');
  });

  it('returns the batch\u2019s proposals when a batchId is given', async () => {
    const result = await listConnectorRewriteProposals(USER_ID, {
      resumeId: RESUME_ID,
      batchId: BATCH_ID,
    });

    expect(result.batchId).toBe(BATCH_ID);
    expect(result.proposals).toHaveLength(2);
    expect(result.openQuestions).toEqual(['How many users did the migration affect?']);
    expect(result.limitations).toEqual(['Could not verify the headcount claim.']);
  });

  it('carries every field a reviewer needs for one proposal', async () => {
    const result = await listConnectorRewriteProposals(USER_ID, {
      resumeId: RESUME_ID,
      batchId: BATCH_ID,
    });

    expect(result.proposals?.[0]).toEqual({
      proposalId: 'prop_pending',
      targetRef: 'experience:exp1:bullets:0',
      label: 'experience · bullets #1',
      originalText: 'Worked on the payments service.',
      proposedText: 'Rebuilt the payments service, cutting p99 latency to [__] ms.',
      explanation: 'Names the work and invites a figure.',
      verificationStatus: 'APPROVED',
      verificationReason: 'Every claim is supported by the resume.',
      keywordsAddressed: ['payments'],
      uncertainties: [],
      revisionRound: 1,
      state: 'PENDING_REVIEW',
      decision: 'NONE',
      applicable: false,
      stale: false,
      staleDetail: null,
      stateReason: null,
    });
  });

  it('keeps the verifier\u2019s verdict, the user\u2019s decision and the state apart', async () => {
    const result = await listConnectorRewriteProposals(USER_ID, {
      resumeId: RESUME_ID,
      batchId: BATCH_ID,
    });

    const pending = result.proposals?.[0];
    const stale = result.proposals?.[1];

    // Verified but nobody has decided: not applicable.
    expect(pending).toMatchObject({
      verificationStatus: 'APPROVED',
      decision: 'NONE',
      state: 'PENDING_REVIEW',
      applicable: false,
    });

    // Verified AND approved by the user, but the resume moved underneath it.
    // All three agreeing is still not enough, and the reason comes through.
    expect(stale).toMatchObject({
      verificationStatus: 'APPROVED',
      decision: 'APPROVED',
      state: 'STALE',
      applicable: false,
      stale: true,
    });
    expect(stale?.staleDetail).toContain('no longer reads');
    expect(stale?.stateReason).toContain('changed');
  });

  it('tells the assistant it cannot approve or apply from here', async () => {
    const result = await listConnectorRewriteProposals(USER_ID, {
      resumeId: RESUME_ID,
      batchId: BATCH_ID,
    });

    expect(result.note).toMatch(/read-only/i);
    expect(result.note).toContain('Follio');
  });

  it('hands back a review link for the batch, and only when there is one', async () => {
    const listed = await listConnectorRewriteProposals(USER_ID, { resumeId: RESUME_ID });
    // Nothing to review yet means nothing to link to.
    expect(listed.reviewUrl).toBeUndefined();

    const opened = await listConnectorRewriteProposals(USER_ID, {
      resumeId: RESUME_ID,
      batchId: BATCH_ID,
    });
    expect(opened.reviewUrl).toContain(builderReviewPath(BATCH_ID));
    expect(new URL(opened.reviewUrl!).searchParams.get(REVIEW_BATCH_PARAM)).toBe(BATCH_ID);
  });

  it('builds a link the Builder can actually read back', () => {
    // The connector writes this query key and the Builder reads it. If they
    // ever disagree the link silently opens the generate pane instead of the
    // batch, which looks like a working link and is not one.
    const url = new URL(`https://follio.test${builderReviewPath('batch with/odd?chars')}`);
    expect(url.pathname).toBe('/builder');
    expect(url.searchParams.get(REVIEW_BATCH_PARAM)).toBe('batch with/odd?chars');
  });

  it('returns an empty list rather than failing when nothing has been proposed', async () => {
    listProposalBatchesMock.mockResolvedValueOnce([]);

    const result = await listConnectorRewriteProposals(USER_ID, { resumeId: RESUME_ID });

    expect(result.batches).toEqual([]);
    expect(result.proposals).toBeUndefined();
  });
});

// ============================================================================
// DISPATCH THROUGH THE REAL SDK SERVER
// ============================================================================

describe('dispatch through the MCP server', () => {
  function ctxWith(scopes: string[]): McpAuthContext {
    return { userId: USER_ID, clerkId: 'c1', scopes, clientLabel: 'Claude' };
  }

  const handlers = new Proxy(
    {
      listRewriteProposals: (_c: unknown, input: unknown) =>
        listConnectorRewriteProposals(USER_ID, input as { resumeId: string; batchId?: string }),
    },
    { get: (t, k) => (k in t ? (t as never)[k] : async () => ({})) }
  ) as unknown as McpToolHandlers;

  it('lists the tool among twenty-five', async () => {
    const { send } = createTestMcp(handlers, ctxWith(['follio.read']));
    const listed = await send(
      { jsonrpc: '2.0', id: 1, method: 'tools/list' },
      { headers: { 'mcp-protocol-version': '2025-06-18' } }
    );

    const names = (listed.body?.result.tools as Array<{ name: string }>).map((t) => t.name);
    expect(names).toHaveLength(25);
    expect(names).toContain('list_rewrite_proposals');
  });

  it('runs end to end and returns the proposals', async () => {
    const { callTool } = createTestMcp(handlers, ctxWith(['follio.read']));
    const result = await callTool('list_rewrite_proposals', {
      resumeId: RESUME_ID,
      batchId: BATCH_ID,
    });

    expect(result.isError).toBeFalsy();
    const payload = JSON.parse(result.content[0].text);
    expect(payload.batchId).toBe(BATCH_ID);
    expect(payload.proposals).toHaveLength(2);
  });

  it('is refused when the connection holds no read scope', async () => {
    // follio.draft is the *stronger* scope. It still must not stand in for
    // read: scopes are not a ladder.
    const { callTool } = createTestMcp(handlers, ctxWith(['follio.draft']));
    const result = await callTool('list_rewrite_proposals', { resumeId: RESUME_ID });

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('follio.read');
    expect(listProposalBatchesMock).not.toHaveBeenCalled();
  });
});
