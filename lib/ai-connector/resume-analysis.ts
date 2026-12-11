/**
 * The `analyze_resume` MCP tool: its input schema, and the shape its result
 * takes on the wire.
 *
 * Sits beside the other connector schemas (`resume-target.ts`,
 * `resume-edits.ts`, `operations.ts`) because `lib/mcp/tools.ts` reads them all
 * from here.
 *
 * The formatter exists for one reason: the two analysis engines return
 * structurally different payloads (`ResumeAgentOutput` vs `OrchestratorOutput`,
 * which nests the same findings under `matching` and `evaluation`), and an
 * assistant should not have to branch on which one happened to run. It flattens
 * both into one stable shape, and caps the long arrays — a raw orchestrator
 * report serialises to several thousand tokens, all of which land in the
 * caller's context window.
 *
 * Nothing here reads the database or calls a model. It is pure, so the caps and
 * the flattening are testable without either.
 */

import { z } from 'zod';

import {
  ANALYSIS_FOCUSES,
  type AnalysisFocus,
  type AnalysisMode,
} from '@/lib/resume-analysis/focus';

import { builderReviewPath } from '@/lib/resume-proposals/review-link';
import { absoluteUrl } from '@/lib/utils';

import { ResumeRefSchema } from './resume-target';

import { ORCHESTRATOR_MODES } from '@/services/agents/resume/orchestrator.agent';

import type { AnalysisEngine } from '@/services/agents/resume/engine';
import type { OrchestratorOutput } from '@/services/agents/resume/orchestrator.agent';
import type { ResumeAgentOutput } from '@/services/agents/resume/resume.agent';

/**
 * Deliberately no `instruction` field.
 *
 * The web dialog sends one, but there it is a fixed constant the app chose. On
 * MCP the caller is a language model, so an open instruction field would be a
 * direct write into our own agent's prompt from untrusted input. The keyword
 * focus gets its instruction from `KEYWORD_INSTRUCTION` on the server instead,
 * which is the only instruction the product actually ships.
 */
export const AnalyzeResumeSchema = ResumeRefSchema.extend({
  focus: z.enum(ANALYSIS_FOCUSES).optional(),
  jobDescription: z.string().optional(),
  targetRole: z.string().optional(),
});

export type AnalyzeResumeInput = z.infer<typeof AnalyzeResumeSchema>;

/**
 * `propose_resume_rewrite`.
 *
 * Takes `mode` rather than `focus`, matching ORCHESTRATOR_MODES and the web
 * endpoint it shares a service with: 'keywords' is a way of *presenting* an
 * analysis, not a context you can rewrite under, so offering it here would
 * invent a combination the product does not have.
 *
 * `idempotencyKey` is the same retry guard the web endpoint takes. It matters
 * more here than there: a rewrite is the most expensive thing Follio runs, and
 * an assistant that times out and retries must not pay twice.
 */
export const ProposeResumeRewriteSchema = ResumeRefSchema.extend({
  mode: z.enum(ORCHESTRATOR_MODES).optional(),
  jobDescription: z.string().optional(),
  targetRole: z.string().optional(),
  idempotencyKey: z.string().min(8).max(200).optional(),
});

export type ProposeResumeRewriteInput = z.infer<typeof ProposeResumeRewriteSchema>;

/**
 * Reading back what a rewrite already proposed. No model, no writes.
 *
 * `batchId` is optional and that optionality is the whole shape of the tool:
 * without it the caller gets batch summaries, with it the proposals of that one
 * batch. The same split the web API already makes between
 * `GET /rewrite-proposals` and `GET /rewrite-proposals/[batchId]`, for the same
 * reason — one resume can accumulate many batches and returning every proposal
 * of every batch would be unbounded.
 */
export const ListRewriteProposalsSchema = ResumeRefSchema.extend({
  batchId: z.string().min(1).max(100).optional(),
});

export type ListRewriteProposalsInput = z.infer<typeof ListRewriteProposalsSchema>;

// ============================================================================
// RESULT CAPS
// ============================================================================

/**
 * How much of each list survives into the tool result.
 *
 * Sized to stay useful while keeping a report to roughly a page of text: the
 * keyword lists are the ones that run long (a dense posting yields 60+ missing
 * terms), and the deterministic evaluators already order them by relevance, so
 * truncating takes the tail rather than a random sample.
 */
export const ANALYSIS_RESULT_CAPS = {
  recommendations: 8,
  keywords: 25,
  skills: 25,
  findings: 10,
  competencies: 12,
  limitations: 5,
} as const;

/** Take the first `max`, and say so when anything was dropped. */
function capped(values: string[] | undefined, max: number): string[] {
  if (!values || values.length === 0) return [];
  if (values.length <= max) return values;
  return [...values.slice(0, max), `… and ${values.length - max} more`];
}

// ============================================================================
// WIRE SHAPE
// ============================================================================

export interface ConnectorAnalysisResult {
  resumeId: string;
  resumeTitle: string;
  /** What the caller asked for. */
  focus: AnalysisFocus;
  /** The agent mode that focus actually ran as. */
  mode: AnalysisMode;
  /** Which implementation served it. Reported, never caller-selectable. */
  engine: AnalysisEngine;
  summary: string;
  recommendations: string[];
  missingSections: string[];
  counts?: Record<string, number>;
  jdMatch?: {
    score: number;
    band: string;
    label: string;
    summary: string;
    matchedSkills: string[];
    missingKeywords: string[];
    basis: string;
  };
  keywords?: {
    matchedInSkills: string[];
    presentButNotListedAsSkill: string[];
    absentFromResume: string[];
    interpretation: string;
  };
  roleCoverage?: {
    roleLabel: string;
    band: string;
    label: string;
    coveredCount: number;
    partialCount: number;
    absentCount: number;
    totalCompetencies: number;
    gaps: string[];
    basis: string;
  };
  /** Deterministic writing findings. Only the orchestrated engine produces these. */
  findings?: string[];
  limitations: string[];
  /** Which specialists produced findings. Orchestrated engine only. */
  agentsUsed?: string[];
  executionStatus?: string;
  tokensUsed: number;
  note: string;
}

/** The two engines publish the same computed sub-objects; this is their shape. */
type MatchFindings = {
  jdMatch?: NonNullable<ResumeAgentOutput['jdMatch']>;
  keywords?: NonNullable<ResumeAgentOutput['keywords']>;
  roleCoverage?: NonNullable<ResumeAgentOutput['roleCoverage']>;
};

const READ_ONLY_NOTE =
  'Read-only analysis. Nothing in the resume was changed, and this tool cannot change it. ' +
  'Report the figures as given — they are computed, not written by a model.';

/** Competencies worth mentioning: the ones that are not already covered. */
function gapsFrom(roleCoverage: NonNullable<ResumeAgentOutput['roleCoverage']>): string[] {
  const gaps = roleCoverage.competencies
    .filter((competency) => competency.coverage !== 'covered')
    .map((competency) => `${competency.label} (${competency.coverage})`);
  return capped(gaps, ANALYSIS_RESULT_CAPS.competencies);
}

function matchBlocks(
  findings: MatchFindings
): Pick<ConnectorAnalysisResult, 'jdMatch' | 'keywords' | 'roleCoverage'> {
  return {
    ...(findings.jdMatch
      ? {
          jdMatch: {
            score: findings.jdMatch.score,
            band: findings.jdMatch.band,
            label: findings.jdMatch.label,
            summary: findings.jdMatch.summary,
            matchedSkills: capped(findings.jdMatch.matchedSkills, ANALYSIS_RESULT_CAPS.skills),
            missingKeywords: capped(
              findings.jdMatch.missingKeywords,
              ANALYSIS_RESULT_CAPS.keywords
            ),
            basis: findings.jdMatch.basis,
          },
        }
      : {}),
    ...(findings.keywords
      ? {
          keywords: {
            matchedInSkills: capped(findings.keywords.matchedInSkills, ANALYSIS_RESULT_CAPS.skills),
            presentButNotListedAsSkill: capped(
              findings.keywords.presentButNotListedAsSkill,
              ANALYSIS_RESULT_CAPS.keywords
            ),
            absentFromResume: capped(
              findings.keywords.absentFromResume,
              ANALYSIS_RESULT_CAPS.keywords
            ),
            interpretation: findings.keywords.interpretation,
          },
        }
      : {}),
    ...(findings.roleCoverage
      ? {
          roleCoverage: {
            roleLabel: findings.roleCoverage.roleLabel,
            band: findings.roleCoverage.band,
            label: findings.roleCoverage.label,
            coveredCount: findings.roleCoverage.coveredCount,
            partialCount: findings.roleCoverage.partialCount,
            absentCount: findings.roleCoverage.absentCount,
            totalCompetencies: findings.roleCoverage.totalCompetencies,
            gaps: gapsFrom(findings.roleCoverage),
            basis: findings.roleCoverage.basis,
          },
        }
      : {}),
  };
}

export interface FormatAnalysisInput {
  focus: AnalysisFocus;
  mode: AnalysisMode;
  engine: AnalysisEngine;
  resumeId: string;
  resumeTitle: string;
  tokensUsed: number;
}

/** Flatten a single-agent run. */
export function formatSingleAgentAnalysis(
  output: ResumeAgentOutput,
  context: FormatAnalysisInput
): ConnectorAnalysisResult {
  return {
    resumeId: context.resumeId,
    resumeTitle: context.resumeTitle,
    focus: context.focus,
    mode: context.mode,
    engine: context.engine,
    summary: output.summary,
    recommendations: capped(output.recommendations, ANALYSIS_RESULT_CAPS.recommendations),
    missingSections: output.missingSections,
    counts: output.counts,
    ...matchBlocks(output),
    limitations: capped(output.limitations, ANALYSIS_RESULT_CAPS.limitations),
    tokensUsed: context.tokensUsed,
    note: READ_ONLY_NOTE,
  };
}

/** Flatten an orchestrated run: the specialists' findings are one level down. */
export function formatOrchestratedAnalysis(
  output: OrchestratorOutput,
  context: FormatAnalysisInput
): ConnectorAnalysisResult {
  const evaluation = output.evaluation;
  const findings = evaluation?.findings?.map(
    (finding) => `[${finding.severity}] ${finding.location}: ${finding.detail}`
  );

  return {
    resumeId: context.resumeId,
    resumeTitle: context.resumeTitle,
    focus: context.focus,
    mode: context.mode,
    engine: context.engine,
    summary: output.summary,
    recommendations: capped(output.recommendations, ANALYSIS_RESULT_CAPS.recommendations),
    missingSections: evaluation?.missingSections ?? [],
    ...(evaluation
      ? {
          counts: {
            ...evaluation.counts,
            metricCoveragePercent: evaluation.metricCoveragePercent,
          },
        }
      : {}),
    ...matchBlocks(output.matching ?? {}),
    ...(findings && findings.length > 0
      ? { findings: capped(findings, ANALYSIS_RESULT_CAPS.findings) }
      : {}),
    limitations: capped(output.limitations, ANALYSIS_RESULT_CAPS.limitations),
    agentsUsed: output.agentsUsed,
    executionStatus: output.executionStatus,
    tokensUsed: context.tokensUsed,
    note: READ_ONLY_NOTE,
  };
}

// ============================================================================
// REWRITE WIRE SHAPE
// ============================================================================

/** One proposal as an assistant sees it. A projection of `SerializedProposal`. */
export interface ConnectorProposalView {
  proposalId: string;
  targetRef: string;
  /** Human-readable location, e.g. "experience · bullets #2". */
  label: string;
  originalText: string;
  proposedText: string;
  explanation: string;
  /** The Verification Agent's verdict. Never settable by a caller. */
  verificationStatus: string;
  verificationReason: string;
  keywordsAddressed: string[];
  uncertainties: string[];
  revisionRound: number;
  /** Where this sits in the proposal state machine. */
  state: string;
  decision: string;
  /** True only when the verdict, the decision and the live text all still agree. */
  applicable: boolean;
  stale: boolean;
  /** Why the resume no longer matches, when it does not. Null when fresh. */
  staleDetail: string | null;
  /** Why the proposal is in its current state, when the state records one. */
  stateReason: string | null;
}

export interface ConnectorRewriteResult {
  batchId: string;
  resumeId: string;
  resumeTitle: string;
  mode: AnalysisMode;
  engine: AnalysisEngine;
  /** Batch status as the orchestrator's rewrite block reported it. */
  status: string;
  /** True when an idempotency key returned an earlier batch instead of running. */
  reused: boolean;
  counts: Record<string, number>;
  summary: string;
  revisionAttempts: number;
  /** Questions only the user can answer, from the Rewrite Agent. */
  openQuestions: string[];
  limitations: string[];
  proposals: ConnectorProposalView[];
  tokensUsed: number;
  /**
   * Where the user goes to review these. Opens the Builder on this batch.
   * Carries no authority of its own — see `lib/resume-proposals/review-link`.
   */
  reviewUrl: string;
  note: string;
}

const REWRITE_NOTE =
  'Nothing in the resume has changed. These are stored suggestions awaiting review: each one ' +
  'carries the Verification Agent\u2019s verdict, and only a proposal it approved can ever be ' +
  'applied. Show the user each before/after and let them decide. Approving and applying are not ' +
  'available through this connection \u2014 they are done by the user in Follio: call ' +
  'open_in_builder for this resumeId so the Builder opens on it, then give them reviewUrl, ' +
  'which opens these suggestions ready to approve or reject. Reading them again later costs ' +
  'nothing: call list_rewrite_proposals with this batchId.';

/** Project the service's serialized proposals into the connector's view. */
export function formatConnectorRewrite(input: {
  batch: {
    id: string;
    mode: string;
    status: string;
    summary: string;
    openQuestions: string[];
    limitations: string[];
    revisionAttempts: number;
    counts: Record<string, number>;
  };
  proposals: Array<{
    id: string;
    targetRef: string;
    label: string;
    originalText: string;
    proposedText: string;
    explanation: string;
    verificationStatus: string;
    verificationReason: string;
    keywordsAddressed: string[];
    uncertainties: string[];
    revisionRound: number;
    state: string;
    decision: string;
    applicable: boolean;
    stale: boolean;
    staleDetail: string | null;
    stateReason: string | null;
  }>;
  resumeId: string;
  resumeTitle: string;
  mode: AnalysisMode;
  engine: AnalysisEngine;
  tokensUsed: number;
  reused: boolean;
}): ConnectorRewriteResult {
  return {
    batchId: input.batch.id,
    resumeId: input.resumeId,
    resumeTitle: input.resumeTitle,
    mode: input.mode,
    engine: input.engine,
    status: input.batch.status,
    reused: input.reused,
    counts: input.batch.counts,
    summary: input.batch.summary,
    revisionAttempts: input.batch.revisionAttempts,
    openQuestions: capped(input.batch.openQuestions, ANALYSIS_RESULT_CAPS.recommendations),
    limitations: capped(input.batch.limitations, ANALYSIS_RESULT_CAPS.limitations),
    // The same projection the retrieval tool uses, so a rewrite and a later
    // read of that rewrite can never describe the same proposal differently.
    proposals: input.proposals.map(proposalView),
    tokensUsed: input.tokensUsed,
    reviewUrl: absoluteUrl(builderReviewPath(input.batch.id)),
    note: REWRITE_NOTE,
  };
}

// ============================================================================
// PROPOSAL RETRIEVAL WIRE SHAPE
// ============================================================================

/** One batch as an assistant sees it in a list. A projection of `SerializedBatch`. */
export interface ConnectorBatchSummary {
  batchId: string;
  mode: string;
  /** Batch status: how the rewrite run itself ended. Not a review decision. */
  status: string;
  summary: string;
  counts: Record<string, number>;
  revisionAttempts: number;
  createdAt: string;
  updatedAt: string;
}

export interface ConnectorProposalListResult {
  resumeId: string;
  resumeTitle: string;
  /** Every batch on this resume, newest first, as the service capped them. */
  batches: ConnectorBatchSummary[];
  /**
   * The proposals of the requested batch. Absent when no `batchId` was given —
   * the caller is expected to pick one from `batches` and ask again.
   */
  batchId?: string;
  proposals?: ConnectorProposalView[];
  openQuestions?: string[];
  limitations?: string[];
  /** Present only alongside `batchId`: where the user reviews that batch. */
  reviewUrl?: string;
  note: string;
}

const LIST_NOTE =
  'Read-only. Nothing in the resume has changed and nothing here changes it. `state` is where a ' +
  'proposal sits in review, `verificationStatus` is the Verification Agent\u2019s verdict, and ' +
  '`decision` is what the user said \u2014 they are three different things and a proposal is ' +
  'applicable only when all three still agree and the resume text still matches. Approving and ' +
  'applying are done in Follio, not through this connection: call open_in_builder for this ' +
  'resumeId, then give the user reviewUrl to decide on these.';

const LIST_WITHOUT_BATCH_NOTE =
  ' No batchId was given, so only batch summaries are listed. Call this tool again with one of ' +
  'the batchId values above to read that batch\u2019s proposals.';

/** Project a serialized proposal into the connector's view. Shared with the rewrite tool. */
function proposalView(proposal: {
  id: string;
  targetRef: string;
  label: string;
  originalText: string;
  proposedText: string;
  explanation: string;
  verificationStatus: string;
  verificationReason: string;
  keywordsAddressed: string[];
  uncertainties: string[];
  revisionRound: number;
  state: string;
  decision: string;
  applicable: boolean;
  stale: boolean;
  staleDetail: string | null;
  stateReason: string | null;
}): ConnectorProposalView {
  return {
    proposalId: proposal.id,
    targetRef: proposal.targetRef,
    label: proposal.label,
    originalText: proposal.originalText,
    proposedText: proposal.proposedText,
    explanation: proposal.explanation,
    verificationStatus: proposal.verificationStatus,
    verificationReason: proposal.verificationReason,
    keywordsAddressed: capped(proposal.keywordsAddressed, ANALYSIS_RESULT_CAPS.keywords),
    uncertainties: capped(proposal.uncertainties, ANALYSIS_RESULT_CAPS.limitations),
    revisionRound: proposal.revisionRound,
    state: proposal.state,
    decision: proposal.decision,
    applicable: proposal.applicable,
    stale: proposal.stale,
    staleDetail: proposal.staleDetail,
    stateReason: proposal.stateReason,
  };
}

/** Project what the proposal service returned into the connector's list shape. */
export function formatConnectorProposalList(input: {
  resumeId: string;
  resumeTitle: string;
  batches: Array<{
    id: string;
    mode: string;
    status: string;
    summary: string;
    counts: Record<string, number>;
    revisionAttempts: number;
    createdAt: string;
    updatedAt: string;
  }>;
  batch?: {
    id: string;
    openQuestions: string[];
    limitations: string[];
  };
  proposals?: Parameters<typeof proposalView>[0][];
}): ConnectorProposalListResult {
  const batches = input.batches.map((batch) => ({
    batchId: batch.id,
    mode: batch.mode,
    status: batch.status,
    summary: batch.summary,
    counts: batch.counts,
    revisionAttempts: batch.revisionAttempts,
    createdAt: batch.createdAt,
    updatedAt: batch.updatedAt,
  }));

  if (!input.batch) {
    return {
      resumeId: input.resumeId,
      resumeTitle: input.resumeTitle,
      batches,
      note: LIST_NOTE + (batches.length > 0 ? LIST_WITHOUT_BATCH_NOTE : ''),
    };
  }

  return {
    resumeId: input.resumeId,
    resumeTitle: input.resumeTitle,
    batches,
    batchId: input.batch.id,
    proposals: (input.proposals ?? []).map(proposalView),
    openQuestions: capped(input.batch.openQuestions, ANALYSIS_RESULT_CAPS.recommendations),
    limitations: capped(input.batch.limitations, ANALYSIS_RESULT_CAPS.limitations),
    reviewUrl: absoluteUrl(builderReviewPath(input.batch.id)),
    note: LIST_NOTE,
  };
}
