/**
 * Deterministic target-role coverage.
 *
 * No LLM call: this is lexical evidence detection over the same `ResumeCorpus`
 * that lib/jd-match builds, so JD mode and role mode read the resume the same
 * way. Reusing the corpus is the point — it already handles visibility
 * filtering, HTML stripping and section flattening.
 *
 * Why this reports coverage instead of a score: in JD mode there is a real
 * posting to compare against, so a percentage means something. Here there is
 * no posting, only Follio's own description of a role family. Emitting "73%
 * match" from that would dress an application-defined checklist up as an ATS
 * verdict, so this reports which competencies have evidence, which are thin,
 * and which were not found — plus the evidence itself, so the user can check.
 */

import { normalizeToken } from '@/lib/jd-match/tokenize';

import type { ResumeCorpus } from '@/lib/jd-match/types';
import type {
  CompetencyCoverage,
  CompetencyFinding,
  RoleCoverageBand,
  RoleCoverageResult,
  RoleProfile,
} from './types';

/**
 * Signal hits needed before a competency counts as covered rather than partial.
 *
 * Left at two deliberately. Phase 3 checked whether the distinct-signal rule
 * produces systematically wrong verdicts before touching it and found that it
 * does not: the measured errors all came from *which* hits were counted —
 * substring collisions and negated statements — not from how many were needed.
 * Both of those are fixed below. Changing the threshold on top of that would
 * have moved every verdict at once and made the real fix unmeasurable.
 */
const COVERED_THRESHOLD = 2;

/**
 * Words that deny what follows them.
 *
 * Deliberately short and literal. Hedges ("limited", "some", "basic") are NOT
 * here: they weaken a claim rather than deny it, and treating them as denials
 * would silently drop real evidence.
 */
const NEGATION_CUES = new Set([
  'no',
  'not',
  'never',
  'without',
  'nor',
  'neither',
  'lack',
  'lacks',
  'lacked',
  'lacking',
  'zero',
  'cannot',
  'cant',
  'didn',
  'doesn',
  'don',
  'haven',
  'hasn',
  'wasn',
  'isn',
  'aren',
]);

/**
 * How far back a denial reaches. Four words covers "no experience with X" and
 * "never used X" without letting a denial at the start of a long sentence
 * suppress an unrelated skill at the end of it.
 */
const NEGATION_WINDOW = 4;

interface TextToken {
  word: string;
  /** Index of the sentence this token belongs to. Denials never cross one. */
  sentence: number;
}

/** Split into sentences, then into normalized words, keeping sentence identity. */
function tokenizeBySentence(text: string): TextToken[] {
  const tokens: TextToken[] = [];
  const sentences = text.split(/(?<=[.!?])\s+|\n+/);

  sentences.forEach((sentence, index) => {
    for (const word of normalizeToken(sentence).split(' ')) {
      const clean = word.replace(/^\.+|\.+$/g, '');
      if (clean) tokens.push({ word: clean, sentence: index });
    }
  });

  return tokens;
}

/**
 * Whether a resume word is the signal word, allowing only a regular plural.
 *
 * Whole words only: this is what stops "reaction" counting as React and
 * "Javadoc" counting as Java. Plurals are allowed because "services" and
 * "tests" are the same evidence as "service" and "test".
 */
function wordMatches(word: string, signalWord: string): boolean {
  if (word === signalWord) return true;
  if (word === `${signalWord}s` || word === `${signalWord}es`) return true;
  return signalWord.endsWith('y') && word === `${signalWord.slice(0, -1)}ies`;
}

/** Whether a denial sits just before `start`, inside the same sentence. */
function isNegated(tokens: readonly TextToken[], start: number): boolean {
  const sentence = tokens[start]?.sentence;
  for (let back = 1; back <= NEGATION_WINDOW; back += 1) {
    const token = tokens[start - back];
    if (!token || token.sentence !== sentence) return false;
    if (NEGATION_CUES.has(token.word)) return true;
  }
  return false;
}

/**
 * Whether the resume states this signal somewhere, un-denied.
 *
 * A multi-word signal must appear as consecutive words inside one sentence.
 */
function signalOccurs(tokens: readonly TextToken[], signal: string): boolean {
  const words = normalizeToken(signal).split(' ').filter(Boolean);
  if (words.length === 0) return false;

  for (let start = 0; start + words.length <= tokens.length; start += 1) {
    const sentence = tokens[start]?.sentence;
    const run = tokens.slice(start, start + words.length);
    const aligned = run.every(
      (token, offset) => token.sentence === sentence && wordMatches(token.word, words[offset] ?? '')
    );
    if (aligned && !isNegated(tokens, start)) return true;
  }

  return false;
}

const BASIS =
  'Coverage is detected by matching role-profile signal phrases against the text of this ' +
  'resume. It reports where evidence was found, not whether you are qualified, and it is not ' +
  'an ATS score — no job posting or applicant tracking system is involved.';

function bandFromCoverage(covered: number, partial: number, total: number): RoleCoverageBand {
  if (total === 0) return 'limited';
  const weighted = (covered + partial * 0.5) / total;
  if (weighted >= 0.7) return 'broad';
  if (weighted >= 0.35) return 'partial';
  return 'limited';
}

function labelForCoverage(covered: number, total: number): string {
  if (covered === 0) return `No clear evidence found for any of the ${total} competencies.`;
  return `Evidence found for ${covered} of ${total} competencies.`;
}

/**
 * Find which role titles on the resume align with this role family.
 *
 * The resume's title must *contain* a signal title, so "Senior Technical
 * Program Manager" matches the signal "technical program manager". It is one
 * direction only: a resume title shorter than the signal does not match, which
 * is why "Manager" alone is not read as a Technical Program Manager. The
 * resume's own spelling, seniority included, is what gets reported back.
 */
function findMatchingTitles(corpus: ResumeCorpus, role: RoleProfile): string[] {
  const signals = role.signalTitles.map((title) => normalizeToken(title)).filter(Boolean);
  const matches: string[] = [];

  for (const resumeRole of corpus.roles) {
    const norm = normalizeToken(resumeRole);
    if (!norm) continue;
    if (signals.some((signal) => norm.includes(signal))) {
      matches.push(resumeRole);
    }
  }

  // Dedupe, preserving the resume's own spelling.
  return [...new Map(matches.map((title) => [normalizeToken(title), title])).values()];
}

/**
 * Evaluate one resume against one application-defined role profile.
 *
 * `evidence` holds the signal phrases actually present in the resume text, so
 * every "covered" verdict is traceable. Nothing here asserts that an absent
 * signal means absent experience — see `RoleCoverageResult.basis`.
 */
export function evaluateRoleCoverage(corpus: ResumeCorpus, role: RoleProfile): RoleCoverageResult {
  // One token stream per resume, built once for all competencies. Tokens
  // rather than one long string: matching whole words is what keeps "reaction"
  // from counting as React, and sentence identity is what keeps a denial from
  // reaching past its own sentence.
  const tokens = tokenizeBySentence(
    [
      corpus.headline,
      corpus.summary,
      corpus.skills.join(' '),
      corpus.roles.join(' '),
      corpus.bodyText,
    ]
      .filter(Boolean)
      .join('\n')
  );

  const competencies: CompetencyFinding[] = role.competencies.map((competency) => {
    const evidence: string[] = [];

    for (const signal of competency.signals) {
      if (signalOccurs(tokens, signal)) {
        evidence.push(signal);
      }
    }

    const coverage: CompetencyCoverage =
      evidence.length >= COVERED_THRESHOLD
        ? 'covered'
        : evidence.length === 1
          ? 'partial'
          : 'absent';

    return {
      id: competency.id,
      label: competency.label,
      description: competency.description,
      coverage,
      evidence,
    };
  });

  const coveredCount = competencies.filter((c) => c.coverage === 'covered').length;
  const partialCount = competencies.filter((c) => c.coverage === 'partial').length;
  const absentCount = competencies.filter((c) => c.coverage === 'absent').length;
  const total = competencies.length;

  return {
    roleId: role.id,
    roleLabel: role.label,
    roleSummary: role.summary,
    band: bandFromCoverage(coveredCount, partialCount, total),
    label: labelForCoverage(coveredCount, total),
    competencies,
    coveredCount,
    partialCount,
    absentCount,
    totalCompetencies: total,
    matchingTitles: findMatchingTitles(corpus, role),
    provenance: role.provenance,
    basis: BASIS,
  };
}
