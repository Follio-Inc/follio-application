'use client';

/**
 * Read-only resume checks: the "Review with AI" dialog on the Resumes page,
 * and `ResumeAnalysisView`, the same checks shown in place in the Builder's
 * AI Assistant panel. Both share one hook, so they run identical requests.
 *
 * Read-only: it POSTs to the Resume Agent endpoint and renders what comes
 * back. It never writes to the resume and holds no draft state.
 *
 * Three evaluations share one dialog: a general read, a comparison against a
 * pasted job description, and a check against a general target role. The
 * general read still runs automatically when the dialog opens, so the
 * behaviour that existed before the other two modes is unchanged.
 *
 * The resume id is passed in by the card that opened the dialog, so the run
 * always targets the resume the user clicked — the component never looks up
 * an "active" resume of its own.
 *
 * Stale-result protection is keyed on a run counter rather than on the resume
 * id, because the user can now start several runs for the same resume without
 * closing the dialog. Only the newest run may write to state.
 */

import {
  AlertCircle,
  ArrowLeft,
  BriefcaseBusiness,
  Check,
  ChevronDown,
  ClipboardCheck,
  Crosshair,
  Loader2,
  ScanSearch,
  TextSearch,
  type LucideIcon,
} from 'lucide-react';
import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from 'react';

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
import { MIN_JD_CHARS } from '@/lib/resume-lens/validate-jd';
import { ROLE_PROFILE_OPTIONS } from '@/lib/role-profiles/profiles';
import { cn } from '@/lib/utils';

/** What the API is asked for. Mirrors `RESUME_AGENT_MODES` on the agent. */
type AnalysisMode = 'general' | 'jd' | 'role';

/**
 * What the user picked in this dialog.
 *
 * 'keywords' is not a separate agent mode and deliberately not a separate
 * endpoint: it is a job-description run whose results are presented
 * keyword-first, steered by `instruction` so the agent prefers
 * `find_missing_keywords`. Adding an agent mode for it would duplicate the
 * JD path for a presentation difference.
 */
export type AnalysisFocus = AnalysisMode | 'keywords';

/** The agent mode a focus actually runs as. Exported so the wiring is testable. */
export function apiModeFor(focus: AnalysisFocus): AnalysisMode {
  return focus === 'keywords' ? 'jd' : focus;
}

/** Steer tool choice for the keyword-first view without hardcoding a chain. */
const KEYWORD_INSTRUCTION =
  'Focus on which keywords and skills from this job description are missing from the resume, ' +
  'and which are present but not listed as skills.';

/** Mirrors `resumeAgentResultSchema` in services/agents/resume/resume.agent.ts. */
interface ResumeAnalysis {
  resumeId: string;
  resumeTitle: string;
  name: string;
  summary: string;
  highlights: string[];
  counts: {
    experiences: number;
    education: number;
    skills: number;
    projects: number;
  };
  missingSections: string[];
  limitations: string[];
  mode?: AnalysisMode;
  recommendations?: string[];
  jdMatch?: {
    score: number;
    band: string;
    label: string;
    summary: string;
    jobTitleHint: string | null;
    matchedSkills: string[];
    missingKeywords: string[];
    basis: string;
  };
  keywords?: {
    jobTitleHint: string | null;
    matchedInSkills: string[];
    presentButNotListedAsSkill: string[];
    absentFromResume: string[];
    interpretation: string;
  };
  roleCoverage?: {
    roleLabel: string;
    roleSummary: string;
    band: string;
    label: string;
    competencies: Array<{
      id: string;
      label: string;
      description: string;
      coverage: string;
      evidence: string[];
    }>;
    coveredCount: number;
    totalCompetencies: number;
    matchingTitles: string[];
    provenance: string;
    basis: string;
  };
}

/** Which implementation produced a result. Sent by the server, never to it. */
export type AnalysisEngine = 'single-agent' | 'multi-agent';

/** One deterministic writing finding, from lib/resume-quality. */
interface QualityFinding {
  code: string;
  severity: string;
  location: string;
  detail: string;
  evidence?: string;
}

/** Mirrors `evaluationAgentResultSchema` in evaluation.agent.ts. */
interface EvaluationResult {
  assessment: string;
  recommendations: string[];
  counts: {
    experiences: number;
    education: number;
    skills: number;
    projects: number;
    totalBullets: number;
    bulletsWithMetrics: number;
  };
  metricCoveragePercent: number;
  missingSections: string[];
  findings: QualityFinding[];
  basis: string;
  limitations: string[];
}

/** Mirrors `jdMatchAgentResultSchema` in jd-match.agent.ts. */
interface MatchingResult {
  target: 'jd' | 'role';
  assessment: string;
  recommendations: string[];
  jdMatch?: ResumeAnalysis['jdMatch'];
  keywords?: ResumeAnalysis['keywords'];
  roleCoverage?: ResumeAnalysis['roleCoverage'];
  limitations: string[];
}

/** Mirrors `orchestratorResultSchema` in orchestrator.agent.ts. */
interface OrchestratedAnalysis {
  resumeId: string;
  mode: AnalysisMode;
  summary: string;
  recommendations: string[];
  agentsUsed: string[];
  evaluation?: EvaluationResult;
  matching?: MatchingResult;
  limitations: string[];
}

/**
 * What the dialog renders.
 *
 * The two engines return structurally different payloads, so rather than
 * teaching the JSX about both, each is normalised into this once. Every field
 * the single-agent engine does not produce is optional and simply absent —
 * nothing is defaulted to zero, because a fabricated count reads exactly like
 * a real one.
 */
export interface AnalysisView {
  engine: AnalysisEngine;
  /** Agent ids that contributed, for the details section. */
  agentsUsed: string[];
  summary: string;
  /** The Evaluation Agent's prose. Multi-agent only. */
  assessment?: string;
  /** Phase 1 only. */
  highlights?: string[];
  recommendations?: string[];
  counts?: { experiences: number; education: number; skills: number; projects: number };
  totalBullets?: number;
  metricCoveragePercent?: number;
  missingSections?: string[];
  qualityFindings?: QualityFinding[];
  jdMatch?: ResumeAnalysis['jdMatch'];
  keywords?: ResumeAnalysis['keywords'];
  roleCoverage?: ResumeAnalysis['roleCoverage'];
  limitations: string[];
}

/** De-duplicate while keeping first-seen order. */
function unique(items: string[]): string[] {
  return [...new Set(items.filter(Boolean))];
}

/**
 * Normalise either engine's payload into one view.
 *
 * Discriminated on `engine`, which the server sends, rather than sniffed from
 * which fields happen to be present: the two schemas overlap, and guessing
 * would break the first time either one gains a field.
 */
export function toAnalysisView(engine: AnalysisEngine, analysis: unknown): AnalysisView | null {
  if (!analysis || typeof analysis !== 'object') return null;

  if (engine === 'multi-agent') {
    const result = analysis as OrchestratedAnalysis;
    if (typeof result.summary !== 'string') return null;

    const { evaluation, matching } = result;

    return {
      engine,
      // The orchestrator itself always ran; `agentsUsed` names the
      // specialists that actually produced findings.
      agentsUsed: unique(['resume-orchestrator', ...(result.agentsUsed ?? [])]),
      summary: result.summary,
      assessment: evaluation?.assessment,
      recommendations: unique([
        ...(result.recommendations ?? []),
        ...(evaluation?.recommendations ?? []),
        ...(matching?.recommendations ?? []),
      ]),
      counts: evaluation?.counts,
      totalBullets: evaluation?.counts.totalBullets,
      metricCoveragePercent: evaluation?.metricCoveragePercent,
      missingSections: evaluation?.missingSections,
      qualityFindings: evaluation?.findings,
      jdMatch: matching?.jdMatch,
      keywords: matching?.keywords,
      roleCoverage: matching?.roleCoverage,
      limitations: unique([
        ...(result.limitations ?? []),
        ...(evaluation?.limitations ?? []),
        ...(matching?.limitations ?? []),
      ]),
    };
  }

  const result = analysis as ResumeAnalysis;
  if (typeof result.summary !== 'string') return null;

  return {
    engine,
    agentsUsed: ['resume-agent'],
    summary: result.summary,
    highlights: result.highlights,
    recommendations: result.recommendations,
    counts: result.counts,
    missingSections: result.missingSections,
    jdMatch: result.jdMatch,
    keywords: result.keywords,
    roleCoverage: result.roleCoverage,
    limitations: result.limitations ?? [],
  };
}

/** Human labels for the agent ids shown in the details section. */
const AGENT_LABELS: Record<string, string> = {
  'resume-agent': 'Resume Agent',
  'resume-orchestrator': 'Orchestrator',
  'resume-evaluation': 'Evaluation Agent',
  'resume-jd-match': 'JD / Role Matching Agent',
};

interface AnalyzeResumeDialogProps {
  /** The resume to analyze, or null when the dialog is closed. */
  resume: { id: string; title: string } | null;
  onOpenChange: (open: boolean) => void;
  /**
   * Which view to open on. Defaults to 'general', which is the only focus
   * that runs on open — the others need input from the user first, so they
   * never spend a billable call just because the dialog appeared.
   */
  initialMode?: AnalysisFocus;
}

/**
 * How each check is named and introduced, shared with the Builder's Review
 * menu so the entry the user picked and the view it opens use the same words.
 */
export const ANALYSIS_FOCUS_COPY: Record<
  AnalysisFocus,
  { label: string; tab: string; icon: LucideIcon; intro: string; run: string; working: string }
> = {
  general: {
    label: 'Overall review',
    tab: 'Overall',
    icon: ClipboardCheck,
    intro: 'A read of what this resume shows, how it is written, and what to fix first.',
    run: 'Run review',
    working: 'Reading your resume',
  },
  jd: {
    label: 'Match a job posting',
    tab: 'Job match',
    icon: Crosshair,
    intro:
      'Paste a posting to get a match score, the skills you already show, and the ones it asks for that you do not.',
    run: 'Check match',
    working: 'Comparing your resume with the posting',
  },
  role: {
    label: 'Fit a target role',
    tab: 'Role fit',
    icon: BriefcaseBusiness,
    intro: 'Pick a role to see which of its core areas your resume shows evidence for.',
    run: 'Check fit',
    working: 'Checking your resume against the role',
  },
  keywords: {
    label: 'Find missing keywords',
    tab: 'Keywords',
    icon: TextSearch,
    intro: 'Paste a posting to see which of its terms your resume shows, and which it does not.',
    run: 'Find keywords',
    working: 'Finding keywords in the posting',
  },
};

const FOCUS_ORDER: AnalysisFocus[] = ['general', 'jd', 'role', 'keywords'];

type Tone = 'positive' | 'mixed' | 'low';

/** Bands from lib/jd-match (strong…weak) and lib/role-profiles (broad…limited). */
function toneForBand(band: string): Tone {
  if (band === 'strong' || band === 'good' || band === 'broad') return 'positive';
  if (band === 'fair' || band === 'partial') return 'mixed';
  return 'low';
}

const TONE_TEXT: Record<Tone, string> = {
  positive: 'text-emerald-700 dark:text-emerald-400',
  mixed: 'text-amber-700 dark:text-amber-400',
  low: 'text-rose-700 dark:text-rose-400',
};

const TONE_FILL: Record<Tone, string> = {
  positive: 'bg-emerald-500',
  mixed: 'bg-amber-500',
  low: 'bg-rose-500',
};

const TONE_PILL: Record<Tone, string> = {
  positive: 'bg-emerald-500/10 text-emerald-700 dark:text-emerald-400',
  mixed: 'bg-amber-500/10 text-amber-700 dark:text-amber-400',
  low: 'bg-rose-500/10 text-rose-700 dark:text-rose-400',
};

const COVERAGE_COPY: Record<string, { label: string; tone: Tone | 'none' }> = {
  covered: { label: 'Shown', tone: 'positive' },
  partial: { label: 'Partly shown', tone: 'mixed' },
  absent: { label: 'Not shown', tone: 'none' },
};

const SEVERITY_COPY: Record<string, { label: string; dot: string }> = {
  high: { label: 'Fix first', dot: 'bg-rose-500' },
  medium: { label: 'Worth fixing', dot: 'bg-amber-500' },
  low: { label: 'Minor', dot: 'bg-muted-foreground/40' },
};

const COUNT_LABELS: Array<[keyof ResumeAnalysis['counts'], string]> = [
  ['experiences', 'Roles'],
  ['education', 'Education'],
  ['skills', 'Skills'],
  ['projects', 'Projects'],
];

function Pill({ tone, children }: { tone: Tone | 'none'; children: React.ReactNode }) {
  return (
    <span
      className={cn(
        'inline-flex shrink-0 items-center rounded-full px-2 py-0.5 text-[11px] font-medium',
        tone === 'none' ? 'bg-muted text-muted-foreground' : TONE_PILL[tone]
      )}
    >
      {children}
    </span>
  );
}

function Meter({ percent, tone, label }: { percent: number; tone: Tone; label: string }) {
  const value = Math.max(0, Math.min(100, Math.round(percent)));
  return (
    <div
      role="meter"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={value}
      className="h-1.5 overflow-hidden rounded-full bg-muted"
    >
      <div
        className={cn('h-full rounded-full transition-[width] duration-700', TONE_FILL[tone])}
        style={{ width: `${value}%` }}
      />
    </div>
  );
}

function ResultSection({
  title,
  hint,
  children,
}: {
  title: string;
  hint?: string;
  children: React.ReactNode;
}) {
  return (
    <section className="space-y-3">
      <div>
        <h3 className="text-sm font-semibold text-foreground">{title}</h3>
        {hint && <p className="mt-0.5 text-xs text-muted-foreground">{hint}</p>}
      </div>
      {children}
    </section>
  );
}

/** A labelled group of keyword chips. Renders nothing when the group is empty. */
function KeywordGroup({
  title,
  hint,
  items,
  tone,
}: {
  title: string;
  hint: string;
  items: string[];
  tone: Tone | 'none';
}) {
  if (items.length === 0) return null;
  return (
    <ResultSection title={`${title} · ${items.length}`} hint={hint}>
      <ul className="flex flex-wrap gap-1.5">
        {items.map((item) => (
          <li
            key={item}
            className={cn(
              'inline-flex items-center gap-1.5 rounded-md border px-2 py-1 text-xs',
              tone === 'none'
                ? 'border-dashed border-border text-muted-foreground'
                : 'border-border/70 bg-background text-foreground'
            )}
          >
            {tone !== 'none' && (
              <span className={cn('h-1.5 w-1.5 rounded-full', TONE_FILL[tone])} aria-hidden />
            )}
            {item}
          </li>
        ))}
      </ul>
    </ResultSection>
  );
}

/** The headline number of a run, with a meter and the band it falls in. */
function ScoreHero({
  eyebrow,
  value,
  unit,
  label,
  tone,
  percent,
  meterLabel,
}: {
  eyebrow: string;
  value: string;
  unit: string;
  label: string;
  tone: Tone;
  percent: number;
  meterLabel: string;
}) {
  return (
    <div className="rounded-xl border border-border/70 bg-muted/30 p-4">
      <p className="truncate text-xs font-medium text-muted-foreground">{eyebrow}</p>
      <div className="mt-1.5 flex items-end justify-between gap-3">
        <p className="flex items-baseline gap-1">
          <span className="text-3xl font-semibold tabular-nums tracking-tight text-foreground">
            {value}
          </span>
          <span className="text-sm text-muted-foreground">{unit}</span>
        </p>
        <span className={cn('pb-1 text-sm font-medium', TONE_TEXT[tone])}>{label}</span>
      </div>
      <div className="mt-3">
        <Meter percent={percent} tone={tone} label={meterLabel} />
      </div>
    </div>
  );
}

function NextSteps({ items }: { items: string[] }) {
  return (
    <ResultSection
      title="What to do next"
      hint="Written by AI from the results here. Suggestions about wording, not judgments about you."
    >
      <ol className="space-y-2.5">
        {items.map((item, index) => (
          <li key={item} className="flex gap-3 text-sm leading-relaxed text-foreground">
            <span
              className="mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-primary/10 text-[11px] font-semibold tabular-nums text-primary"
              aria-hidden
            >
              {index + 1}
            </span>
            <span>{item}</span>
          </li>
        ))}
      </ol>
    </ResultSection>
  );
}

function AnalysisLoading({ focus }: { focus: AnalysisFocus }) {
  return (
    <div className="space-y-5" aria-busy>
      <div
        className="flex items-center gap-3 rounded-xl border border-border/70 bg-muted/30 px-4 py-3.5"
        role="status"
        aria-live="polite"
      >
        <Loader2 className="h-4 w-4 shrink-0 animate-spin text-primary" aria-hidden />
        <div className="min-w-0">
          <p className="text-sm font-medium text-foreground">
            {ANALYSIS_FOCUS_COPY[focus].working}…
          </p>
          <p className="text-xs text-muted-foreground">This can take up to a minute.</p>
        </div>
      </div>
      <div className="space-y-3" aria-hidden>
        <div className="h-20 animate-pulse rounded-xl bg-muted/60" />
        <div className="h-3 w-full animate-pulse rounded bg-muted" />
        <div className="h-3 w-5/6 animate-pulse rounded bg-muted" />
        <div className="h-3 w-2/3 animate-pulse rounded bg-muted" />
      </div>
    </div>
  );
}

interface AnalysisTarget {
  id: string;
  title: string;
}

/**
 * The state and requests behind one analysis surface. Shared by the dialog on
 * the Resumes page and the inline view in the Builder, so both use the same
 * request path and the same rule about what may run on open.
 */
function useResumeAnalysis(resume: AnalysisTarget | null, initialMode: AnalysisFocus) {
  const [mode, setMode] = useState<AnalysisFocus>(initialMode);
  const [jobDescription, setJobDescription] = useState('');
  const [targetRole, setTargetRole] = useState<string>(ROLE_PROFILE_OPTIONS[0]?.id ?? '');

  const [isLoading, setIsLoading] = useState(false);
  const [analysis, setAnalysis] = useState<AnalysisView | null>(null);
  const [error, setError] = useState<string | null>(null);

  // A slow run that finishes after the dialog closes, or after a newer run
  // started, must not call setState and must not show its result under a
  // different question. Only the newest run id may write.
  const latestRunId = useRef(0);

  /**
   * The in-flight request, so closing the dialog or starting another run can
   * abort it. The route forwards this to the agent context, and Phase 2A's
   * delegation passes the same signal to every child, so aborting here stops
   * the specialists too rather than leaving them spending tokens for a result
   * nobody will see.
   */
  const inFlight = useRef<AbortController | null>(null);

  const runAnalysis = useCallback(
    async (resumeId: string, requestedMode: AnalysisMode, payload: Record<string, unknown>) => {
      const runId = latestRunId.current + 1;
      latestRunId.current = runId;

      inFlight.current?.abort();
      const controller = new AbortController();
      inFlight.current = controller;

      setIsLoading(true);
      setError(null);
      setAnalysis(null);

      try {
        const response = await fetch(`/api/resumes/${resumeId}/agent`, {
          method: 'POST',
          cache: 'no-store',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ mode: requestedMode, ...payload }),
          signal: controller.signal,
        });

        const body: unknown = await response.json().catch(() => null);

        if (latestRunId.current !== runId) return;

        if (!response.ok) {
          const message =
            body && typeof body === 'object' && 'error' in body
              ? String((body as { error: unknown }).error)
              : 'Could not analyze this resume.';
          setError(
            response.status === 429
              ? `${message} (rate limited)`
              : response.status === 503
                ? 'AI is not configured on this environment.'
                : message
          );
          return;
        }

        // The server says which engine ran; the payload shape follows from it.
        const payloadBody = body as { engine?: AnalysisEngine; analysis?: unknown } | null;
        const view = toAnalysisView(payloadBody?.engine ?? 'single-agent', payloadBody?.analysis);

        if (!view) {
          setError('The analysis came back empty.');
          return;
        }
        setAnalysis(view);
      } catch (caught) {
        // An abort is this component cancelling its own request, not a failure
        // to show the user.
        if (caught instanceof DOMException && caught.name === 'AbortError') return;
        if (latestRunId.current !== runId) return;
        setError('Could not reach the server. Check your connection and try again.');
      } finally {
        if (latestRunId.current === runId) setIsLoading(false);
      }
    },
    []
  );

  const runCurrentMode = useCallback(() => {
    if (!resume) return;

    // Keywords runs as a job-description request; the instruction is the only
    // difference, so there is one request path for both JD focuses.
    const apiMode = apiModeFor(mode);
    const payload: Record<string, unknown> =
      apiMode === 'jd'
        ? { jobDescription, ...(mode === 'keywords' ? { instruction: KEYWORD_INSTRUCTION } : {}) }
        : apiMode === 'role'
          ? { targetRole }
          : {};

    void runAnalysis(resume.id, apiMode, payload);
  }, [resume, mode, jobDescription, targetRole, runAnalysis]);

  // Opening the dialog runs exactly one analysis, and only for the general
  // focus — the behaviour that existed before the other focuses did. The JD,
  // keyword and role focuses need input from the user, so they wait for the
  // button and never spend a billable call just because the dialog opened.
  // Switching focus afterwards never starts a run on its own.
  useEffect(() => {
    if (!resume) {
      latestRunId.current += 1;
      inFlight.current?.abort();
      return;
    }
    setMode(initialMode);
    setJobDescription('');
    if (initialMode === 'general') {
      void runAnalysis(resume.id, 'general', {});
    }
  }, [resume, initialMode, runAnalysis]);

  // Leaving the surface stops the server doing work for a result that will
  // never be shown.
  useEffect(
    () => () => {
      latestRunId.current += 1;
      inFlight.current?.abort();
    },
    []
  );

  /** Invalidate any run still in flight and clear what it showed. */
  const reset = useCallback(() => {
    latestRunId.current += 1;
    inFlight.current?.abort();
    setAnalysis(null);
    setError(null);
    setIsLoading(false);
  }, []);

  /**
   * Switching focus discards the previous result rather than leaving a general
   * summary sitting under the Keywords tab. It starts nothing: the user still
   * has to press the run button, so changing tabs never spends a call.
   */
  const switchMode = (next: AnalysisFocus) => {
    setMode(next);
    setAnalysis(null);
    setError(null);
  };

  /** Both JD-backed focuses need a pasted posting before they can run. */
  const needsJobDescription = mode === 'jd' || mode === 'keywords';
  const jdTooShort = jobDescription.trim().length < MIN_JD_CHARS;
  const canRun =
    !isLoading && (!needsJobDescription || !jdTooShort) && (mode !== 'role' || !!targetRole);

  return {
    mode,
    jobDescription,
    setJobDescription,
    targetRole,
    setTargetRole,
    isLoading,
    analysis,
    error,
    runCurrentMode,
    reset,
    switchMode,
    needsJobDescription,
    jdTooShort,
    canRun,
  };
}

type ResumeAnalysisState = ReturnType<typeof useResumeAnalysis>;

/**
 * Job-description results. Same blocks in both focuses — only the order
 * changes, so the Keywords view leads with the keyword breakdown and the
 * overall score follows it rather than the other way round.
 */
function JdResults({ result, mode }: { result: AnalysisView; mode: AnalysisFocus }) {
  const scoreCard = result.jdMatch ? (
    <div key="score" className="space-y-6">
      <ScoreHero
        eyebrow={result.jdMatch.jobTitleHint ?? 'Match with this posting'}
        value={String(result.jdMatch.score)}
        unit="/ 100"
        label={result.jdMatch.label}
        tone={toneForBand(result.jdMatch.band)}
        percent={result.jdMatch.score}
        meterLabel="Match score"
      />
      {result.jdMatch.summary && (
        <p className="text-sm leading-relaxed text-foreground">{result.jdMatch.summary}</p>
      )}
      {mode !== 'keywords' && (
        <KeywordGroup
          title="Skills that match"
          hint="On your resume and asked for in the posting."
          items={result.jdMatch.matchedSkills}
          tone="positive"
        />
      )}
    </div>
  ) : null;

  const breakdown = result.keywords ? (
    <div key="keywords" className="space-y-6">
      <KeywordGroup
        title="Not on your resume"
        hint="The posting asks for these and this resume never mentions them. That says nothing about your experience — only that it is not written here."
        items={result.keywords.absentFromResume}
        tone="none"
      />
      <KeywordGroup
        title="In your work, missing from Skills"
        hint="These appear in your experience or projects. Adding them to your Skills section is usually a quick fix."
        items={result.keywords.presentButNotListedAsSkill}
        tone="mixed"
      />
      <KeywordGroup
        title="Already in your Skills"
        hint="Listed in your Skills section and asked for in the posting."
        items={result.keywords.matchedInSkills}
        tone="positive"
      />
    </div>
  ) : result.jdMatch && result.jdMatch.missingKeywords.length > 0 ? (
    // The keyword tool did not run, so fall back to the coarser list the
    // scorer already produced rather than showing nothing.
    <KeywordGroup
      key="keywords"
      title="Not on your resume"
      hint="The posting asks for these and this resume never mentions them."
      items={result.jdMatch.missingKeywords}
      tone="none"
    />
  ) : null;

  if (!scoreCard && !breakdown) return null;

  const blocks = mode === 'keywords' ? [breakdown, scoreCard] : [scoreCard, breakdown];
  return <div className="space-y-7">{blocks}</div>;
}

function RoleResults({ coverage }: { coverage: NonNullable<AnalysisView['roleCoverage']> }) {
  const percent =
    coverage.totalCompetencies === 0
      ? 0
      : (coverage.coveredCount / coverage.totalCompetencies) * 100;
  return (
    <div className="space-y-7">
      <div className="space-y-6">
        <ScoreHero
          eyebrow={coverage.roleLabel}
          value={String(coverage.coveredCount)}
          unit={`of ${coverage.totalCompetencies} areas shown`}
          label={coverage.label}
          tone={toneForBand(coverage.band)}
          percent={percent}
          meterLabel="Areas of the role your resume shows"
        />
        {coverage.roleSummary && (
          <p className="text-sm leading-relaxed text-muted-foreground">{coverage.roleSummary}</p>
        )}
        {coverage.matchingTitles.length > 0 && (
          <p className="text-xs text-muted-foreground">
            Related titles on this resume: {coverage.matchingTitles.join(', ')}
          </p>
        )}
      </div>

      <ResultSection
        title="Areas of the role"
        hint="Evidence comes only from what this resume says."
      >
        <ul className="divide-y divide-border/60 overflow-hidden rounded-xl border border-border/70">
          {coverage.competencies.map((competency) => {
            const copy = COVERAGE_COPY[competency.coverage] ?? COVERAGE_COPY.absent;
            return (
              <li key={competency.id} className="space-y-1 px-3.5 py-3">
                <div className="flex items-start justify-between gap-3">
                  <p className="text-sm font-medium text-foreground">{competency.label}</p>
                  <Pill tone={copy.tone}>{copy.label}</Pill>
                </div>
                <p className="text-xs text-muted-foreground">{competency.description}</p>
                {competency.evidence.length > 0 && (
                  <p className="text-xs text-foreground/75">
                    <span className="text-muted-foreground">From your resume: </span>
                    {competency.evidence.join(', ')}
                  </p>
                )}
              </li>
            );
          })}
        </ul>
      </ResultSection>
    </div>
  );
}

function Snapshot({ result }: { result: AnalysisView }) {
  if (!result.counts && result.metricCoveragePercent === undefined) return null;
  return (
    <div className="space-y-3">
      {result.counts && (
        <dl className="grid grid-cols-4 divide-x divide-border/60 rounded-xl border border-border/70">
          {COUNT_LABELS.map(([key, label]) => (
            <div key={key} className="px-3 py-2.5">
              <dt className="text-[11px] text-muted-foreground">{label}</dt>
              <dd className="text-lg font-semibold tabular-nums text-foreground">
                {result.counts![key]}
              </dd>
            </div>
          ))}
        </dl>
      )}
      {result.metricCoveragePercent !== undefined && (
        <div className="space-y-2 rounded-xl border border-border/70 px-3.5 py-3">
          <div className="flex items-baseline justify-between gap-3 text-sm">
            <span className="text-foreground">Bullets with a number</span>
            <span className="font-medium tabular-nums text-foreground">
              {result.metricCoveragePercent}%
              {result.totalBullets !== undefined && (
                <span className="font-normal text-muted-foreground"> of {result.totalBullets}</span>
              )}
            </span>
          </div>
          <Meter
            percent={result.metricCoveragePercent}
            tone={
              result.metricCoveragePercent >= 50
                ? 'positive'
                : result.metricCoveragePercent >= 25
                  ? 'mixed'
                  : 'low'
            }
            label="Bullets with a number"
          />
        </div>
      )}
    </div>
  );
}

function AnalysisResults({
  result,
  mode,
  next,
}: {
  result: AnalysisView;
  mode: AnalysisFocus;
  /** A way to act on the result, shown before the technical details. */
  next?: ReactNode;
}) {
  const isGeneral = mode === 'general';
  const basis = result.jdMatch?.basis ?? result.roleCoverage?.basis;

  return (
    <div className="space-y-8">
      {isGeneral && <Snapshot result={result} />}

      <JdResults result={result} mode={mode} />
      {result.roleCoverage && <RoleResults coverage={result.roleCoverage} />}

      {(result.summary || result.assessment) && (
        <ResultSection title={isGeneral ? 'Summary' : 'In short'}>
          <div className="space-y-2 text-sm leading-relaxed">
            {result.summary && <p className="text-foreground">{result.summary}</p>}
            {result.assessment && result.assessment !== result.summary && (
              <p className="text-muted-foreground">{result.assessment}</p>
            )}
          </div>
        </ResultSection>
      )}

      {result.recommendations && result.recommendations.length > 0 && (
        <NextSteps items={result.recommendations} />
      )}

      {result.qualityFindings && result.qualityFindings.length > 0 && (
        <ResultSection
          title="Writing findings"
          hint="Found in the text of this resume. Most important first."
        >
          <ul className="divide-y divide-border/60 overflow-hidden rounded-xl border border-border/70">
            {result.qualityFindings.map((finding, index) => {
              const copy = SEVERITY_COPY[finding.severity] ?? SEVERITY_COPY.low;
              return (
                <li
                  key={`${finding.code}-${finding.location}-${index}`}
                  className="flex gap-3 px-3.5 py-3"
                >
                  <span
                    className={cn('mt-1.5 h-2 w-2 shrink-0 rounded-full', copy.dot)}
                    aria-hidden
                  />
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex items-start justify-between gap-3">
                      <p className="text-sm font-medium text-foreground">{finding.location}</p>
                      <span className="shrink-0 text-[11px] text-muted-foreground">
                        {copy.label}
                      </span>
                    </div>
                    <p className="text-xs leading-relaxed text-muted-foreground">
                      {finding.detail}
                    </p>
                    {finding.evidence && (
                      <p className="border-l-2 border-border pl-2.5 text-xs italic text-muted-foreground">
                        “{finding.evidence}”
                      </p>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        </ResultSection>
      )}

      {result.highlights && result.highlights.length > 0 && (
        <ResultSection title="What stands out">
          <ul className="space-y-2">
            {result.highlights.map((item) => (
              <li key={item} className="flex gap-2.5 text-sm leading-relaxed text-foreground">
                <Check
                  className="mt-0.5 h-4 w-4 shrink-0 text-emerald-600 dark:text-emerald-400"
                  aria-hidden
                />
                <span>{item}</span>
              </li>
            ))}
          </ul>
        </ResultSection>
      )}

      {result.missingSections && result.missingSections.length > 0 && (
        <div className="flex gap-3 rounded-xl border border-amber-500/30 bg-amber-500/5 px-3.5 py-3 text-sm">
          <AlertCircle
            className="mt-0.5 h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400"
            aria-hidden
          />
          <p className="text-foreground">
            <span className="font-medium">Sections you could add: </span>
            {result.missingSections.join(', ')}
          </p>
        </div>
      )}

      {next}

      {/* Which agents ran, which engine served it, and anything that could
            not be checked. Deliberately only these: no prompts, no
            reasoning, no internal execution metadata. */}
      <details className="group rounded-xl border border-border/70">
        <summary className="flex cursor-pointer list-none items-center justify-between gap-3 px-3.5 py-2.5 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground [&::-webkit-details-marker]:hidden">
          <span>
            How this was checked
            {result.limitations.length > 0 &&
              ` · ${result.limitations.length} limitation${result.limitations.length === 1 ? '' : 's'}`}
          </span>
          <ChevronDown
            className="h-3.5 w-3.5 transition-transform group-open:rotate-180"
            aria-hidden
          />
        </summary>
        <div className="space-y-3 border-t border-border/60 px-3.5 py-3 text-xs text-muted-foreground">
          <dl className="space-y-1">
            <div className="flex gap-2">
              <dt className="shrink-0 text-foreground/80">Engine</dt>
              <dd>
                {result.engine === 'multi-agent'
                  ? 'Multi-agent (orchestrated specialists)'
                  : 'Single agent'}
              </dd>
            </div>
            <div className="flex gap-2">
              <dt className="shrink-0 text-foreground/80">Agents</dt>
              <dd>
                {result.agentsUsed.map((agentId) => AGENT_LABELS[agentId] ?? agentId).join(', ')}
              </dd>
            </div>
          </dl>
          {basis && <p>{basis}</p>}
          {result.roleCoverage?.provenance && <p>{result.roleCoverage.provenance}</p>}
          {result.limitations.length > 0 && (
            <ul className="list-disc space-y-1 pl-4">
              {result.limitations.map((item) => (
                <li key={item}>{item}</li>
              ))}
            </ul>
          )}
        </div>
      </details>
    </div>
  );
}

/** The posting or role a check needs. Renders nothing for the overall review. */
function AnalysisInputs({ state }: { state: ResumeAnalysisState }) {
  const jobId = useId();
  const {
    mode,
    jobDescription,
    setJobDescription,
    targetRole,
    setTargetRole,
    isLoading,
    needsJobDescription,
    jdTooShort,
    canRun,
    runCurrentMode,
  } = state;
  const jdLength = jobDescription.trim().length;

  const runOnShortcut = (event: React.KeyboardEvent) => {
    if (event.key === 'Enter' && (event.metaKey || event.ctrlKey) && canRun) {
      event.preventDefault();
      runCurrentMode();
    }
  };

  if (needsJobDescription) {
    return (
      <div className="space-y-1.5">
        <label htmlFor={jobId} className="sr-only">
          Job posting
        </label>
        <Textarea
          id={jobId}
          value={jobDescription}
          onChange={(event) => setJobDescription(event.target.value)}
          onKeyDown={runOnShortcut}
          placeholder="Paste the text of the job posting (not a link)…"
          className="min-h-[140px] resize-y text-sm"
          disabled={isLoading}
        />
        <div className="flex items-center justify-between gap-3 text-xs text-muted-foreground">
          <span>The posting is used for this check only and is not stored.</span>
          <span
            className={cn(
              'shrink-0 tabular-nums',
              jdLength > 0 && jdTooShort && 'text-amber-700 dark:text-amber-400'
            )}
          >
            {jdTooShort ? `${jdLength} / ${MIN_JD_CHARS} min` : `${jdLength} characters`}
          </span>
        </div>
      </div>
    );
  }

  if (mode === 'role') {
    return (
      <div className="space-y-1.5">
        <Select value={targetRole} onValueChange={setTargetRole} disabled={isLoading}>
          <SelectTrigger aria-label="Target role">
            <SelectValue placeholder="Choose a target role" />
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
          Role profiles summarize common posting language. They are a reading aid, not a real job,
          so this check reports evidence rather than a match score.
        </p>
      </div>
    );
  }

  return null;
}

/** The loading state or the error, whichever applies. */
function AnalysisStatus({ state }: { state: ResumeAnalysisState }) {
  const { mode, isLoading, error, canRun, runCurrentMode } = state;
  if (isLoading) return <AnalysisLoading focus={mode} />;
  if (!error) return null;
  return (
    <div
      role="alert"
      className="flex items-start gap-3 rounded-xl border border-destructive/30 bg-destructive/5 px-3.5 py-3 text-sm"
    >
      <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-destructive" aria-hidden />
      <div className="min-w-0 flex-1 space-y-2">
        <p className="text-destructive">{error}</p>
        <Button variant="outline" size="sm" onClick={runCurrentMode} disabled={!canRun}>
          Try again
        </Button>
      </div>
    </div>
  );
}

export function AnalyzeResumeDialog({
  resume,
  onOpenChange,
  initialMode = 'general',
}: AnalyzeResumeDialogProps) {
  const state = useResumeAnalysis(resume, initialMode);
  const { mode, isLoading, analysis, error, canRun, runCurrentMode, reset, switchMode } = state;
  const copy = ANALYSIS_FOCUS_COPY[mode];
  const hasInput = state.needsJobDescription || mode === 'role';

  const handleOpenChange = (open: boolean) => {
    if (!open) reset();
    onOpenChange(open);
  };

  return (
    <Dialog open={Boolean(resume)} onOpenChange={handleOpenChange}>
      {/* A bounded flex column: header and footer stay put, the body is the
          one region that scrolls. `min-h-0` on the body is what lets it
          shrink below its content so `overflow-y-auto` engages. */}
      <DialogContent className="flex max-h-[90dvh] max-w-2xl flex-col gap-0 overflow-hidden p-0">
        <DialogHeader className="shrink-0 space-y-4 border-b px-6 pb-4 pt-5 text-left">
          <div className="flex items-start gap-3 pr-8">
            <span
              className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-muted text-foreground/70"
              aria-hidden
            >
              <ScanSearch className="h-4 w-4" />
            </span>
            <div className="min-w-0 space-y-0.5">
              <DialogTitle className="text-base">Review with AI</DialogTitle>
              <DialogDescription className="truncate text-xs">
                {resume ? `${resume.title} · Read-only, nothing on your resume changes` : null}
              </DialogDescription>
            </div>
          </div>

          <Tabs value={mode} onValueChange={(value) => switchMode(value as AnalysisFocus)}>
            <TabsList className="grid h-auto w-full grid-cols-4 rounded-xl p-1">
              {FOCUS_ORDER.map((focus) => {
                const Icon = ANALYSIS_FOCUS_COPY[focus].icon;
                return (
                  <TabsTrigger
                    key={focus}
                    value={focus}
                    disabled={isLoading}
                    className="gap-1.5 rounded-lg px-2 py-1.5 text-xs sm:text-[13px]"
                  >
                    <Icon className="hidden h-3.5 w-3.5 sm:block" aria-hidden />
                    {ANALYSIS_FOCUS_COPY[focus].tab}
                  </TabsTrigger>
                );
              })}
            </TabsList>
          </Tabs>
        </DialogHeader>

        <div className="min-h-0 flex-1 space-y-6 overflow-y-auto overscroll-contain px-6 py-5">
          {(hasInput || (!analysis && !isLoading && !error)) && (
            <div className="space-y-3">
              <p className="text-sm text-muted-foreground">{copy.intro}</p>
              <AnalysisInputs state={state} />
            </div>
          )}
          <AnalysisStatus state={state} />
          {analysis && !isLoading && <AnalysisResults result={analysis} mode={mode} />}
        </div>

        <div className="flex shrink-0 items-center justify-between gap-3 border-t bg-background px-6 py-3">
          <p className="min-w-0 truncate text-xs text-muted-foreground">
            Uses your last saved version.
          </p>
          <Button
            size="sm"
            variant={analysis ? 'outline' : 'default'}
            onClick={runCurrentMode}
            disabled={!canRun}
          >
            {isLoading && <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" aria-hidden />}
            {analysis ? 'Run again' : copy.run}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

/** What a finished check was asked, so the next step can reuse it. */
export interface AnalysisRequest {
  focus: AnalysisFocus;
  jobDescription: string;
  targetRole: string;
}

interface ResumeAnalysisViewProps {
  resume: AnalysisTarget;
  focus: AnalysisFocus;
  onBack: () => void;
  /** Offered under a finished result, so a check can lead straight into acting on it. */
  renderNext?: (result: AnalysisView, request: AnalysisRequest) => ReactNode;
}

/**
 * One check, shown in place rather than in a dialog. The user already chose
 * the check, so there are no tabs; going back is the way to pick another.
 * Mount it with a key per pick: like the dialog, only the overall review
 * runs on mount.
 */
export function ResumeAnalysisView({ resume, focus, onBack, renderNext }: ResumeAnalysisViewProps) {
  const titleId = useId();
  const state = useResumeAnalysis(resume, focus);
  const { mode, isLoading, analysis, error, canRun, runCurrentMode, needsJobDescription } = state;
  const copy = ANALYSIS_FOCUS_COPY[mode];
  const Icon = copy.icon;
  const hasInput = needsJobDescription || mode === 'role';

  return (
    <section aria-labelledby={titleId} className="space-y-6">
      <div className="sticky top-12 z-10 -mx-6 space-y-3 border-b border-border/60 bg-background/95 px-6 pb-4 pt-3 backdrop-blur supports-[backdrop-filter]:bg-background/80">
        <Button
          type="button"
          size="sm"
          variant="ghost"
          onClick={onBack}
          className="-ml-2 h-7 px-2 text-muted-foreground"
        >
          <ArrowLeft className="mr-1.5 h-3.5 w-3.5" aria-hidden />
          AI Assistant
        </Button>
        <div className="flex items-center justify-between gap-3">
          <div className="flex min-w-0 items-center gap-3">
            <span
              className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-muted text-foreground/70"
              aria-hidden
            >
              <Icon className="h-4 w-4" />
            </span>
            <div className="min-w-0">
              <h2 id={titleId} className="text-section-title truncate">
                {copy.label}
              </h2>
              <p className="text-xs text-muted-foreground">
                Read-only · Uses your last saved version
              </p>
            </div>
          </div>
          {!hasInput && !isLoading && (analysis || error) && (
            <Button type="button" size="sm" variant="outline" onClick={runCurrentMode}>
              Run again
            </Button>
          )}
        </div>
      </div>

      {(hasInput || (!analysis && !error)) && (
        <p className="text-sm text-muted-foreground">{copy.intro}</p>
      )}

      {hasInput && (
        <div className="space-y-3">
          <AnalysisInputs state={state} />
          <div className="flex justify-end">
            <Button
              type="button"
              size="sm"
              variant={analysis ? 'outline' : 'default'}
              onClick={runCurrentMode}
              disabled={!canRun}
            >
              {isLoading && <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" aria-hidden />}
              {analysis ? 'Check again' : copy.run}
            </Button>
          </div>
        </div>
      )}

      <AnalysisStatus state={state} />

      {analysis && !isLoading && (
        <AnalysisResults
          result={analysis}
          mode={mode}
          next={renderNext?.(analysis, {
            focus: mode,
            jobDescription: state.jobDescription,
            targetRole: state.targetRole,
          })}
        />
      )}
    </section>
  );
}
