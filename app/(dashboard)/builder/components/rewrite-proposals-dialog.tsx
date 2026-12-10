'use client';

/**
 * "Generate AI Improvements" — the rewrite review dialog.
 *
 * Three things happen here and they are deliberately kept apart:
 *
 *   1. **Generating** costs money and happens only when the user presses the
 *      button. Nothing runs on open, and nothing runs when a resume is
 *      selected. The idempotency key is minted at that press and reused for
 *      retries of that same attempt, so a timeout and a retry return the
 *      batch the first call already paid for.
 *   2. **Reviewing** is free. Previous batches are fetched from storage and
 *      opening one makes no model call at all.
 *   3. **Applying** is the only thing that writes to a resume, and it is a
 *      separate press from approving. The dialog never sends replacement
 *      text; the apply endpoint takes no body, and what gets written is the
 *      verified text the server already holds.
 *
 * The dialog does not decide whether something may be applied. It renders the
 * `applicable` flag the server computed, and the server re-checks everything
 * again when the button is pressed. A bug here can hide a usable suggestion;
 * it cannot produce an unsafe write.
 *
 * Stale-response protection is keyed on a request counter *and* the resume
 * id, because the Builder can switch resumes while a generation is in flight.
 * A response that arrives for a resume the user has left is dropped.
 */

import {
  AlertCircle,
  Check,
  ChevronDown,
  ChevronRight,
  CircleCheck,
  History,
  Info,
  Loader2,
  Plus,
  ShieldAlert,
  ShieldCheck,
  X,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Textarea } from '@/components/ui/textarea';
import {
  applyBlockedReason,
  buildGenerateRequest,
  canApply,
  canApprove,
  canReject,
  createIdempotencyKey,
  failureMessage,
  proposalLocation,
  proposalPaths,
  readApiFailure,
  recountBatch,
  replaceProposal,
  sortForReview,
  statusBadge,
  verificationSummary,
  type BatchView,
  type ProposalView,
  type RewriteMode,
} from '@/lib/resume-proposals/client';
import { diffSide, diffWords, isRewrite, type DiffPart } from '@/lib/resume-edit/word-diff';
import { MIN_JD_CHARS } from '@/lib/resume-lens/validate-jd';
import { ROLE_PROFILE_OPTIONS } from '@/lib/role-profiles/profiles';
import { cn } from '@/lib/utils';

import type { ApplyGate } from '../lib/apply-proposal-sync';

// ============================================================================
// PROPS
// ============================================================================

/** What to aim the rewrites at when the dialog opens. Nothing is generated until the user asks. */
export interface RewriteRequest {
  mode: RewriteMode;
  jobDescription?: string;
  targetRole?: string;
}

export interface RewriteProposalsDialogProps {
  /** The resume to work on, or null while the dialog is closed. */
  resume: { id: string; title: string } | null;
  /** Prefills the aim, e.g. the posting a check was just given. */
  initialRequest?: RewriteRequest | null;
  onOpenChange: (open: boolean) => void;
  /**
   * Asked before every apply so the Builder can refuse while a save is in
   * flight or an unsaved edit would be overwritten. Defaults to allowing,
   * which is what a caller outside the Builder would want.
   */
  onBeforeApply?: (proposal: ProposalView) => ApplyGate;
  /**
   * Called `true` once an apply has passed the gate and `false` when it has
   * settled, whatever the outcome. Separate from `onApplied` on purpose: the
   * Builder holds a lock for the duration, and a lock released only on
   * success would stay on forever after one failed request.
   */
  onApplyingChange?: (applying: boolean) => void;
  /**
   * Called with the server's applied proposal so the Builder can fold the new
   * text into its draft. Runs only after the server confirmed the write.
   */
  onApplied?: (proposal: ProposalView) => void;
  /** Optional human location, so the Builder can name the role or project. */
  describeLocation?: (proposal: ProposalView) => string;
}

const MODE_OPTIONS: Array<[RewriteMode, string]> = [
  ['general', 'General polish'],
  ['jd', 'A job posting'],
  ['role', 'A target role'],
];

const MODE_LABEL: Record<string, string> = {
  general: 'General polish',
  jd: 'For a job posting',
  role: 'For a target role',
};

const BATCH_STATUS_LABEL: Record<string, string | null> = {
  COMPLETE: null,
  INCOMPLETE: 'Partly finished',
  UNVERIFIED: 'Not verified',
  FAILED: 'Failed',
};

const HOW_IT_WORKS = [
  { title: 'Draft', body: 'AI rewrites lines using only facts already on your resume.' },
  { title: 'Verify', body: 'A second check holds back anything your resume does not support.' },
  { title: 'You decide', body: 'Approve a suggestion, then apply it. One line at a time.' },
] as const;

const GENERATING_STEPS = [
  { label: 'Reading your resume', startsAt: 0 },
  { label: 'Drafting rewrites', startsAt: 6 },
  { label: 'Verifying every claim against your resume', startsAt: 30 },
] as const;

type Pane = 'generate' | 'review' | 'history';

// ============================================================================
// SMALL PIECES
// ============================================================================

const TONE_CLASS: Record<string, string> = {
  pending: 'bg-amber-500/10 text-amber-700 dark:text-amber-400',
  approved: 'bg-primary/10 text-primary',
  applied: 'bg-emerald-500/10 text-emerald-700 dark:text-emerald-400',
  rejected: 'bg-muted text-muted-foreground',
  blocked: 'bg-rose-500/10 text-rose-700 dark:text-rose-400',
};

function StatusChip({ proposal }: { proposal: ProposalView }) {
  const badge = statusBadge(proposal);
  return (
    <span
      className={cn(
        'shrink-0 rounded-full px-2 py-0.5 text-[11px] font-medium',
        TONE_CLASS[badge.tone] ?? TONE_CLASS.pending
      )}
    >
      {badge.label}
    </span>
  );
}

/** The non-zero counts of a batch, in review order, as short phrases. */
function countPhrases(counts: BatchView['counts']): Array<{ text: string; tone: string }> {
  return [
    { value: counts.pendingReview, text: 'to review', tone: 'pending' },
    { value: counts.approved, text: 'approved', tone: 'approved' },
    { value: counts.applied, text: 'applied', tone: 'applied' },
    { value: counts.rejected, text: 'rejected', tone: 'rejected' },
    { value: counts.stale, text: 'out of date', tone: 'blocked' },
    { value: counts.unavailable, text: 'held back', tone: 'rejected' },
  ]
    .filter((entry) => entry.value > 0)
    .map((entry) => ({ text: `${entry.value} ${entry.text}`, tone: entry.tone }));
}

function plural(count: number, word: string): string {
  return `${count} ${word}${count === 1 ? '' : 's'}`;
}

function ErrorNote({ message, onRetry }: { message: string; onRetry?: () => void }) {
  return (
    <div
      role="alert"
      className="flex items-start gap-3 rounded-xl border border-destructive/30 bg-destructive/5 px-3.5 py-3 text-sm"
    >
      <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-destructive" aria-hidden />
      <div className="min-w-0 flex-1 space-y-2">
        <p className="text-destructive">{message}</p>
        {onRetry && (
          <Button size="sm" variant="outline" onClick={onRetry}>
            Try again
          </Button>
        )}
      </div>
    </div>
  );
}

/** Before or after, with the words that change marked when the edit is small enough to read. */
function DiffLine({ parts, fallback }: { parts: DiffPart[] | null; fallback: string }) {
  if (!parts) return <>{fallback}</>;
  return (
    <>
      {parts.map((part, index) =>
        part.kind === 'removed' ? (
          <del
            key={index}
            className="rounded-sm bg-rose-500/10 text-rose-800/80 line-through decoration-rose-500/50 [box-decoration-break:clone] dark:text-rose-200/80"
          >
            {part.text}
          </del>
        ) : part.kind === 'added' ? (
          <ins
            key={index}
            className="rounded-sm bg-emerald-500/15 text-emerald-950 no-underline [box-decoration-break:clone] dark:text-emerald-50"
          >
            {part.text}
          </ins>
        ) : (
          <span key={index}>{part.text}</span>
        )
      )}
    </>
  );
}

function GeneratingView({ onCancel }: { onCancel: () => void }) {
  const [elapsed, setElapsed] = useState(0);
  useEffect(() => {
    const timer = window.setInterval(() => setElapsed((seconds) => seconds + 1), 1000);
    return () => window.clearInterval(timer);
  }, []);
  const minutes = Math.floor(elapsed / 60);
  const seconds = String(elapsed % 60).padStart(2, '0');

  return (
    <div className="space-y-5 rounded-xl border border-border/70 bg-muted/30 p-5" aria-busy>
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="text-sm font-semibold text-foreground">Drafting your rewrites</p>
          <p className="text-xs text-muted-foreground">
            This can take a few minutes. Keep this window open.
          </p>
        </div>
        <Button size="sm" variant="ghost" onClick={onCancel}>
          Cancel
        </Button>
      </div>
      <ol className="space-y-2.5">
        {GENERATING_STEPS.map((step, index) => {
          const next = GENERATING_STEPS[index + 1];
          const done = next !== undefined && elapsed >= next.startsAt;
          const active = !done && elapsed >= step.startsAt;
          return (
            <li
              key={step.label}
              className={cn(
                'flex items-center gap-2.5 text-sm transition-colors',
                done || active ? 'text-foreground' : 'text-muted-foreground/60'
              )}
            >
              <span className="flex h-5 w-5 shrink-0 items-center justify-center" aria-hidden>
                {done ? (
                  <CircleCheck className="h-4 w-4 text-emerald-600" />
                ) : active ? (
                  <Loader2 className="h-4 w-4 animate-spin text-primary" />
                ) : (
                  <span className="h-1.5 w-1.5 rounded-full bg-muted-foreground/40" />
                )}
              </span>
              {step.label}
            </li>
          );
        })}
      </ol>
      <p className="text-xs tabular-nums text-muted-foreground" role="status" aria-live="off">
        {minutes}:{seconds} elapsed
      </p>
    </div>
  );
}

/** One suggestion: where it goes, what changes, what checked it, what you can do. */
function ProposalCard({
  proposal,
  location,
  busy,
  onDecision,
  onApply,
  note,
}: {
  proposal: ProposalView;
  location: string;
  busy: boolean;
  onDecision: (proposal: ProposalView, decision: 'approve' | 'reject') => void;
  onApply: (proposal: ProposalView) => void;
  note: string | null;
}) {
  const verification = verificationSummary(proposal);
  const blocked = applyBlockedReason(proposal);
  const isStale = proposal.stale || proposal.state === 'STALE';
  const settled = proposal.state === 'APPLIED' || proposal.state === 'REJECTED';
  const checksPassed = proposal.verificationStatus === 'APPROVED';

  const diff = useMemo(() => {
    const parts = diffWords(proposal.originalText, proposal.proposedText);
    if (isRewrite(parts)) return null;
    return { before: diffSide(parts, 'before'), after: diffSide(parts, 'after') };
  }, [proposal.originalText, proposal.proposedText]);

  return (
    <article
      className={cn(
        'overflow-hidden rounded-xl border bg-background transition-colors',
        proposal.state === 'APPROVED' ? 'border-primary/40' : 'border-border/70',
        settled && 'opacity-75'
      )}
    >
      <header className="flex items-center justify-between gap-3 px-4 pt-3.5">
        <p className="min-w-0 truncate text-xs font-medium text-muted-foreground">{location}</p>
        <StatusChip proposal={proposal} />
      </header>

      <div className="space-y-2.5 px-4 py-3">
        <p className="border-l-2 border-border pl-3 text-sm leading-relaxed text-muted-foreground">
          <span className="sr-only">Your resume says: </span>
          <DiffLine parts={diff?.before ?? null} fallback={proposal.originalText} />
        </p>
        <p className="border-l-2 border-primary/50 pl-3 text-[15px] leading-relaxed text-foreground">
          <span className="sr-only">Suggested: </span>
          <DiffLine parts={diff?.after ?? null} fallback={proposal.proposedText} />
        </p>
      </div>

      <div className="space-y-2 px-4 pb-3.5">
        {proposal.explanation && (
          <p className="text-xs leading-relaxed text-muted-foreground">{proposal.explanation}</p>
        )}

        {proposal.keywordsAddressed.length > 0 && (
          <p className="text-xs text-muted-foreground">
            <span className="text-foreground/80">Brings in: </span>
            {proposal.keywordsAddressed.join(', ')}
          </p>
        )}

        {/* Verification is reported as its own fact, never as permission. */}
        <div className="flex items-start gap-2 text-xs">
          {checksPassed ? (
            <ShieldCheck
              className="mt-px h-3.5 w-3.5 shrink-0 text-emerald-600 dark:text-emerald-400"
              aria-hidden
            />
          ) : (
            <ShieldAlert
              className="mt-px h-3.5 w-3.5 shrink-0 text-amber-600 dark:text-amber-400"
              aria-hidden
            />
          )}
          <p className="min-w-0 text-muted-foreground">
            <span className="font-medium text-foreground">{verification.label}.</span>{' '}
            {verification.detail}
          </p>
        </div>

        {proposal.uncertainties.length > 0 && (
          <ul className="list-disc space-y-0.5 pl-9 text-xs text-muted-foreground">
            {proposal.uncertainties.map((item) => (
              <li key={item}>{item}</li>
            ))}
          </ul>
        )}

        {isStale && (
          <div className="flex items-start gap-2 rounded-lg bg-rose-500/5 px-3 py-2 text-xs text-rose-800 dark:text-rose-300">
            <AlertCircle className="mt-px h-3.5 w-3.5 shrink-0" aria-hidden />
            <span>
              {proposal.staleDetail ??
                proposal.stateReason ??
                'Your resume changed after this suggestion was written.'}{' '}
              Your current text is kept — generate fresh suggestions to rewrite it.
            </span>
          </div>
        )}

        {note && <ErrorNote message={note} />}
      </div>

      {(canApprove(proposal) || canReject(proposal) || canApply(proposal)) && (
        <footer className="flex flex-wrap items-center justify-between gap-2 border-t border-border/60 bg-muted/30 px-4 py-2.5">
          <p className="min-w-0 flex-1 text-xs text-muted-foreground">
            {canApply(proposal)
              ? 'Approved. Apply writes this line to your resume.'
              : canApprove(proposal)
                ? 'Approve first, then apply. Nothing changes until you apply.'
                : blocked}
          </p>
          <div className="flex shrink-0 items-center gap-1.5">
            {canReject(proposal) && (
              <Button
                size="sm"
                variant="ghost"
                disabled={busy}
                onClick={() => onDecision(proposal, 'reject')}
              >
                <X className="mr-1 h-3.5 w-3.5" aria-hidden />
                Reject
              </Button>
            )}
            {canApprove(proposal) && (
              <Button
                size="sm"
                variant="outline"
                disabled={busy}
                onClick={() => onDecision(proposal, 'approve')}
              >
                <Check className="mr-1 h-3.5 w-3.5" aria-hidden />
                Approve
              </Button>
            )}
            {canApply(proposal) && (
              <Button size="sm" disabled={busy} onClick={() => onApply(proposal)}>
                {busy && <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" aria-hidden />}
                Apply to resume
              </Button>
            )}
          </div>
        </footer>
      )}
    </article>
  );
}

// ============================================================================
// DIALOG
// ============================================================================

export function RewriteProposalsDialog({
  resume,
  initialRequest = null,
  onOpenChange,
  onBeforeApply,
  onApplyingChange,
  onApplied,
  describeLocation,
}: RewriteProposalsDialogProps) {
  const [pane, setPane] = useState<Pane>('generate');
  const [mode, setMode] = useState<RewriteMode>('general');
  const [jobDescription, setJobDescription] = useState('');
  const [targetRole, setTargetRole] = useState<string>(ROLE_PROFILE_OPTIONS[0]?.id ?? '');

  const [isGenerating, setIsGenerating] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [batch, setBatch] = useState<BatchView | null>(null);
  const [proposals, setProposals] = useState<ProposalView[]>([]);
  const [history, setHistory] = useState<BatchView[] | null>(null);
  const [isLoadingHistory, setIsLoadingHistory] = useState(false);

  /** Per-proposal in-flight guard, so one card's work disables only that card. */
  const [busyProposalId, setBusyProposalId] = useState<string | null>(null);
  const [proposalNotes, setProposalNotes] = useState<Record<string, string>>({});

  /**
   * Minted on a deliberate Generate press and reused for retries of that
   * attempt. Not regenerated on failure: the whole point is that a retry
   * after a timeout returns the batch the first call may already have stored.
   */
  const attemptKey = useRef<string | null>(null);

  /**
   * Only the newest request for the resume still on screen may write state.
   * Keyed on both because the Builder can switch resumes mid-flight, and a
   * response arriving for a resume the user has left must not populate the
   * dialog for the new one.
   */
  const requestSeq = useRef(0);
  const activeResumeId = useRef<string | null>(null);
  const inFlight = useRef<AbortController | null>(null);

  const resumeId = resume?.id ?? null;

  // Resume changed (or the dialog closed): drop everything. Proposals belong
  // to one resume and must never be shown against another.
  useEffect(() => {
    activeResumeId.current = resumeId;
    requestSeq.current += 1;
    inFlight.current?.abort();
    inFlight.current = null;
    attemptKey.current = null;

    setPane('generate');
    setBatch(null);
    setProposals([]);
    setHistory(null);
    setError(null);
    setProposalNotes({});
    setBusyProposalId(null);
    setIsGenerating(false);
  }, [resumeId]);

  // Opening with an aim fills the form only; generating stays a separate press.
  useEffect(() => {
    if (!resumeId) return;
    setMode(initialRequest?.mode ?? 'general');
    setJobDescription(initialRequest?.jobDescription ?? '');
    if (initialRequest?.targetRole) setTargetRole(initialRequest.targetRole);
  }, [resumeId, initialRequest]);

  const adoptBatch = useCallback((next: { batch: BatchView; proposals: ProposalView[] }) => {
    setBatch(next.batch);
    setProposals(sortForReview(next.proposals));
    setPane('review');
  }, []);

  // ── Generate ──────────────────────────────────────────────────────────────

  const generate = useCallback(
    async (isRetry: boolean) => {
      if (!resumeId || isGenerating) return;

      // A new attempt gets a new key; a retry deliberately reuses the old one.
      if (!isRetry || !attemptKey.current) {
        attemptKey.current = createIdempotencyKey();
      }

      const seq = requestSeq.current + 1;
      requestSeq.current = seq;
      const forResume = resumeId;

      inFlight.current?.abort();
      const controller = new AbortController();
      inFlight.current = controller;

      setIsGenerating(true);
      setError(null);

      try {
        const response = await fetch(proposalPaths.collection(forResume), {
          method: 'POST',
          cache: 'no-store',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(
            buildGenerateRequest({
              mode,
              jobDescription,
              targetRole,
              idempotencyKey: attemptKey.current,
            })
          ),
          signal: controller.signal,
        });

        const body: unknown = await response.json().catch(() => null);

        // Dropped if a newer request started or the user switched resumes.
        if (requestSeq.current !== seq || activeResumeId.current !== forResume) return;

        if (!response.ok) {
          setError(failureMessage(readApiFailure(response.status, body)));
          return;
        }

        const payload = body as { batch?: BatchView; proposals?: ProposalView[] } | null;
        if (!payload?.batch || !Array.isArray(payload.proposals)) {
          setError('The suggestions came back empty. Nothing on your resume was changed.');
          return;
        }

        adoptBatch({ batch: payload.batch, proposals: payload.proposals });
        setHistory(null);
      } catch (caught) {
        if (caught instanceof DOMException && caught.name === 'AbortError') return;
        if (requestSeq.current !== seq || activeResumeId.current !== forResume) return;
        setError('Could not reach the server. Your resume was not changed. Try again.');
      } finally {
        if (requestSeq.current === seq && activeResumeId.current === forResume) {
          setIsGenerating(false);
        }
      }
    },
    [resumeId, isGenerating, mode, jobDescription, targetRole, adoptBatch]
  );

  /**
   * Stops waiting for a draft. The aborted request also stops the run on the
   * server; a batch it had already stored still shows up in History.
   */
  const cancelGenerate = useCallback(() => {
    requestSeq.current += 1;
    inFlight.current?.abort();
    inFlight.current = null;
    setIsGenerating(false);
  }, []);

  // ── History (no model call) ───────────────────────────────────────────────

  const loadHistory = useCallback(async () => {
    if (!resumeId) return;
    const seq = requestSeq.current + 1;
    requestSeq.current = seq;
    const forResume = resumeId;

    setIsLoadingHistory(true);
    setPane('history');
    setError(null);

    try {
      const response = await fetch(proposalPaths.collection(forResume), { cache: 'no-store' });
      const body: unknown = await response.json().catch(() => null);
      if (requestSeq.current !== seq || activeResumeId.current !== forResume) return;

      if (!response.ok) {
        setError(failureMessage(readApiFailure(response.status, body)));
        return;
      }
      setHistory(((body as { batches?: BatchView[] })?.batches ?? []).slice());
    } catch {
      if (requestSeq.current !== seq || activeResumeId.current !== forResume) return;
      setError('Could not load your previous suggestions.');
    } finally {
      if (requestSeq.current === seq && activeResumeId.current === forResume) {
        setIsLoadingHistory(false);
      }
    }
  }, [resumeId]);

  const openBatch = useCallback(
    async (batchId: string) => {
      if (!resumeId) return;
      const seq = requestSeq.current + 1;
      requestSeq.current = seq;
      const forResume = resumeId;

      setError(null);
      try {
        const response = await fetch(proposalPaths.batch(forResume, batchId), {
          cache: 'no-store',
        });
        const body: unknown = await response.json().catch(() => null);
        if (requestSeq.current !== seq || activeResumeId.current !== forResume) return;

        if (!response.ok) {
          setError(failureMessage(readApiFailure(response.status, body)));
          return;
        }
        const payload = body as { batch?: BatchView; proposals?: ProposalView[] } | null;
        if (payload?.batch && Array.isArray(payload.proposals)) {
          adoptBatch({ batch: payload.batch, proposals: payload.proposals });
        }
      } catch {
        if (requestSeq.current !== seq || activeResumeId.current !== forResume) return;
        setError('Could not open that set of suggestions.');
      }
    },
    [resumeId, adoptBatch]
  );

  // ── Decide ────────────────────────────────────────────────────────────────

  const noteFor = useCallback((proposalId: string, message: string | null) => {
    setProposalNotes((current) => {
      const next = { ...current };
      if (message) next[proposalId] = message;
      else delete next[proposalId];
      return next;
    });
  }, []);

  /** Pull one proposal's authoritative state back after a conflict. */
  const refreshProposal = useCallback(
    async (proposal: ProposalView) => {
      if (!resumeId) return;
      try {
        const response = await fetch(
          proposalPaths.proposal(resumeId, proposal.batchId, proposal.id),
          { cache: 'no-store' }
        );
        const body: unknown = await response.json().catch(() => null);
        if (!response.ok || activeResumeId.current !== resumeId) return;
        const fresh = (body as { proposal?: ProposalView } | null)?.proposal;
        if (fresh) {
          setProposals((current) => {
            const next = replaceProposal(current, fresh);
            setBatch((batchNow) => (batchNow ? recountBatch(batchNow, next) : batchNow));
            return next;
          });
        }
      } catch {
        // A failed refresh leaves the card as it was; the next action will
        // hit the same server check anyway.
      }
    },
    [resumeId]
  );

  const decide = useCallback(
    async (proposal: ProposalView, decision: 'approve' | 'reject') => {
      if (!resumeId || busyProposalId) return;
      setBusyProposalId(proposal.id);
      noteFor(proposal.id, null);

      try {
        const response = await fetch(
          proposalPaths.decision(resumeId, proposal.batchId, proposal.id),
          {
            method: 'POST',
            cache: 'no-store',
            headers: { 'Content-Type': 'application/json' },
            // The only field this endpoint accepts.
            body: JSON.stringify({ decision }),
          }
        );
        const body: unknown = await response.json().catch(() => null);
        if (activeResumeId.current !== resumeId) return;

        if (!response.ok) {
          const failure = readApiFailure(response.status, body);
          noteFor(proposal.id, failureMessage(failure));
          if (failure.isConflict) await refreshProposal(proposal);
          return;
        }

        const updated = (body as { proposal?: ProposalView } | null)?.proposal;
        if (updated) {
          setProposals((current) => {
            const next = replaceProposal(current, updated);
            setBatch((batchNow) => (batchNow ? recountBatch(batchNow, next) : batchNow));
            return next;
          });
        }
      } catch {
        if (activeResumeId.current === resumeId) {
          noteFor(proposal.id, 'Could not save your decision. Nothing on your resume changed.');
        }
      } finally {
        setBusyProposalId(null);
      }
    },
    [resumeId, busyProposalId, noteFor, refreshProposal]
  );

  // ── Apply ─────────────────────────────────────────────────────────────────

  const apply = useCallback(
    async (proposal: ProposalView) => {
      if (!resumeId || busyProposalId) return;

      // The Builder gets to refuse first: a save in flight, an open inline
      // form, or an unsaved edit to this very field all mean applying now
      // would end with one of the two texts silently losing.
      const gate = onBeforeApply?.(proposal) ?? { ok: true as const };
      if (!gate.ok) {
        noteFor(proposal.id, gate.reason);
        return;
      }

      setBusyProposalId(proposal.id);
      noteFor(proposal.id, null);
      onApplyingChange?.(true);

      try {
        const response = await fetch(proposalPaths.apply(resumeId, proposal.batchId, proposal.id), {
          method: 'POST',
          cache: 'no-store',
          headers: { 'Content-Type': 'application/json' },
          // Deliberately empty. The endpoint accepts no content, and what
          // gets written is the verified text the server already holds.
          body: JSON.stringify({}),
        });
        const body: unknown = await response.json().catch(() => null);
        if (activeResumeId.current !== resumeId) return;

        if (!response.ok) {
          const failure = readApiFailure(response.status, body);
          noteFor(proposal.id, failureMessage(failure));
          // A 409 means the server's view and this one differ. Re-read the
          // proposal rather than guessing which of them is right.
          if (failure.isConflict) await refreshProposal(proposal);
          return;
        }

        const applied = (body as { proposal?: ProposalView } | null)?.proposal;
        if (applied) {
          setProposals((current) => {
            const next = replaceProposal(current, applied);
            setBatch((batchNow) => (batchNow ? recountBatch(batchNow, next) : batchNow));
            return next;
          });
          onApplied?.(applied);
        }
      } catch {
        if (activeResumeId.current === resumeId) {
          noteFor(
            proposal.id,
            'Could not reach the server. Check your resume before trying again.'
          );
        }
      } finally {
        // Released whatever happened, including an abort or a thrown fetch:
        // a lock that outlives a failed request would disable Save for good.
        onApplyingChange?.(false);
        setBusyProposalId(null);
      }
    },
    [resumeId, busyProposalId, onBeforeApply, onApplyingChange, onApplied, noteFor, refreshProposal]
  );

  // ── Render ────────────────────────────────────────────────────────────────

  const jdTooShort = mode === 'jd' && jobDescription.trim().length < MIN_JD_CHARS;
  const canSubmit = !isGenerating && !jdTooShort && !(mode === 'role' && !targetRole);

  const actionable = proposals.filter((proposal) => proposal.state !== 'UNAVAILABLE');
  const heldBack = proposals.filter((proposal) => proposal.state === 'UNAVAILABLE');
  const jdLength = jobDescription.trim().length;

  const renderCard = (proposal: ProposalView) => (
    <ProposalCard
      key={proposal.id}
      proposal={proposal}
      location={describeLocation?.(proposal) ?? proposalLocation(proposal)}
      busy={busyProposalId === proposal.id}
      note={proposalNotes[proposal.id] ?? null}
      onDecision={decide}
      onApply={apply}
    />
  );

  const formatWhen = (iso: string) =>
    new Date(iso).toLocaleString(undefined, {
      month: 'short',
      day: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
    });

  return (
    <Dialog open={Boolean(resume)} onOpenChange={onOpenChange}>
      {/*
        Three rules make this dialog scrollable, and all three are load-bearing:

          - `flex flex-col` with a `max-h` in viewport units gives the column a
            definite height to divide up. `dvh` rather than `vh` so a mobile
            browser's collapsing toolbar does not push the footer off-screen.
          - the body is `flex-1` **and `min-h-0`**. A flex item defaults to
            `min-height: auto`, which refuses to shrink below its content — so
            without `min-h-0` the body grows past the dialog and
            `overflow-y-auto` never engages. That was the original bug.
          - header and footer are `shrink-0`, so the body is the only thing
            that gives.

        `gap-0` overrides DialogContent's default `gap-4`; the borders do that
        job here. `pr-12` keeps the title clear of the absolutely positioned
        close button DialogContent renders at `right-4 top-4`.
      */}
      <DialogContent className="flex max-h-[90dvh] max-w-2xl flex-col gap-0 overflow-hidden p-0">
        <DialogHeader className="shrink-0 border-b px-6 pb-4 pr-12 pt-5 text-left">
          <div className="flex items-start gap-3">
            <span
              className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-muted text-foreground/70"
              aria-hidden
            >
              <ShieldCheck className="h-4 w-4" />
            </span>
            <div className="min-w-0 space-y-0.5">
              <DialogTitle className="text-base">Verified rewrites</DialogTitle>
              <DialogDescription className="truncate text-xs">
                {resume?.title ?? 'This resume'} · Nothing changes until you apply a suggestion
              </DialogDescription>
            </div>
          </div>
        </DialogHeader>

        {/*
          A plain scroll container rather than the shared `ScrollArea`.
          Radix's ScrollArea gives its viewport `h-full`, which resolves to
          `auto` when the root has only a `max-height` — so the viewport grows
          to its content and the root clips it with `overflow: hidden`. The
          result looks like a dialog that simply ends, with the Approve,
          Reject and Apply buttons below the cut and no way to reach them.
        */}
        <div
          data-testid="rewrite-proposals-scroll"
          className="min-h-0 flex-1 space-y-5 overflow-y-auto overscroll-contain px-6 py-5"
        >
          {error && (
            <ErrorNote
              message={error}
              onRetry={pane === 'generate' && !isGenerating ? () => generate(true) : undefined}
            />
          )}

          {pane === 'generate' &&
            (isGenerating ? (
              <GeneratingView onCancel={cancelGenerate} />
            ) : (
              <div className="space-y-6">
                <div className="space-y-3">
                  <p className="text-sm font-medium text-foreground">
                    What should the rewrites aim for?
                  </p>
                  <Tabs value={mode} onValueChange={(value) => setMode(value as RewriteMode)}>
                    <TabsList className="grid h-auto w-full grid-cols-3 rounded-xl p-1">
                      {MODE_OPTIONS.map(([value, label]) => (
                        <TabsTrigger
                          key={value}
                          value={value}
                          className="rounded-lg px-2 py-1.5 text-xs sm:text-[13px]"
                        >
                          {label}
                        </TabsTrigger>
                      ))}
                    </TabsList>
                  </Tabs>

                  {mode === 'general' && (
                    <p className="text-xs text-muted-foreground">
                      Clearer, stronger wording across your resume, with no new claims.
                    </p>
                  )}

                  {mode === 'jd' && (
                    <div className="space-y-1.5">
                      <label htmlFor="rewrite-job-description" className="sr-only">
                        Job posting
                      </label>
                      <Textarea
                        id="rewrite-job-description"
                        value={jobDescription}
                        onChange={(event) => setJobDescription(event.target.value)}
                        placeholder="Paste the text of the job posting (not a link)…"
                        className="min-h-[140px] resize-y text-sm"
                      />
                      <div className="flex items-center justify-between gap-3 text-xs text-muted-foreground">
                        <span>
                          Keywords are only worked in where your resume already backs them.
                        </span>
                        <span
                          className={cn(
                            'shrink-0 tabular-nums',
                            jdLength > 0 && jdTooShort && 'text-amber-700 dark:text-amber-400'
                          )}
                        >
                          {jdTooShort
                            ? `${jdLength} / ${MIN_JD_CHARS} min`
                            : `${jdLength} characters`}
                        </span>
                      </div>
                    </div>
                  )}

                  {mode === 'role' && (
                    <div className="space-y-1.5">
                      <Select value={targetRole} onValueChange={setTargetRole}>
                        <SelectTrigger aria-label="Target role">
                          <SelectValue placeholder="Choose a role" />
                        </SelectTrigger>
                        <SelectContent>
                          {ROLE_PROFILE_OPTIONS.map((option) => (
                            <SelectItem key={option.id} value={option.id}>
                              {option.label}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                      <p className="text-xs text-muted-foreground">
                        Rewrites lean on the language of this role, using only what your resume
                        already shows.
                      </p>
                    </div>
                  )}
                </div>

                <ol className="grid gap-2 sm:grid-cols-3">
                  {HOW_IT_WORKS.map((step, index) => (
                    <li key={step.title} className="rounded-xl border border-border/70 px-3.5 py-3">
                      <p className="flex items-center gap-2 text-sm font-medium text-foreground">
                        <span
                          className="flex h-5 w-5 items-center justify-center rounded-full bg-muted text-[11px] font-semibold tabular-nums text-muted-foreground"
                          aria-hidden
                        >
                          {index + 1}
                        </span>
                        {step.title}
                      </p>
                      <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
                        {step.body}
                      </p>
                    </li>
                  ))}
                </ol>

                <p className="text-xs text-muted-foreground">
                  Reads your last saved resume. Save your edits first to include them.
                </p>
              </div>
            ))}

          {pane === 'history' && (
            <div className="space-y-3">
              <h3 className="text-sm font-semibold text-foreground">Previous rewrites</h3>
              {isLoadingHistory && (
                <div className="space-y-2" aria-busy>
                  {[0, 1, 2].map((row) => (
                    <div key={row} className="h-14 animate-pulse rounded-xl bg-muted/60" />
                  ))}
                </div>
              )}
              {!isLoadingHistory && history?.length === 0 && (
                <div className="rounded-xl border border-dashed px-4 py-8 text-center">
                  <p className="text-sm font-medium text-foreground">No rewrites yet</p>
                  <p className="mt-1 text-xs text-muted-foreground">
                    Drafts you generate for this resume are kept here, so you can come back to them
                    without another AI run.
                  </p>
                </div>
              )}
              {!isLoadingHistory && history && history.length > 0 && (
                <ul className="divide-y divide-border/60 overflow-hidden rounded-xl border border-border/70">
                  {history.map((item) => {
                    const statusLabel = BATCH_STATUS_LABEL[item.status] ?? null;
                    const phrases = countPhrases(item.counts).filter(
                      (phrase) => phrase.tone !== 'pending'
                    );
                    return (
                      <li key={item.id}>
                        <button
                          type="button"
                          onClick={() => openBatch(item.id)}
                          className="group flex w-full items-center gap-3 px-3.5 py-3 text-left transition-colors hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40"
                        >
                          <div className="min-w-0 flex-1">
                            <p className="truncate text-sm font-medium text-foreground">
                              {MODE_LABEL[item.mode] ?? item.mode}
                            </p>
                            <p className="truncate text-xs text-muted-foreground">
                              {[
                                formatWhen(item.createdAt),
                                plural(item.counts.total, 'suggestion'),
                                ...phrases.map((phrase) => phrase.text),
                              ].join(' · ')}
                            </p>
                          </div>
                          {statusLabel && (
                            <span className="shrink-0 rounded-full bg-muted px-2 py-0.5 text-[11px] font-medium text-muted-foreground">
                              {statusLabel}
                            </span>
                          )}
                          {item.counts.pendingReview > 0 && (
                            <span className="shrink-0 rounded-full bg-amber-500/10 px-2 py-0.5 text-[11px] font-medium text-amber-700 dark:text-amber-400">
                              {item.counts.pendingReview} to review
                            </span>
                          )}
                          <ChevronRight
                            className="h-4 w-4 shrink-0 text-muted-foreground transition-transform group-hover:translate-x-0.5"
                            aria-hidden
                          />
                        </button>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          )}

          {pane === 'review' && batch && (
            <div className="space-y-5">
              <div className="space-y-2.5">
                <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
                  <h3 className="text-section-title">{plural(batch.counts.total, 'suggestion')}</h3>
                  <p className="text-xs text-muted-foreground">
                    {MODE_LABEL[batch.mode] ?? batch.mode} · {formatWhen(batch.createdAt)}
                  </p>
                </div>
                {batch.counts.total > 0 && (
                  <ul className="flex flex-wrap gap-1.5" aria-label="Where these stand">
                    {countPhrases(batch.counts).map((phrase) => (
                      <li
                        key={phrase.text}
                        className={cn(
                          'rounded-full px-2 py-0.5 text-[11px] font-medium',
                          TONE_CLASS[phrase.tone]
                        )}
                      >
                        {phrase.text}
                      </li>
                    ))}
                  </ul>
                )}
                {batch.summary && (
                  <p className="text-sm leading-relaxed text-muted-foreground">{batch.summary}</p>
                )}
              </div>

              {batch.openQuestions.length > 0 && (
                <div className="flex gap-3 rounded-xl border border-primary/20 bg-primary/[0.04] px-3.5 py-3">
                  <Info className="mt-0.5 h-4 w-4 shrink-0 text-primary" aria-hidden />
                  <div className="min-w-0 space-y-1">
                    <p className="text-sm font-medium text-foreground">
                      Questions only you can answer
                    </p>
                    <p className="text-xs text-muted-foreground">
                      Adding these details to your resume lets the next draft do more.
                    </p>
                    <ul className="list-disc space-y-0.5 pl-4 pt-1 text-xs text-foreground/80">
                      {batch.openQuestions.map((question) => (
                        <li key={question}>{question}</li>
                      ))}
                    </ul>
                  </div>
                </div>
              )}

              {actionable.length === 0 && (
                <div className="rounded-xl border border-dashed px-4 py-8 text-center">
                  <p className="text-sm font-medium text-foreground">Nothing to apply</p>
                  <p className="mt-1 text-xs text-muted-foreground">
                    This run produced no suggestions that passed the checks. Your resume is
                    unchanged.
                  </p>
                </div>
              )}

              {actionable.length > 0 && (
                <div className="space-y-3">{actionable.map(renderCard)}</div>
              )}

              {heldBack.length > 0 && (
                <details className="group rounded-xl border border-border/70">
                  <summary className="flex cursor-pointer list-none items-center justify-between gap-3 px-3.5 py-2.5 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground [&::-webkit-details-marker]:hidden">
                    <span>Held back by verification · {heldBack.length}</span>
                    <ChevronDown
                      className="h-3.5 w-3.5 transition-transform group-open:rotate-180"
                      aria-hidden
                    />
                  </summary>
                  <div className="space-y-3 border-t border-border/60 p-3">
                    <p className="text-xs text-muted-foreground">
                      These did not pass the checks, so they cannot be applied. They are shown so
                      you can see what was considered.
                    </p>
                    {heldBack.map(renderCard)}
                  </div>
                </details>
              )}

              {batch.limitations.length > 0 && (
                <details className="group rounded-xl border border-border/70">
                  <summary className="flex cursor-pointer list-none items-center justify-between gap-3 px-3.5 py-2.5 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground [&::-webkit-details-marker]:hidden">
                    <span>What could not be checked · {batch.limitations.length}</span>
                    <ChevronDown
                      className="h-3.5 w-3.5 transition-transform group-open:rotate-180"
                      aria-hidden
                    />
                  </summary>
                  <ul className="list-disc space-y-0.5 border-t border-border/60 py-3 pl-8 pr-3.5 text-xs text-muted-foreground">
                    {batch.limitations.map((limitation) => (
                      <li key={limitation}>{limitation}</li>
                    ))}
                  </ul>
                </details>
              )}
            </div>
          )}
        </div>

        {/*
          Batch-level actions live here so they never scroll away. The
          per-proposal Approve / Reject / Apply buttons cannot: there is one
          set per card, so they are reached by scrolling — which is the thing
          the body above now actually does.
        */}
        <div
          data-testid="rewrite-proposals-footer"
          className="flex shrink-0 items-center justify-between gap-3 border-t bg-background px-6 py-3"
        >
          <p className="min-w-0 truncate text-xs text-muted-foreground">
            {pane === 'review' && batch
              ? batch.counts.pendingReview > 0
                ? `${batch.counts.pendingReview} left to review`
                : 'Nothing left to review'
              : pane === 'history'
                ? 'Opening a previous set does not run AI again.'
                : 'Nothing is written to your resume until you apply a suggestion.'}
          </p>
          <div className="flex shrink-0 gap-2">
            {pane !== 'history' && (
              <Button size="sm" variant="ghost" onClick={loadHistory} disabled={isGenerating}>
                <History className="mr-1.5 h-3.5 w-3.5" aria-hidden />
                History
              </Button>
            )}
            {pane === 'generate' ? (
              <Button size="sm" onClick={() => generate(false)} disabled={!canSubmit}>
                {isGenerating && (
                  <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" aria-hidden />
                )}
                {isGenerating ? 'Drafting…' : 'Draft rewrites'}
              </Button>
            ) : (
              <Button size="sm" variant="outline" onClick={() => setPane('generate')}>
                <Plus className="mr-1.5 h-3.5 w-3.5" aria-hidden />
                New draft
              </Button>
            )}
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
