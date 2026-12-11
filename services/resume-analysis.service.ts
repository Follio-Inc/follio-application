/**
 * Running the Resume Agents for a connected AI assistant (MCP).
 *
 * This is the integration seam between the MCP server and the agent system,
 * and it is deliberately thin: it owns no analysis, no prompts and no agent
 * logic. Every step below is an existing Follio function, called in the same
 * order `POST /api/resumes/[resumeId]/agent` calls it. What this module adds is
 * the translation from "a connector token and a resume reference" to "an
 * authenticated Follio user id and a pinned resume id", which is the only thing
 * the two entry points genuinely do differently.
 *
 * The web route is untouched. It keeps its own copy of this sequence for now;
 * unifying them is a refactor, and this is an integration.
 *
 * Why the order of checks is what it is — the same reasoning as the web route:
 * ownership first so a caller who does not own a resume cannot probe it through
 * validation messages, and the rate-limit slot last so a request that was going
 * to fail never spends a token or consumes quota. The call to the model is the
 * final thing that happens.
 */

import { isAIAvailable } from '@/lib/ai-client';
import { requireOwnedResume } from '@/lib/ai-connector/resume-target';
import {
  formatConnectorProposalList,
  formatConnectorRewrite,
  formatOrchestratedAnalysis,
  formatSingleAgentAnalysis,
  type AnalyzeResumeInput,
  type ConnectorAnalysisResult,
  type ConnectorProposalListResult,
  type ConnectorRewriteResult,
  type FormatAnalysisInput,
  type ListRewriteProposalsInput,
  type ProposeResumeRewriteInput,
} from '@/lib/ai-connector/resume-analysis';
import { Errors } from '@/lib/errors';
import { logger } from '@/lib/logger';
import { apiModeFor, KEYWORD_INSTRUCTION, type AnalysisFocus } from '@/lib/resume-analysis/focus';
import { validateJobDescription } from '@/lib/resume-lens/validate-jd';
import { ROLE_PROFILE_OPTIONS, resolveRoleProfile } from '@/lib/role-profiles/profiles';
import { selectAnalysisEngine } from '@/services/agents/resume/engine';
import { runResumeOrchestrator } from '@/services/agents/resume/orchestrator.agent';
import { runResumeAgent } from '@/services/agents/resume/resume.agent';
import {
  findBatchByIdempotencyKey,
  listProposalBatches,
  loadBatch,
  persistProposalBatch,
} from '@/services/resume-proposals.service';

/**
 * The shared limiter the web route already uses.
 *
 * Imported by the path the routes import, so a connector run and a dashboard
 * run draw on the SAME per-user window instead of each getting its own quota.
 * The quota lives in Postgres behind a per-user advisory lock, so that sharing
 * now holds across processes and instances too, not just within one — see
 * `lib/agent-rate-limit/reservation.ts`.
 */
import {
  releaseAgentRunReservation,
  reserveAgentRun,
  RUN_COST,
} from '@/app/api/resumes/[resumeId]/agent/rate-limit';

const analysisLogger = logger.child({ source: 'connector-resume-analysis' });

/** Validated, server-decided inputs for one run. Nothing here came from a model. */
interface ResolvedRequest {
  focus: AnalysisFocus;
  mode: 'general' | 'jd' | 'role';
  jobDescription?: string;
  targetRole?: string;
  instruction?: string;
}

/**
 * Turn the tool arguments into agent input, or refuse.
 *
 * Mirrors `readBody` in the web route, including refusing a job description or
 * target role sent without selecting that focus: a model that supplies one
 * without the other has misunderstood the request, and silently dropping it
 * would run the wrong analysis and bill for it.
 */
function resolveRequest(input: AnalyzeResumeInput): ResolvedRequest {
  const focus: AnalysisFocus = input.focus ?? 'general';
  const mode = apiModeFor(focus);

  if (
    mode === 'general' &&
    (input.jobDescription !== undefined || input.targetRole !== undefined)
  ) {
    throw Errors.badRequest(
      'A job description or target role was sent without selecting that focus. ' +
        'Set focus to "jd", "keywords", or "role".'
    );
  }

  if (mode === 'jd') {
    // The same validator the dashboard and the extension use, so all three
    // refuse the same pastes for the same reasons.
    const validated = validateJobDescription(input.jobDescription ?? '');
    if (!validated.ok) throw Errors.badRequest(validated.message);
    return {
      focus,
      mode,
      jobDescription: validated.jd,
      // Server-chosen, never caller-supplied: this is the one instruction the
      // product ships, and it is what makes 'keywords' keyword-first.
      ...(focus === 'keywords' ? { instruction: KEYWORD_INSTRUCTION } : {}),
    };
  }

  if (mode === 'role') {
    const role = resolveRoleProfile(input.targetRole);
    if (!role) {
      const supported = ROLE_PROFILE_OPTIONS.map((option) => option.label).join(', ');
      throw Errors.badRequest(
        input.targetRole?.trim()
          ? `"${input.targetRole}" is not a supported target role. Supported roles: ${supported}.`
          : `Choose a target role. Supported roles: ${supported}.`
      );
    }
    // The canonical id, so the agent and its tools cannot disagree about the role.
    return { focus, mode, targetRole: role.id };
  }

  return { focus, mode };
}

/**
 * Run a read-only resume analysis for a connected assistant.
 *
 * `userId` is the Follio user id the MCP route resolved from the connector
 * token. It is never read from the tool arguments: the schema has no field for
 * it, and this function takes it as its own parameter.
 *
 * Read-only end to end. The orchestrator is called without `rewrite`, so
 * `REWRITE_REQUESTED_META_KEY` is never set and `requiresRewriteAuthorization`
 * refuses any rewrite delegation in code — a prompt cannot talk its way into
 * one. Neither engine registers a tool that writes.
 */
/**
 * Refuse to spend a rate-limit slot on work the caller has already abandoned.
 *
 * Called immediately before the reservation, so a request cancelled while it
 * waited in the client's queue costs the user nothing. Once the run is under
 * way the same signal is what stops it: it is handed to the agent runtime,
 * which propagates it to delegated children.
 */
function assertNotCancelled(signal: AbortSignal | undefined): void {
  if (signal?.aborted) {
    throw Errors.badRequest('The request was cancelled before the agents started.');
  }
}

export async function runConnectorResumeAnalysis(
  userId: string,
  input: AnalyzeResumeInput,
  ctx: { signal?: AbortSignal } = {}
): Promise<ConnectorAnalysisResult> {
  // 1. Ownership. Resolves an id, handle, or unique title to a resume this user
  //    owns, excluding archived ones, and never falls back to the active
  //    resume. Not-yours and does-not-exist give the same answer.
  const resume = await requireOwnedResume(userId, input.resumeId);

  // 2. Focus and its required inputs. After ownership, on purpose.
  const request = resolveRequest(input);

  if (!isAIAvailable()) {
    throw Errors.internal('AI is not configured on this Follio server.');
  }

  // 3. Decided server-side from the feature flag. Nothing in the tool call can
  //    influence it. When the multi-agent flag is off this is 'single-agent',
  //    which still serves all four focuses — the single Resume Agent registers
  //    the same three deterministic evaluators — so the tool degrades to the
  //    cheaper engine rather than failing.
  const engine = selectAnalysisEngine();

  // 4. The billable call is the last thing to happen.
  assertNotCancelled(ctx.signal);
  const slot = await reserveAgentRun(
    userId,
    Date.now(),
    engine === 'multi-agent' ? RUN_COST.multiAgent : RUN_COST.singleAgent
  );
  if (!slot.allowed) {
    throw Errors.rateLimited(
      slot.reason === 'concurrent'
        ? 'An analysis is already running for this account. Wait for it to finish, then retry.'
        : `Too many analyses recently. Try again in about ${slot.retryAfterSeconds} seconds.`
    );
  }

  try {
    const agentInput = {
      resumeId: resume.resumeId,
      mode: request.mode,
      jobDescription: request.jobDescription,
      targetRole: request.targetRole,
      instruction: request.instruction,
    };
    const auth = { userId };
    const agentCtx = { signal: ctx.signal };

    const context: FormatAnalysisInput = {
      focus: request.focus,
      mode: request.mode,
      engine,
      resumeId: resume.resumeId,
      resumeTitle: resume.title,
      tokensUsed: 0,
    };

    if (engine === 'multi-agent') {
      const { output, run } = await runResumeOrchestrator(agentInput, auth, agentCtx);
      analysisLogger.info('Connector resume analysis finished', {
        userId,
        resumeId: resume.resumeId,
        engine,
        focus: request.focus,
        status: run.status,
        tokens: run.totalTokensUsed.input + run.totalTokensUsed.output,
      });
      return formatOrchestratedAnalysis(output, {
        ...context,
        tokensUsed: run.totalTokensUsed.input + run.totalTokensUsed.output,
      });
    }

    const { output, run } = await runResumeAgent(agentInput, auth, agentCtx);
    analysisLogger.info('Connector resume analysis finished', {
      userId,
      resumeId: resume.resumeId,
      engine,
      focus: request.focus,
      status: run.status,
      tokens: run.totalTokensUsed.input + run.totalTokensUsed.output,
    });
    return formatSingleAgentAnalysis(output, {
      ...context,
      tokensUsed: run.totalTokensUsed.input + run.totalTokensUsed.output,
    });
  } finally {
    // Always release, including when the agent throws, or the user stays
    // blocked behind their own in-flight reservation until its lease runs out.
    await releaseAgentRunReservation(slot.reservationId);
  }
}

/**
 * Generate verified rewrite proposals for a connected assistant.
 *
 * The same sequence `POST /api/resumes/[resumeId]/rewrite-proposals` runs, with
 * the same functions: this adds no rewrite implementation of its own, registers
 * no agent, and writes nothing that `persistProposalBatch` does not write for
 * the web route.
 *
 * Generation never touches resume content. The agents have no database write
 * tool, and the only thing stored is a `ResumeProposalBatch` with its
 * `ResumeEditProposal` rows. Applying one is a separate operation behind the
 * proposal state machine, and is deliberately not reachable from MCP yet.
 */
export async function runConnectorResumeRewrite(
  userId: string,
  input: ProposeResumeRewriteInput,
  ctx: { signal?: AbortSignal } = {}
): Promise<ConnectorRewriteResult> {
  // 1. Ownership, exactly as the analysis tool does it.
  const resume = await requireOwnedResume(userId, input.resumeId);

  // 2. Mode and its required inputs. `apiModeFor` is not needed here: the
  //    rewrite contexts and the orchestrator modes are the same three.
  const request = resolveRequest({
    resumeId: input.resumeId,
    focus: input.mode ?? 'general',
    jobDescription: input.jobDescription,
    targetRole: input.targetRole,
  });

  if (!isAIAvailable()) {
    throw Errors.internal('AI is not configured on this Follio server.');
  }

  // 3. Rewriting needs the orchestrated engine: the single-agent Resume Agent
  //    has no rewrite or verification specialist, so it cannot produce a
  //    verified proposal at all. Refusing is the only honest answer — the web
  //    endpoint returns 503 here for the same reason.
  const engine = selectAnalysisEngine();
  if (engine !== 'multi-agent') {
    throw Errors.internal(
      'Verified rewriting needs the multi-agent engine, which is not enabled on this Follio ' +
        'server. Analysis is unaffected.'
    );
  }

  // 4. Before the rate-limit slot, so a retry neither pays again nor burns
  //    quota it does not need.
  if (input.idempotencyKey) {
    const existing = await findBatchByIdempotencyKey(userId, resume.resumeId, input.idempotencyKey);
    if (existing) {
      return formatConnectorRewrite({
        ...existing,
        resumeId: resume.resumeId,
        resumeTitle: resume.title,
        mode: request.mode,
        engine,
        tokensUsed: 0,
        reused: true,
      });
    }
  }

  // 5. A rewrite is the most expensive run Follio performs, so it is charged
  //    the rewrite price out of the same window the web route and the analysis
  //    tool draw on.
  assertNotCancelled(ctx.signal);
  const slot = await reserveAgentRun(userId, Date.now(), RUN_COST.rewrite);
  if (!slot.allowed) {
    throw Errors.rateLimited(
      slot.reason === 'concurrent'
        ? 'An analysis is already running for this account. Wait for it to finish, then retry.'
        : `Too many analyses recently. Try again in about ${slot.retryAfterSeconds} seconds.`
    );
  }

  try {
    const { output, run } = await runResumeOrchestrator(
      {
        resumeId: resume.resumeId,
        mode: request.mode,
        jobDescription: request.jobDescription,
        targetRole: request.targetRole,
        // The one place rewriting is turned on from this entry point, on a
        // tool that exists only for it.
        rewrite: true,
      },
      { userId },
      { signal: ctx.signal }
    );

    const stored = await persistProposalBatch({
      userId,
      resumeId: resume.resumeId,
      // Validated by the orchestrator's own output schema before it got here.
      // Nothing from the tool call reaches persistence except the key.
      output,
      rootRunId: run.rootRunId ?? run.id,
      idempotencyKey: input.idempotencyKey,
    });

    analysisLogger.info('Connector rewrite batch stored', {
      userId,
      resumeId: resume.resumeId,
      batchId: stored.batch.id,
      status: stored.batch.status,
      proposals: stored.proposals.length,
      tokens: run.totalTokensUsed.input + run.totalTokensUsed.output,
    });

    return formatConnectorRewrite({
      ...stored,
      resumeId: resume.resumeId,
      resumeTitle: resume.title,
      mode: request.mode,
      engine,
      tokensUsed: run.totalTokensUsed.input + run.totalTokensUsed.output,
      reused: false,
    });
  } finally {
    await releaseAgentRunReservation(slot.reservationId);
  }
}

/**
 * Read back the rewrite proposals already stored for a resume.
 *
 * Deliberately unlike the two tools above: no model runs, nothing is written,
 * and so nothing is metered. The rate limiter guards billable execution, and
 * charging a slot for a read would mean a user who asked for one rewrite could
 * not then look at what it produced.
 *
 * Ownership is enforced twice over, and neither check is this module's own
 * invention: `requireOwnedResume` pins the resume to the authenticated user,
 * and `listProposalBatches` / `loadBatch` put `userId` in the `where` clause of
 * every read rather than checking after the fact — so a batch id belonging to
 * another user returns the same "not found" as one that never existed, and
 * cannot be used to discover that it exists.
 */
export async function listConnectorRewriteProposals(
  userId: string,
  input: ListRewriteProposalsInput,
  ctx?: { signal?: AbortSignal }
): Promise<ConnectorProposalListResult> {
  void ctx;

  const resume = await requireOwnedResume(userId, input.resumeId);

  const batches = await listProposalBatches(userId, resume.resumeId);

  if (!input.batchId) {
    analysisLogger.info('Listed rewrite proposal batches for a connector', {
      userId,
      resumeId: resume.resumeId,
      batchCount: batches.length,
    });
    return formatConnectorProposalList({
      resumeId: resume.resumeId,
      resumeTitle: resume.title,
      batches,
    });
  }

  // Throws a 404 for a batch that is missing *or* not this user's.
  const { batch, proposals } = await loadBatch(userId, resume.resumeId, input.batchId);

  analysisLogger.info('Read a rewrite proposal batch for a connector', {
    userId,
    resumeId: resume.resumeId,
    batchId: batch.id,
    proposalCount: proposals.length,
  });

  return formatConnectorProposalList({
    resumeId: resume.resumeId,
    resumeTitle: resume.title,
    batches,
    batch: {
      id: batch.id,
      openQuestions: batch.openQuestions,
      limitations: batch.limitations,
    },
    proposals,
  });
}
