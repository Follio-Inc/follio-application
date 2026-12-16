/**
 * `propose_resume_rewrite` — the MCP tool that generates verified rewrites.
 *
 * The dangerous tool of the pair, so the assertions concentrate on what it must
 * never do: run for someone who does not own the resume, run on the cheap
 * engine that has no verifier, pay twice for a retry, touch resume text, or
 * hand back a proposal as applicable that the Verification Agent did not
 * approve.
 *
 * The orchestrator and the persistence layer are mocked here. The real ones are
 * covered by `__tests__/agents/resume-rewrite-orchestration.test.ts` and
 * `__tests__/resume-proposals-service.test.ts`; re-testing them would be
 * testing the rewrite system rather than this integration.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { McpAuthContext, McpToolHandlers } from '@/lib/mcp/server';

const requireOwnedResumeMock = vi.fn();
const isAIAvailableMock = vi.fn(() => true);
const isMultiAgentEnabledMock = vi.fn(() => true);
const runResumeOrchestratorMock = vi.fn();
const persistProposalBatchMock = vi.fn();
const findBatchByIdempotencyKeyMock = vi.fn();

import { createFakeReservationDb, type FakeReservationDb } from './utils/fake-reservation-db';

const reservationDb = createFakeReservationDb();

vi.mock('@/lib/db', () => ({
  db: {
    // The limiter reserves slots in Postgres now. Forwarded lazily because
    // this factory runs before the module body; see the header of
    // fake-reservation-db for what it does and does not stand in for.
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

vi.mock('@/lib/ai-client', () => ({ isAIAvailable: () => isAIAvailableMock() }));
vi.mock('@/lib/features', () => ({
  isMultiAgentResumeEnabled: () => isMultiAgentEnabledMock(),
}));

vi.mock('@/lib/ai-connector/resume-target', async () => {
  const actual = await vi.importActual<typeof import('@/lib/ai-connector/resume-target')>(
    '@/lib/ai-connector/resume-target'
  );
  return { ...actual, requireOwnedResume: (...a: unknown[]) => requireOwnedResumeMock(...a) };
});

vi.mock('@/services/agents/resume/orchestrator.agent', async () => {
  // ORCHESTRATOR_MODES backs the tool's input schema, so the real constant has
  // to survive the mock — only the runner is replaced.
  const actual = await vi.importActual<
    typeof import('@/services/agents/resume/orchestrator.agent')
  >('@/services/agents/resume/orchestrator.agent');
  return { ...actual, runResumeOrchestrator: (...a: unknown[]) => runResumeOrchestratorMock(...a) };
});

vi.mock('@/services/resume-proposals.service', () => ({
  persistProposalBatch: (...a: unknown[]) => persistProposalBatchMock(...a),
  findBatchByIdempotencyKey: (...a: unknown[]) => findBatchByIdempotencyKeyMock(...a),
}));

import { MCP_TOOLS, toolInputSchemas } from '@/lib/mcp/tools';
import { REVIEW_BATCH_PARAM } from '@/lib/resume-proposals/review-link';
import { RUN_COST } from '@/app/api/resumes/[resumeId]/agent/rate-limit';
import { runConnectorResumeRewrite } from '@/services/resume-analysis.service';

import { createTestMcp } from './utils/mcp-client';

const USER_ID = 'user_internal_1';
const RESUME_ID = 'resume_abc123';
const KEY = 'idem-key-12345678';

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

function storedBatch(overrides: Record<string, unknown> = {}) {
  return {
    batch: {
      id: 'batch_1',
      resumeId: RESUME_ID,
      mode: 'general',
      status: 'COMPLETE',
      rootRunId: 'run_root_1',
      summary: 'Two bullets could carry numbers.',
      openQuestions: ['How many users did the migration affect?'],
      limitations: [],
      revisionAttempts: 1,
      counts: {
        total: 2,
        pendingReview: 1,
        approved: 0,
        rejected: 0,
        applied: 0,
        unavailable: 1,
        stale: 0,
      },
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      ...overrides,
    },
    proposals: [
      {
        id: 'prop_ok',
        batchId: 'batch_1',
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
      },
      {
        id: 'prop_rejected',
        batchId: 'batch_1',
        targetRef: 'experience:exp1:bullets:1',
        label: 'experience · bullets #2',
        originalText: 'Helped the team.',
        proposedText: 'Led a team of 12 engineers across three continents.',
        explanation: 'Adds scale.',
        verificationStatus: 'REJECTED',
        verificationReason: 'The resume never states a team size.',
        keywordsAddressed: [],
        uncertainties: ['team size'],
        revisionRound: 1,
        state: 'UNAVAILABLE',
        decision: 'NONE',
        applicable: false,
        stale: false,
      },
    ],
  };
}

beforeEach(() => {
  vi.resetAllMocks();
  reservationDb.reset();
  isAIAvailableMock.mockReturnValue(true);
  isMultiAgentEnabledMock.mockReturnValue(true);
  requireOwnedResumeMock.mockResolvedValue(OWNED_RESUME);
  findBatchByIdempotencyKeyMock.mockResolvedValue(null);
  persistProposalBatchMock.mockResolvedValue(storedBatch());
  runResumeOrchestratorMock.mockResolvedValue({
    output: { resumeId: RESUME_ID, mode: 'general', rewriteRequested: true, summary: 's' },
    run: {
      status: 'succeeded',
      totalTokensUsed: { input: 20000, output: 4000 },
      rootRunId: 'run_root_1',
    },
  });
});

describe('the MCP tool catalog', () => {
  it('now exposes twenty-nine tools', () => {
    expect(MCP_TOOLS).toHaveLength(29);
    expect(Object.keys(toolInputSchemas)).toHaveLength(29);
  });

  it('keeps the twenty that already existed', () => {
    const names = MCP_TOOLS.map((t) => t.name);
    for (const existing of [
      'list_resumes',
      'get_resume',
      'create_resume',
      'clone_resume',
      'download_resume',
      'open_in_builder',
      'rename_resume',
      'delete_resumes',
      'list_drafts',
      'propose_summary',
      'propose_experience',
      'propose_project',
      'apply_draft',
      'discard_draft',
      'get_resume_lines',
      'suggest_resume_edits',
      'apply_resume_edits',
      'undo_resume_edits',
      'list_resume_edits',
      'analyze_resume',
    ]) {
      expect(names).toContain(existing);
    }
  });

  it('needs follio.draft, and is not marked read-only or destructive', () => {
    const tool = MCP_TOOLS.find((t) => t.name === 'propose_resume_rewrite');
    expect(tool?.requiredScope).toBe('follio.draft');
    // Not read-only: it stores proposal rows. Not destructive: it changes no
    // resume content, and nothing it writes can be applied from here.
    expect(tool?.annotations.readOnlyHint).toBe(false);
    expect(tool?.annotations.destructiveHint).toBe(false);
  });

  it('offers only the three real orchestrator modes, not the keywords view', () => {
    const tool = MCP_TOOLS.find((t) => t.name === 'propose_resume_rewrite');
    const mode = (tool?.inputSchema.properties as Record<string, { enum?: string[] }>).mode;
    expect(mode?.enum).toEqual(['general', 'jd', 'role']);
  });

  it('takes no proposal text from the caller', () => {
    const props = toolInputSchemas.propose_resume_rewrite.parse({
      resumeId: RESUME_ID,
      proposedText: 'whatever I want',
      verificationStatus: 'APPROVED',
    });
    expect(props).not.toHaveProperty('proposedText');
    expect(props).not.toHaveProperty('verificationStatus');
  });
});

describe('scope enforcement, through the real SDK handler', () => {
  const ctx: McpAuthContext = {
    userId: USER_ID,
    clerkId: 'c1',
    scopes: ['follio.read'],
    clientLabel: 'Claude',
  };
  const proposeResumeRewrite = vi.fn(async (_i: unknown) => ({ batchId: 'b' }));
  const handlers = new Proxy(
    { proposeResumeRewrite: (_c: unknown, i: unknown) => proposeResumeRewrite(i) },
    { get: (t, k) => (k in t ? (t as never)[k] : async () => ({})) }
  ) as unknown as McpToolHandlers;
  const { callTool } = createTestMcp(handlers, ctx);

  it('refuses a read-only connection', async () => {
    const result = await callTool('propose_resume_rewrite', { resumeId: RESUME_ID });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('follio.draft');
    expect(proposeResumeRewrite).not.toHaveBeenCalled();
  });

  it('allows a connection granted follio.draft', async () => {
    const result = await callTool(
      'propose_resume_rewrite',
      { resumeId: RESUME_ID },
      { ...ctx, scopes: ['follio.read', 'follio.draft'] }
    );
    expect(result.isError).toBeFalsy();
    expect(proposeResumeRewrite).toHaveBeenCalledTimes(1);
  });
});

describe('nothing billable runs before the checks pass', () => {
  it('rejects a resume the user does not own', async () => {
    const { Errors } = await import('@/lib/errors');
    requireOwnedResumeMock.mockRejectedValueOnce(Errors.badRequest('No resume matches'));
    await expect(runConnectorResumeRewrite(USER_ID, { resumeId: RESUME_ID })).rejects.toThrow(
      'No resume matches'
    );
    expect(runResumeOrchestratorMock).not.toHaveBeenCalled();
    expect(persistProposalBatchMock).not.toHaveBeenCalled();
  });

  it('refuses when the multi-agent flag is off, because there is no verifier', async () => {
    isMultiAgentEnabledMock.mockReturnValue(false);
    await expect(runConnectorResumeRewrite(USER_ID, { resumeId: RESUME_ID })).rejects.toThrow(
      'multi-agent engine'
    );
    expect(runResumeOrchestratorMock).not.toHaveBeenCalled();
    expect(persistProposalBatchMock).not.toHaveBeenCalled();
  });

  it('refuses a jd rewrite with no job description', async () => {
    await expect(
      runConnectorResumeRewrite(USER_ID, { resumeId: RESUME_ID, mode: 'jd' })
    ).rejects.toThrow();
    expect(runResumeOrchestratorMock).not.toHaveBeenCalled();
  });

  it('refuses when AI is not configured', async () => {
    isAIAvailableMock.mockReturnValue(false);
    await expect(runConnectorResumeRewrite(USER_ID, { resumeId: RESUME_ID })).rejects.toThrow(
      'AI is not configured'
    );
    expect(runResumeOrchestratorMock).not.toHaveBeenCalled();
  });
});

describe('the orchestrator call', () => {
  it('authorizes rewriting explicitly and pins the owned resume', async () => {
    await runConnectorResumeRewrite(USER_ID, { resumeId: 'alex' });
    const [input, auth] = runResumeOrchestratorMock.mock.calls[0] as [
      Record<string, unknown>,
      { userId: string },
    ];
    expect(input.rewrite).toBe(true);
    expect(input.resumeId).toBe(RESUME_ID);
    expect(auth).toEqual({ userId: USER_ID });
  });

  it('charges the rewrite price out of the shared window', async () => {
    const { RUN_COST, RATE_LIMIT } = await import('@/app/api/resumes/[resumeId]/agent/rate-limit');
    expect(RUN_COST.rewrite).toBe(3);
    await runConnectorResumeRewrite(USER_ID, { resumeId: RESUME_ID });
    // 3 of 5 slots are gone, so a second rewrite cannot fit in the window.
    await expect(runConnectorResumeRewrite(USER_ID, { resumeId: RESUME_ID })).rejects.toThrow(
      'Too many analyses'
    );
    expect(RATE_LIMIT.maxRunsPerWindow).toBe(5);
  });

  it('releases the slot when the orchestrator throws', async () => {
    runResumeOrchestratorMock.mockRejectedValueOnce(new Error('boom'));
    await expect(runConnectorResumeRewrite(USER_ID, { resumeId: RESUME_ID })).rejects.toThrow(
      'boom'
    );
    reservationDb.reset();
    await expect(
      runConnectorResumeRewrite(USER_ID, { resumeId: RESUME_ID })
    ).resolves.toBeDefined();
  });

  it('passes only server-validated values into persistence', async () => {
    await runConnectorResumeRewrite(USER_ID, { resumeId: RESUME_ID, idempotencyKey: KEY });
    const [input] = persistProposalBatchMock.mock.calls[0] as [Record<string, unknown>];
    expect(input).toMatchObject({ userId: USER_ID, resumeId: RESUME_ID, idempotencyKey: KEY });
    // The orchestrator's own validated output object is handed straight to
    // persistence; nothing from the tool call reaches it except the key.
    const produced = await runResumeOrchestratorMock.mock.results[0].value;
    expect(input.output).toBe(produced.output);
    expect(input.rootRunId).toBe('run_root_1');
    expect(Object.keys(input).sort()).toEqual([
      'idempotencyKey',
      'output',
      'resumeId',
      'rootRunId',
      'userId',
    ]);
  });
});

describe('idempotency', () => {
  it('returns the stored batch without running or paying again', async () => {
    findBatchByIdempotencyKeyMock.mockResolvedValue(storedBatch());
    const result = await runConnectorResumeRewrite(USER_ID, {
      resumeId: RESUME_ID,
      idempotencyKey: KEY,
    });
    expect(result.reused).toBe(true);
    expect(result.batchId).toBe('batch_1');
    expect(runResumeOrchestratorMock).not.toHaveBeenCalled();
    expect(persistProposalBatchMock).not.toHaveBeenCalled();
    expect(result.tokensUsed).toBe(0);
  });

  it('checks the key before reserving a rate-limit slot', async () => {
    const { reserveAgentRun, releaseAgentRunReservation } =
      await import('@/app/api/resumes/[resumeId]/agent/rate-limit');
    findBatchByIdempotencyKeyMock.mockResolvedValue(storedBatch());
    await runConnectorResumeRewrite(USER_ID, { resumeId: RESUME_ID, idempotencyKey: KEY });
    // The whole window is still free: a reused batch costs nothing.
    for (let i = 0; i < 5; i++) {
      const slot = await reserveAgentRun(USER_ID);
      expect(slot.allowed).toBe(true);
      if (slot.allowed) await releaseAgentRunReservation(slot.reservationId);
    }
  });

  it('runs normally when no key is supplied', async () => {
    await runConnectorResumeRewrite(USER_ID, { resumeId: RESUME_ID });
    expect(findBatchByIdempotencyKeyMock).not.toHaveBeenCalled();
    expect(runResumeOrchestratorMock).toHaveBeenCalledTimes(1);
  });
});

describe('what the assistant is told', () => {
  it('reports the batch, its counts and every proposal with its verdict', async () => {
    const result = await runConnectorResumeRewrite(USER_ID, { resumeId: RESUME_ID });
    expect(result).toMatchObject({
      batchId: 'batch_1',
      resumeId: RESUME_ID,
      mode: 'general',
      engine: 'multi-agent',
      status: 'COMPLETE',
      reused: false,
      revisionAttempts: 1,
      tokensUsed: 24000,
    });
    expect(result.counts.total).toBe(2);
    expect(result.openQuestions).toHaveLength(1);
    expect(result.proposals).toHaveLength(2);
  });

  it('points the user at the Builder to review, without claiming it can approve', async () => {
    const result = await runConnectorResumeRewrite(USER_ID, { resumeId: RESUME_ID });

    // A link to the batch the run just stored...
    expect(new URL(result.reviewUrl).pathname).toBe('/builder');
    expect(new URL(result.reviewUrl).searchParams.get(REVIEW_BATCH_PARAM)).toBe('batch_1');

    // ...and instructions that keep approval where it belongs. The note names
    // open_in_builder because the Builder reviews whichever resume it has
    // open, so the link alone is not enough.
    expect(result.note).toContain('open_in_builder');
    expect(result.note).toContain('reviewUrl');
    expect(result.note).toMatch(/done by the user in Follio/i);
  });

  it('preserves each verification outcome verbatim', async () => {
    const result = await runConnectorResumeRewrite(USER_ID, { resumeId: RESUME_ID });
    const approved = result.proposals.find((p) => p.proposalId === 'prop_ok');
    const rejected = result.proposals.find((p) => p.proposalId === 'prop_rejected');

    expect(approved?.verificationStatus).toBe('APPROVED');
    expect(approved?.originalText).toBe('Worked on the payments service.');
    expect(approved?.proposedText).toContain('[__]');

    expect(rejected?.verificationStatus).toBe('REJECTED');
    expect(rejected?.verificationReason).toContain('never states a team size');
    expect(rejected?.state).toBe('UNAVAILABLE');
  });

  it('never reports a proposal as applicable straight out of generation', async () => {
    // The state machine requires a human decision first. Generation alone can
    // never produce something the user has already approved.
    const result = await runConnectorResumeRewrite(USER_ID, { resumeId: RESUME_ID });
    for (const proposal of result.proposals) {
      expect(proposal.applicable).toBe(false);
      expect(proposal.decision).toBe('NONE');
    }
  });

  it('tells the assistant that nothing was changed and it cannot apply', async () => {
    const result = await runConnectorResumeRewrite(USER_ID, { resumeId: RESUME_ID });
    expect(result.note).toContain('Nothing in the resume has changed');
    expect(result.note).toMatch(/not\s+available through this connection/);
  });
});

// ============================================================================
// CANCELLATION
// ============================================================================

/**
 * Same mechanism as `analyze_resume` (see the cancellation block in
 * `mcp-analyze-resume.test.ts`, which covers the dispatcher and the transport).
 * What is specific here is the price: a rewrite costs three of the five slots
 * in the window, so a request abandoned before the reservation is the one
 * worth not charging for.
 */
describe('cancelling a rewrite', () => {
  it('refuses a cancelled request without reserving or calling the agents', async () => {
    const controller = new AbortController();
    controller.abort();

    await expect(
      runConnectorResumeRewrite(USER_ID, { resumeId: RESUME_ID }, { signal: controller.signal })
    ).rejects.toThrow(/cancelled/i);

    expect(runResumeOrchestratorMock).not.toHaveBeenCalled();
    expect(persistProposalBatchMock).not.toHaveBeenCalled();
    // Three slots not spent.
    expect(reservationDb.rows()).toHaveLength(0);
  });

  it('hands the signal to the orchestrator so delegated agents stop too', async () => {
    const controller = new AbortController();

    await runConnectorResumeRewrite(
      USER_ID,
      { resumeId: RESUME_ID },
      { signal: controller.signal }
    );

    const agentCtx = runResumeOrchestratorMock.mock.calls[0]?.[2];
    expect(agentCtx?.signal).toBe(controller.signal);
  });

  it('releases the three-slot reservation when the run aborts', async () => {
    const controller = new AbortController();
    runResumeOrchestratorMock.mockImplementation(async () => {
      controller.abort();
      throw new DOMException('The operation was aborted.', 'AbortError');
    });

    await expect(
      runConnectorResumeRewrite(USER_ID, { resumeId: RESUME_ID }, { signal: controller.signal })
    ).rejects.toThrow();

    const rows = reservationDb.rows();
    expect(rows.map((row) => row.cost)).toEqual([RUN_COST.rewrite]);
    expect(rows[0]?.releasedAt).not.toBeNull();
    // Nothing half-written: an aborted run stores no proposals.
    expect(persistProposalBatchMock).not.toHaveBeenCalled();
  });
});
