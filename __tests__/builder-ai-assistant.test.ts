/**
 * AI Resume Assistant — Builder wiring.
 *
 * The repo has no DOM test environment (the `.tsx` suites render with
 * `renderToStaticMarkup`), so clicks and effects cannot be driven here. What
 * these tests can do — and what actually matters for this change — is pin the
 * wiring guarantees that are easy to regress silently:
 *
 *   - Keywords reuses the job-description path rather than adding an agent
 *     mode or a second endpoint;
 *   - the Builder panel owns no fetching and no hardcoded resume id;
 *   - the assistant lives in the AI Assistant panel, not in the section list;
 *   - opening a check only auto-runs for the general focus, so the other
 *     three cannot spend a billable call just by appearing;
 *   - a finished check hands Improve a request built from what it was asked.
 *
 * Source assertions follow the convention already used by
 * `__tests__/platform-resume-lab.test.ts`, which asserts against shipped
 * source for the same reason: a mock would hide the thing being guaranteed.
 */

import { readFileSync } from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { followUpForCheck } from '@/app/(dashboard)/builder/components/ai-resume-assistant';
import {
  ANALYSIS_FOCUS_COPY,
  apiModeFor,
  type AnalysisFocus,
  type AnalysisView,
} from '@/app/(dashboard)/resumes/analyze-resume-dialog';
import { RESUME_EDIT_LIMITS } from '@/lib/resume-edit/types';

const ROOT = process.cwd();

function readSource(relativePath: string): string {
  return readFileSync(path.join(ROOT, relativePath), 'utf8');
}

/**
 * Drop comments so a prose mention of an endpoint is not mistaken for a call
 * to one. Good enough for assertions over this file; not a parser.
 */
function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
}

const ASSISTANT_PATH = 'app/(dashboard)/builder/components/ai-resume-assistant.tsx';
const EDITOR_PATH = 'app/(dashboard)/builder/components/all-sections-editor.tsx';
const HEADER_PATH = 'app/(dashboard)/builder/components/builder-content-header.tsx';
const PANEL_PATH = 'app/(dashboard)/builder/components/ai-edit/ai-edit-panel.tsx';
const COMPOSER_PATH = 'app/(dashboard)/builder/components/ai-edit/ai-edit-composer.tsx';
const DIALOG_PATH = 'app/(dashboard)/resumes/analyze-resume-dialog.tsx';

describe('analysis focus → agent mode', () => {
  it('runs Keywords as a job-description request, not a new agent mode', () => {
    expect(apiModeFor('keywords')).toBe('jd');
  });

  it('leaves the three real agent modes untouched', () => {
    expect(apiModeFor('general')).toBe('general');
    expect(apiModeFor('jd')).toBe('jd');
    expect(apiModeFor('role')).toBe('role');
  });
});

describe('AI Resume Assistant panel', () => {
  const source = readSource(ASSISTANT_PATH);

  it('lists three checks, with rewriting outside the list', () => {
    // Verified rewrites is deliberately NOT an `AnalysisFocus` and not in
    // ACTIONS: running an evaluation must never be a route into rewriting.
    // One entry per focus, no duplicates. Keywords is left out of the Builder list: the job check already shows
    // the missing keywords, so it would ask for the same posting twice.
    const focuses = [...source.matchAll(/^\s*focus: '([a-z]+)',$/gm)].map((match) => match[1]);
    expect(focuses).toEqual(['general', 'jd', 'role']);
  });

  it('names each check with the same words the dialog uses', () => {
    // The menu reads labels from the dialog's copy, so the entry picked and
    // the view it opens cannot drift apart.
    expect(source).toContain('ANALYSIS_FOCUS_COPY[action.focus]');
    expect(Object.keys(ANALYSIS_FOCUS_COPY)).toEqual(['general', 'jd', 'role', 'keywords']);
    for (const copy of Object.values(ANALYSIS_FOCUS_COPY)) {
      expect(copy.label.length).toBeGreaterThan(0);
    }
  });

  it('calls no API of its own — every check goes through the shared analysis view', () => {
    const code = stripComments(source);

    expect(code).not.toMatch(/\bfetch\s*\(/);
    // No endpoint path in executable code (the file may name one in a comment).
    expect(code).not.toContain('/api/');
    expect(code).toContain('<ResumeAnalysisView');
    expect(code).not.toContain('AnalyzeResumeDialog');
  });

  it('takes the resume id from the Builder store rather than hardcoding one', () => {
    expect(source).toContain('useBuilderStore');
    expect(source).toContain('state.draftProfile.id');

    // No literal cuid/uuid-looking id anywhere in the file.
    expect(source).not.toMatch(/['"]c[a-z0-9]{24}['"]/);
    expect(source).not.toMatch(
      /['"][0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}['"]/i
    );
  });

  it('mounts a check only after one is picked, fresh for each pick', () => {
    // `activeCheck` starts null and is only set inside startAnalysis; the view
    // renders nothing without it, and the key restarts it per pick.
    expect(source).toContain("useState<AssistantActions['activeCheck']>(null)");
    expect(source).toContain('if (!activeCheck || !resume) return null;');
    expect(source).toContain('key={activeCheck.run}');
  });

  it('opens the picked check directly, with no second chooser', () => {
    const dialog = readSource(DIALOG_PATH);
    const view = dialog.slice(dialog.indexOf('export function ResumeAnalysisView'));
    expect(view).not.toContain('Tabs');
    expect(view).not.toContain('Dialog');
  });

  it('says once, on the home screen, that nothing changes until a suggestion is kept', () => {
    const panel = readSource(PANEL_PATH);
    expect(panel.match(/nothing changes until you keep/gi) ?? []).toHaveLength(1);
    // The parts do not repeat it.
    expect(source).not.toMatch(/nothing (on your resume )?changes/i);
    expect(readSource(COMPOSER_PATH)).not.toMatch(/nothing changes/i);
  });
});

describe('Builder placement', () => {
  const editor = readSource(EDITOR_PATH);
  const header = readSource(HEADER_PATH);
  const panel = readSource(PANEL_PATH);

  it('has one AI entry point in the content header', () => {
    expect(header).toContain("'AI Assistant'");
    expect(header).not.toContain('AiResumeAssistant');
    expect(header).not.toContain('Edit with AI');
  });

  it('shows an open check in place of the panel home', () => {
    expect(panel).toContain('checkOpen ? (');
    expect(panel).toContain('<AssistantCheckView onImprove=');
  });

  it('leads the panel with the agent checks, then the writing polish', () => {
    expect(panel).toContain('<AiResumeAssistant>');
    expect(panel).toContain('<AssistantChecks />');
    expect(panel.indexOf('<AssistantChecks />')).toBeLessThan(panel.indexOf('<AiEditComposer'));
    // Verified rewrites is offered after a check, not as a second improve button.
    expect(panel).not.toContain('VerifiedRewritesCard');
    // The header already names the panel.
    expect(panel).not.toMatch(/<h2[^>]*>AI Assistant</);
  });

  it('keeps job postings and scores in the checks, not in the writing polish', () => {
    const composer = readSource(COMPOSER_PATH);
    expect(composer).not.toContain('Tailor to a job');
    expect(composer).not.toContain('<Textarea\n          ref');
    expect(composer).not.toMatch(/Score|useCurrentScores|JobMatch/);
  });

  it('keeps it out of the section list, where it would read as part of the resume', () => {
    expect(editor).not.toContain('AiResumeAssistant');
  });

  it('keeps BASIC_INFO as the pinned Header section', () => {
    expect(editor).toContain("BASIC_INFO: 'Header'");
    expect(editor).toContain("PINNED_SECTION_TYPES = new Set<string>(['BASIC_INFO'])");
  });
});

describe('dialog billing guard', () => {
  const source = readSource(DIALOG_PATH);

  it('auto-runs on open only for the general focus', () => {
    // The single auto-run call site sits behind an explicit general check.
    expect(source).toMatch(/if \(initialMode === 'general'\) \{\s*void runAnalysis\(/);
  });

  it('defaults to general so existing callers keep their behaviour', () => {
    expect(source).toContain("initialMode = 'general'");
  });

  it('sends the keyword instruction only for the keywords focus', () => {
    expect(source).toMatch(/mode === 'keywords' \? \{ instruction: KEYWORD_INSTRUCTION \}/);
  });
});

describe('from a check to Improve', () => {
  const POSTING = 'Senior product manager. '.repeat(10);
  const view = (extra: Partial<AnalysisView> = {}): AnalysisView => ({
    engine: 'multi-agent',
    agentsUsed: [],
    summary: '',
    limitations: [],
    ...extra,
  });
  const request = (focus: AnalysisFocus, jobDescription = '') => ({
    focus,
    jobDescription,
    targetRole: 'pm',
  });

  it('tailors to the posting the job check was given, without asking for it again', () => {
    const followUp = followUpForCheck(request('jd', `  ${POSTING}  `), view());
    expect(followUp?.action).toBe('Tailor with AI');
    expect(followUp?.brief.jobDescription).toBe(POSTING.trim());
    expect(followUp?.brief.scope).toEqual({ kind: 'all' });
  });

  it('asks the keywords follow-up to work in missing terms the resume supports', () => {
    const followUp = followUpForCheck(request('keywords', POSTING), view());
    expect(followUp?.brief.jobDescription).toBe(POSTING.trim());
    expect(followUp?.brief.instructions).toMatch(/missing keywords/i);
  });

  it('offers nothing when the posting is too short to tailor to', () => {
    expect(followUpForCheck(request('jd', 'too short'), view())).toBeNull();
  });

  it('caps the posting at what an Improve request accepts', () => {
    const long = 'x'.repeat(RESUME_EDIT_LIMITS.jobMaxChars + 50);
    const followUp = followUpForCheck(request('jd', long), view());
    expect(followUp?.brief.jobDescription).toHaveLength(RESUME_EDIT_LIMITS.jobMaxChars);
  });

  it('names the role in the role follow-up, and offers none without a result', () => {
    const coverage = { roleLabel: 'Product Manager' } as AnalysisView['roleCoverage'];
    const followUp = followUpForCheck(request('role'), view({ roleCoverage: coverage }));
    expect(followUp?.brief.instructions).toContain('Product Manager');
    expect(followUpForCheck(request('role'), view())).toBeNull();
  });

  it('aims Verified rewrites at the same posting or role the check was given', () => {
    expect(followUpForCheck(request('jd', POSTING), view())?.rewrite).toEqual({
      mode: 'jd',
      jobDescription: POSTING.trim(),
    });
    const coverage = { roleLabel: 'Product Manager' } as AnalysisView['roleCoverage'];
    expect(followUpForCheck(request('role'), view({ roleCoverage: coverage }))?.rewrite).toEqual({
      mode: 'role',
      targetRole: 'pm',
    });
    expect(followUpForCheck(request('general'), view())?.rewrite).toEqual({ mode: 'general' });
  });

  it('leads the overall follow-up with numbers when few bullets have one', () => {
    const few = followUpForCheck(request('general'), view({ metricCoveragePercent: 20 }));
    expect(few?.brief.presets).toEqual(['quantify']);
    const many = followUpForCheck(request('general'), view({ metricCoveragePercent: 80 }));
    expect(many?.brief.presets).not.toContain('quantify');
  });
});
