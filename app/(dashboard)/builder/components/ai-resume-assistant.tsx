'use client';

/**
 * AI Resume Assistant — the agent checks inside the Builder's AI Assistant
 * panel, and Verified rewrites as the way to act on one.
 *
 * The panel is the single AI entry point in the Builder, and the checks come
 * first: diagnosis, job postings and roles live only here. Each check opens in
 * place through `ResumeAnalysisView`, which shares its request path with the
 * Resumes page dialog — the only callers of
 * `POST /api/resumes/[resumeId]/agent`. A finished check never changes the
 * resume itself. It ends with two ways to act, both started by an explicit
 * press: quick suggestions through the panel's composer, or Verified rewrites
 * aimed at the same posting or role.
 *
 * Verified rewrites is a separate dialog with its own approve-then-apply
 * flow. Running an evaluation never produces rewrites, so the two paths do
 * not share a code path at all.
 *
 * Billing: nothing runs on mount. A check is mounted only after the user
 * picks it, so opening the panel costs nothing. Only the overall review runs
 * immediately; the others need a job description or a role first. The
 * rewrite dialog runs nothing on open — generating is a separate, explicit
 * press inside it.
 *
 * This component is also where the Builder's draft and an applied suggestion
 * are kept from overwriting each other. It owns that coordination because it
 * is the one place that sits inside the Builder store *and* holds the review
 * dialog; the rules themselves are pure functions in
 * `../lib/apply-proposal-sync`.
 *
 * Resume identity: the Builder's `draftProfile.id` is the Prisma `Profile.id`
 * (`FullProfile extends Omit<Profile, 'resumeDesign'>`), which is exactly the
 * id the agent route looks up with `db.profile.findFirst({ id, userId })`.
 * They are the same identifier, so it is passed straight through — no mapping,
 * nothing hardcoded, and the route still re-checks ownership against the
 * session.
 */

import { ChevronRight, ShieldCheck, Sparkles } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { createContext, useCallback, useContext, useMemo, useState, type ReactNode } from 'react';

import {
  ANALYSIS_FOCUS_COPY,
  ResumeAnalysisView,
} from '@/app/(dashboard)/resumes/analyze-resume-dialog';
import { Button } from '@/components/ui/button';
import { notifyProfileUpdated } from '@/lib/events';
import { RESUME_EDIT_LIMITS, type ResumeEditBrief } from '@/lib/resume-edit/types';
import { cn } from '@/lib/utils';

import {
  describeProposalLocation,
  evaluateApplyGate,
  patchForAppliedProposal,
} from '../lib/apply-proposal-sync';
import { useAiEditReview } from './ai-edit/ai-edit-review';
import { useBuilderStore } from './builder-store-provider';
import { RewriteProposalsDialog } from './rewrite-proposals-dialog';

import type {
  AnalysisFocus,
  AnalysisRequest,
  AnalysisView,
} from '@/app/(dashboard)/resumes/analyze-resume-dialog';
import type { ProposalView } from '@/lib/resume-proposals/client';

import type { RewriteRequest } from './rewrite-proposals-dialog';

interface AssistantActions {
  ready: boolean;
  /** The check shown in place of the panel's home, or null. */
  activeCheck: { focus: AnalysisFocus; run: number } | null;
  startAnalysis: (focus: AnalysisFocus) => void;
  closeCheck: () => void;
  /** Opens Verified rewrites already aimed at what a check was given. */
  startRewriteFor: (request: RewriteRequest) => void;
}

const AssistantContext = createContext<AssistantActions | null>(null);

function useAssistant(): AssistantActions {
  const actions = useContext(AssistantContext);
  if (!actions) throw new Error('Assistant parts must be used inside AiResumeAssistant');
  return actions;
}

interface AssistantAction {
  focus: AnalysisFocus;
  description: string;
}

/**
 * Find missing keywords is left out on purpose: the job check already lists
 * the posting's missing keywords, so it would ask for the same posting twice.
 */
const ACTIONS: AssistantAction[] = [
  {
    focus: 'general',
    description: 'What works, what does not, and what to fix first.',
  },
  {
    focus: 'jd',
    description: 'Match score and missing keywords, then tailor to it.',
  },
  {
    focus: 'role',
    description: 'Which parts of a role you show, then bring them out.',
  },
];

/** Holds the checks, Verified rewrites and the apply coordination; its parts can sit anywhere inside. */
export function AiResumeAssistant({ children }: { children: ReactNode }) {
  const router = useRouter();
  const [activeCheck, setActiveCheck] = useState<AssistantActions['activeCheck']>(null);
  /** Non-null only while the rewrite dialog is open. Nothing runs on open. */
  const [rewritingResume, setRewritingResume] = useState<{ id: string; title: string } | null>(
    null
  );
  const [rewriteRequest, setRewriteRequest] = useState<RewriteRequest | null>(null);

  // The resume currently loaded in the Builder. Read from the store rather
  // than passed in, so switching resumes targets the new one automatically.
  const resumeId = useBuilderStore((state) => state.draftProfile.id);
  const resumeTitle = useBuilderStore((state) => state.draftProfile.resumeTitle);
  const commitInlineChange = useBuilderStore((state) => state.commitInlineChange);
  const setApplyingProposal = useBuilderStore((state) => state.setApplyingProposal);
  const storeApi = useBuilderStore((state) => state);
  const { resumeChanged } = useAiEditReview();

  const startAnalysis = useCallback(
    (focus: AnalysisFocus) => {
      if (!resumeId) return;
      setActiveCheck((current) => ({ focus, run: (current?.run ?? 0) + 1 }));
    },
    [resumeId]
  );

  const closeCheck = useCallback(() => setActiveCheck(null), []);

  const startRewriteFor = useCallback(
    (request: RewriteRequest) => {
      if (!resumeId) return;
      setRewriteRequest(request);
      setRewritingResume({ id: resumeId, title: resumeTitle || 'Untitled resume' });
    },
    [resumeId, resumeTitle]
  );

  /**
   * Asked before every apply.
   *
   * Reads the store at the moment of the press rather than from a captured
   * render, because the thing being guarded against is a save that started
   * since this component last rendered.
   */
  const guardApply = useCallback(
    (proposal: ProposalView) =>
      evaluateApplyGate(
        {
          isSaving: storeApi.isSaving,
          isInlineEditing: storeApi.isInlineEditing,
          draftProfile: storeApi.draftProfile,
          savedProfile: storeApi.savedProfile,
        },
        proposal
      ),
    [storeApi]
  );

  /**
   * Fold a confirmed write back into the Builder.
   *
   * `commitInlineChange` writes the draft *and* the saved baseline, which is
   * what makes the new text survive the next Save: a draft-only update would
   * look like an unsaved edit, and a baseline-only update would be overwritten
   * by the draft. Only the one field the proposal addressed is touched, so
   * unrelated unsaved edits elsewhere are left alone.
   *
   * `router.refresh()` afterwards re-reads the server profile. It is the
   * follow-up, not the mechanism — the provider only adopts a refreshed
   * profile when the draft is clean, so on its own it would do nothing in
   * exactly the case that matters.
   */
  const handleApplied = useCallback(
    (proposal: ProposalView) => {
      const patch = patchForAppliedProposal(storeApi.draftProfile, proposal);
      if (patch) {
        commitInlineChange(patch);
        // The section editors are hidden while the panel is open and keep
        // their own copies of field values.
        resumeChanged();
      }

      notifyProfileUpdated();
      router.refresh();
    },
    [storeApi, commitInlineChange, resumeChanged, router]
  );

  const locateProposal = useCallback(
    (proposal: ProposalView) => describeProposalLocation(storeApi.draftProfile, proposal),
    [storeApi]
  );

  const actions = useMemo(
    () => ({
      ready: Boolean(resumeId),
      activeCheck,
      startAnalysis,
      closeCheck,
      startRewriteFor,
    }),
    [resumeId, activeCheck, startAnalysis, closeCheck, startRewriteFor]
  );

  return (
    <AssistantContext.Provider value={actions}>
      {children}

      <RewriteProposalsDialog
        resume={rewritingResume}
        initialRequest={rewriteRequest}
        onOpenChange={(open) => {
          if (!open) setRewritingResume(null);
        }}
        onBeforeApply={guardApply}
        // Held across the request so the Save button cannot start a write of
        // the older draft while the server is mid-apply, and released however
        // the request ends.
        onApplyingChange={setApplyingProposal}
        onApplied={handleApplied}
        describeLocation={locateProposal}
      />
    </AssistantContext.Provider>
  );
}

/** What the panel needs from the checks: whether one is open, and a way to open one. */
export function useAssistantChecks(): {
  checkOpen: boolean;
  openCheck: (focus: AnalysisFocus) => void;
} {
  const { activeCheck, startAnalysis } = useAssistant();
  return { checkOpen: activeCheck !== null, openCheck: startAnalysis };
}

/**
 * The open check, in place. Ends with a way to act on the result: quick
 * suggestions through the panel's Improve flow, or Verified rewrites aimed at
 * the same posting or role.
 */
export function AssistantCheckView({ onImprove }: { onImprove: (brief: ResumeEditBrief) => void }) {
  const { activeCheck, closeCheck, startRewriteFor } = useAssistant();
  const resumeId = useBuilderStore((state) => state.draftProfile.id);
  const resumeTitle = useBuilderStore((state) => state.draftProfile.resumeTitle);
  const resume = useMemo(
    () => (resumeId ? { id: resumeId, title: resumeTitle || 'Untitled resume' } : null),
    [resumeId, resumeTitle]
  );

  if (!activeCheck || !resume) return null;
  return (
    <ResumeAnalysisView
      key={activeCheck.run}
      resume={resume}
      focus={activeCheck.focus}
      onBack={closeCheck}
      renderNext={(result, request) => {
        const followUp = followUpForCheck(request, result);
        if (!followUp) return null;
        return (
          <FollowUpCard
            followUp={followUp}
            onStart={() => {
              closeCheck();
              onImprove(followUp.brief);
            }}
            onVerify={() => startRewriteFor(followUp.rewrite)}
          />
        );
      }}
    />
  );
}

function FollowUpCard({
  followUp,
  onStart,
  onVerify,
}: {
  followUp: CheckFollowUp;
  onStart: () => void;
  onVerify: () => void;
}) {
  return (
    <div className="space-y-3 rounded-xl border border-primary/25 bg-primary/[0.04] p-4">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-3">
        <span
          className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-primary/10 text-primary"
          aria-hidden
        >
          <Sparkles className="h-4 w-4" />
        </span>
        <div className="min-w-0 flex-1">
          <p className="text-sm font-medium text-foreground">{followUp.title}</p>
          <p className="text-xs text-muted-foreground">{followUp.description}</p>
        </div>
        <Button type="button" size="sm" onClick={onStart}>
          {followUp.action}
        </Button>
      </div>
      <button
        type="button"
        onClick={onVerify}
        className="flex w-full items-center gap-2 border-t border-primary/15 pt-3 text-left text-xs text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
      >
        <ShieldCheck className="h-3.5 w-3.5 shrink-0 text-primary" aria-hidden />
        <span className="flex-1">
          Want every claim double-checked?{' '}
          <span className="font-medium text-foreground">Draft verified rewrites instead</span> · a
          few minutes
        </span>
        <ChevronRight className="h-3.5 w-3.5 shrink-0" aria-hidden />
      </button>
    </div>
  );
}

/** The checks, as one list. Each opens in place and ends with a way to fix what it found. */
export function AssistantChecks() {
  const { ready, startAnalysis } = useAssistant();
  return (
    <section aria-labelledby="assistant-checks" className="space-y-3">
      <h3 id="assistant-checks" className="text-eyebrow">
        Check and fix
      </h3>
      <ul className="divide-y divide-border/60 overflow-hidden rounded-xl border border-border/80">
        {ACTIONS.map((action) => {
          const copy = ANALYSIS_FOCUS_COPY[action.focus];
          const Icon = copy.icon;
          return (
            <li key={action.focus}>
              <button
                type="button"
                onClick={() => startAnalysis(action.focus)}
                disabled={!ready}
                className={cn(
                  'group flex w-full items-center gap-3 bg-background px-3.5 py-3 text-left transition-colors',
                  'hover:bg-muted/40 disabled:opacity-50',
                  'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40'
                )}
              >
                <span
                  className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-primary/10 text-primary"
                  aria-hidden
                >
                  <Icon className="h-4 w-4" />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block text-sm font-medium text-foreground">{copy.label}</span>
                  <span className="block text-xs text-muted-foreground">{action.description}</span>
                </span>
                <ChevronRight
                  className="h-4 w-4 shrink-0 text-muted-foreground transition-transform group-hover:translate-x-0.5"
                  aria-hidden
                />
              </button>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

/** A ready-to-send Improve request that acts on what a check found. */
export interface CheckFollowUp {
  title: string;
  description: string;
  action: string;
  brief: ResumeEditBrief;
  /** The same aim, for Verified rewrites. */
  rewrite: RewriteRequest;
}

/**
 * Turn a finished check into the request that acts on it, so the user never
 * pastes the same posting twice. Null when there is nothing to act on.
 */
export function followUpForCheck(
  request: AnalysisRequest,
  result: AnalysisView
): CheckFollowUp | null {
  const base: ResumeEditBrief = {
    jobDescription: null,
    instructions: null,
    presets: [],
    scope: { kind: 'all' },
  };

  if (request.focus === 'jd' || request.focus === 'keywords') {
    const posting = request.jobDescription.trim();
    if (posting.length < RESUME_EDIT_LIMITS.jobMinChars) return null;
    return {
      title: 'Tailor your resume to this posting',
      description: 'Suggestions appear in your resume, using the posting you pasted.',
      action: 'Tailor with AI',
      brief: {
        ...base,
        jobDescription: posting.slice(0, RESUME_EDIT_LIMITS.jobMaxChars),
        instructions:
          request.focus === 'keywords'
            ? "Work in the posting's missing keywords where my resume already supports them."
            : null,
      },
      rewrite: { mode: 'jd', jobDescription: posting },
    };
  }

  if (request.focus === 'role') {
    const role = result.roleCoverage?.roleLabel;
    if (!role) return null;
    return {
      title: `Bring out your ${role} experience`,
      description: 'Suggestions appear in your resume. Keep only what you like.',
      action: 'Improve with AI',
      brief: { ...base, instructions: `Bring out experience relevant to a ${role} role.` },
      rewrite: { mode: 'role', targetRole: request.targetRole },
    };
  }

  const fewNumbers =
    result.metricCoveragePercent !== undefined && result.metricCoveragePercent < 50;
  return {
    title: fewNumbers ? 'Add numbers to your bullets' : 'Fix what this review found',
    description: 'Suggestions appear in your resume. Keep only what you like.',
    action: 'Improve with AI',
    brief: { ...base, presets: fewNumbers ? ['quantify'] : ['verbs', 'outcomes'] },
    rewrite: { mode: 'general' },
  };
}
