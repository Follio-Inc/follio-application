/**
 * The analysis focuses Follio offers, and the orchestrator mode each one runs as.
 *
 * Extracted from `app/(dashboard)/resumes/analyze-resume-dialog.tsx` so the MCP
 * connector can run the same four focuses the dashboard offers without copying
 * the mapping or the keyword instruction. The dialog re-exports what it used to
 * declare, so nothing about the web surface changes.
 *
 * Deliberately dependency-free. A `'use client'` component imports this module,
 * so it must not pull Zod, Prisma, or anything else into the browser bundle.
 */

/** The modes the agents actually accept. Mirrors `ORCHESTRATOR_MODES`. */
export const ANALYSIS_MODES = ['general', 'jd', 'role'] as const;
export type AnalysisMode = (typeof ANALYSIS_MODES)[number];

/**
 * What a user picks. 'keywords' is NOT an agent mode: it is a job-description
 * run presented keyword-first, steered by the instruction below so the agent
 * prefers `find_missing_keywords`. Adding a mode for it would duplicate the JD
 * path for a presentation difference.
 */
export const ANALYSIS_FOCUSES = ['general', 'jd', 'role', 'keywords'] as const;
export type AnalysisFocus = (typeof ANALYSIS_FOCUSES)[number];

/** The agent mode a focus actually runs as. Exported so the wiring is testable. */
export function apiModeFor(focus: AnalysisFocus): AnalysisMode {
  return focus === 'keywords' ? 'jd' : focus;
}

/** Steer tool choice for the keyword-first view without hardcoding a chain. */
export const KEYWORD_INSTRUCTION =
  'Focus on which keywords and skills from this job description are missing from the resume, ' +
  'and which are present but not listed as skills.';

/** Narrowing guard for untrusted input (an MCP argument, a request body). */
export function isAnalysisFocus(value: unknown): value is AnalysisFocus {
  return typeof value === 'string' && (ANALYSIS_FOCUSES as readonly string[]).includes(value);
}
