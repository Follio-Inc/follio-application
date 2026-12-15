/**
 * The permanent keyword and role-classification benchmark.
 *
 * WHY THIS FILE EXISTS. The Phase 2C audit ran an eighteen-case synthetic
 * benchmark from a throwaway script and reported "11 pass / 7 fail". The
 * script was never committed, so the figure could not be re-derived, and two
 * of its verdicts turned out to be wrong when the cases were rebuilt here (see
 * `reproduction` on K3 and K10). That is the whole argument for a committed
 * harness: an audit nobody can re-run is a claim, not a measurement.
 *
 * RULES FOR THIS FILE.
 * - `expectation` states what correct behaviour is, in words, independent of
 *   how the code currently works. It is NOT edited to make a case pass.
 * - `baseline` records how the code behaved at commit 5567ea8, before Phase 3,
 *   measured by running this harness. It is a historical fact, never updated.
 * - A case is written against the public API a caller really uses, so a pass
 *   here means a user-visible behaviour is right, not that a helper is.
 *
 * Nothing here calls a model: every case is deterministic, so this is a
 * regression harness, not an evaluation of model output.
 */

import { evaluateRoleCoverage } from '@/lib/role-profiles/evaluate';
import { ROLE_PROFILES, resolveRoleProfile } from '@/lib/role-profiles/profiles';
import { classifyKeywords } from '@/services/agents/resume/jd-tools';
import {
  hasTerm,
  indexText,
  matchKeywords,
  readJobKeywords,
  termForms,
} from '@/services/ai/evaluate/keywords';

import type { ResumeCorpus } from '@/lib/jd-match/types';

export type BenchmarkArea =
  | 'keyword-extraction'
  | 'keyword-matching'
  | 'coverage-scoring'
  | 'role-resolution'
  | 'competency-matching';

export interface CaseOutcome {
  ok: boolean;
  /** What the code actually produced, short enough to read in a report. */
  actual: string;
}

export interface BenchmarkCase {
  id: string;
  area: BenchmarkArea;
  /** The inputs, verbatim, so a report can quote them. */
  inputs: Record<string, string>;
  /** What correct behaviour is. Never edited to make a case pass. */
  expectation: string;
  /** Measured behaviour at 5567ea8, before Phase 3. Historical; never edited. */
  baseline: 'pass' | 'fail';
  /**
   * Set only where this case's `baseline` contradicts the Phase 2C audit's
   * reported verdict, with the reason the audit was wrong.
   */
  reproduction?: string;
  evaluate: () => CaseOutcome;
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

function corpus(parts: Partial<ResumeCorpus>): ResumeCorpus {
  return {
    id: 'bench-resume',
    handle: 'bench',
    resumeTitle: 'Benchmark resume',
    headline: null,
    summary: null,
    skills: [],
    roles: [],
    companies: [],
    bodyText: '',
    ...parts,
  };
}

/** Nine technologies that no shipped lexicon in this repository contains. */
const OOV_TECHNOLOGIES = [
  'Pulumi',
  'Istio',
  'Envoy',
  'Flink',
  'Temporal',
  'Vault',
  'Consul',
  'Cilium',
  'Nomad',
] as const;

/**
 * A posting that states its own title twice, the way real postings do: once
 * in the heading and once in the opening blurb. That repetition is what the
 * repeated-word rule keys on.
 */
const TITLE_POSTING =
  'Senior Platform Engineer — Northwind Traders Limited\n' +
  'About the role\n' +
  'We run a multi-region platform and are hiring a senior engineer to own it.\n' +
  'Required qualifications\n' +
  '- Production experience with Kubernetes, Terraform and Istio.';

/** The same words, this time inside technical phrases the lexicon knows. */
const TITLE_PHRASE_POSTING =
  'We are hiring.\n' +
  'Required qualifications\n' +
  '- Software engineering fundamentals and data engineering experience.\n' +
  '- Google Cloud Platform in production.\n' +
  '- You will partner with a product manager.\n' +
  'Our software engineering team ships daily on Google Cloud Platform, and the ' +
  'product manager owns the roadmap for data engineering.';

const OOV_POSTING =
  'Platform Engineer\n\n' +
  'Requirements:\n' +
  'You will work with Pulumi, Istio, Envoy, Flink, Temporal, Vault, Consul, Cilium and Nomad ' +
  'every day. Experience with Kubernetes and Terraform is expected.\n\n' +
  'Preferred qualifications:\n' +
  'Familiarity with Grafana.';

/**
 * A posting naming many technologies against a resume naming only the two the
 * shipped lexicon knows. The point of the case is the denominator.
 */
const WIDE_POSTING =
  'Senior Platform Engineer\n\n' +
  'Requirements:\n' +
  'Pulumi, Istio, Envoy, Flink, Temporal, Vault, Consul, Cilium, Nomad, Linkerd, Thanos, ' +
  'Cortex, Loki, Tempo, Jaeger, Zipkin, Fluentd, Vector, Benthos and Keda in production. ' +
  'You will also use Python and Kubernetes.';

const WIDE_RESUME = 'Platform work in Python on Kubernetes clusters.';

/** Capitalized words that are emphatically not technical skills. */
const CAPITALS_POSTING =
  'About Acme Corporation\n\n' +
  'Our Engineering Team in San Francisco ships every Monday. We partner with Northwind Traders ' +
  'and Contoso Limited across North America. Interviews run in January and February.\n\n' +
  'Requirements:\n' +
  'Experience with Python and Kubernetes.';

const REACTION_TEXT =
  'Studied the chemical reaction kinetics of industrial catalysts. Published reaction ' +
  'pathway models and reaction rate tables.';

const PUNCTUATED_POSTING =
  'Daily work in C++, C#, .NET, Node.js, CI/CD and REST APIs. Go is a plus.';

// ---------------------------------------------------------------------------
// Helpers used by the cases
// ---------------------------------------------------------------------------

function labels(values: readonly { label: string }[]): string[] {
  return values.map((value) => value.label);
}

function found(haystack: readonly string[], needle: string): boolean {
  return haystack.some((value) => value.toLowerCase().includes(needle.toLowerCase()));
}

function competency(result: ReturnType<typeof evaluateRoleCoverage>, id: string) {
  return result.competencies.find((item) => item.id === id);
}

/** Every competency the evaluator found any evidence for, with that evidence. */
function evidenced(result: ReturnType<typeof evaluateRoleCoverage>): string[] {
  return result.competencies
    .filter((item) => item.evidence.length > 0)
    .map((item) => `${item.id}:[${item.evidence.join('|')}]`);
}

/** Every evidence phrase on a result, lower-cased. */
function allEvidence(result: ReturnType<typeof evaluateRoleCoverage>): string[] {
  return result.competencies.flatMap((item) => item.evidence.map((phrase) => phrase.toLowerCase()));
}

// ---------------------------------------------------------------------------
// The eighteen original cases, rebuilt
// ---------------------------------------------------------------------------

export const ORIGINAL_CASES: BenchmarkCase[] = [
  {
    id: 'K1',
    area: 'keyword-matching',
    inputs: { resume: 'Built microservice architectures for payments.', term: 'microservices' },
    expectation:
      'A posting asking for "microservices" is satisfied by a resume written in the singular.',
    baseline: 'pass',
    evaluate: () => {
      const ok = hasTerm(
        indexText('Built microservice architectures for payments.'),
        termForms('microservices')
      );
      return { ok, actual: `hasTerm=${ok} forms=${termForms('microservices').join(',')}` };
    },
  },
  {
    id: 'K2',
    area: 'keyword-matching',
    inputs: { resume: 'Designed REST API endpoints.', job: 'You will build REST APIs.' },
    expectation: '"REST APIs" in a posting is matched by "REST API" on a resume.',
    baseline: 'pass',
    evaluate: () => {
      const match = matchKeywords('Designed REST API endpoints.', 'You will build REST APIs.');
      const ok = match.missingFromResume.length === 0 && match.presentOnResume.length > 0;
      return {
        ok,
        actual: `present=${match.presentOnResume.join(',')} missing=${match.missingFromResume.join(',') || '(none)'}`,
      };
    },
  },
  {
    id: 'K3',
    area: 'keyword-matching',
    inputs: { resume: 'Wrote services in Golang.', job: 'Go experience required.' },
    expectation: 'A posting asking for "Go" is satisfied by a resume that says "Golang".',
    baseline: 'fail',
    reproduction:
      'The Phase 2C audit reported this as passing. It does not pass and did not: "go" is in no ' +
      'alias group and is not a lexicon term, so the posting yields no keyword at all.',
    evaluate: () => {
      const match = matchKeywords('Wrote services in Golang.', 'Go experience required.');
      const ok = found(match.presentOnResume, 'go');
      return {
        ok,
        actual: `jobKeywords=${labels(readJobKeywords('Go experience required.')).join(',') || '(none)'} present=${match.presentOnResume.join(',') || '(none)'}`,
      };
    },
  },
  {
    id: 'K4',
    area: 'keyword-matching',
    inputs: { resume: 'Owned continuous integration pipelines.', job: 'CI/CD ownership.' },
    expectation: '"CI/CD" and "continuous integration" are one keyword.',
    baseline: 'pass',
    evaluate: () => {
      const match = matchKeywords('Owned continuous integration pipelines.', 'CI/CD ownership.');
      const ok = match.missingFromResume.length === 0 && match.presentOnResume.length > 0;
      return {
        ok,
        actual: `present=${match.presentOnResume.join(',')} missing=${match.missingFromResume.join(',') || '(none)'}`,
      };
    },
  },
  {
    id: 'K5',
    area: 'keyword-matching',
    inputs: { resume: 'Ran k8s in production.', job: 'Kubernetes clusters.' },
    expectation: '"k8s" and "Kubernetes" are one keyword.',
    baseline: 'pass',
    evaluate: () => {
      const match = matchKeywords('Ran k8s in production.', 'Kubernetes clusters.');
      const ok = found(match.presentOnResume, 'kubernetes') && match.missingFromResume.length === 0;
      return {
        ok,
        actual: `present=${match.presentOnResume.join(',')} missing=${match.missingFromResume.join(',') || '(none)'}`,
      };
    },
  },
  {
    id: 'K6',
    area: 'keyword-extraction',
    inputs: { job: 'React and React.js and ReactJS and react, plus Node and Node.js.' },
    expectation: 'Written variants of one technology collapse to a single keyword id.',
    baseline: 'pass',
    evaluate: () => {
      const ids = readJobKeywords(
        'React and React.js and ReactJS and react, plus Node and Node.js.'
      ).map((keyword) => keyword.id);
      const ok = new Set(ids).size === ids.length;
      return { ok, actual: `ids=${ids.join(',')}` };
    },
  },
  {
    id: 'K7',
    area: 'coverage-scoring',
    inputs: { resume: WIDE_RESUME, job: WIDE_POSTING },
    expectation:
      'A resume naming two of the twenty-two technologies a posting asks for is not reported as ' +
      '100% covered.',
    baseline: 'fail',
    evaluate: () => {
      const match = matchKeywords(WIDE_RESUME, WIDE_POSTING);
      const detected = match.presentOnResume.length + match.missingFromResume.length;
      const ok = match.jobCoverage !== null && match.jobCoverage < 100;
      return {
        ok,
        actual: `jobCoverage=${match.jobCoverage} detected=${detected} present=${match.presentOnResume.join(',')}`,
      };
    },
  },
  {
    id: 'K8',
    area: 'keyword-extraction',
    inputs: { job: OOV_POSTING },
    expectation:
      'Technologies a posting names plainly are detected even when no shipped word list ' +
      'contains them. At least seven of the nine named here must be found.',
    baseline: 'fail',
    evaluate: () => {
      const detected = labels(readJobKeywords(OOV_POSTING));
      const hits = OOV_TECHNOLOGIES.filter((term) => found(detected, term));
      return {
        ok: hits.length >= 7,
        actual: `found ${hits.length}/9: ${hits.join(',') || '(none)'}`,
      };
    },
  },
  {
    id: 'K9',
    area: 'keyword-extraction',
    inputs: { job: 'Deep sql and aws and etl work, with python and graphql.' },
    expectation: 'A posting that lowercases its technologies still yields those keywords.',
    baseline: 'pass',
    evaluate: () => {
      const detected = labels(
        readJobKeywords('Deep sql and aws and etl work, with python and graphql.')
      );
      const missing = ['sql', 'aws', 'etl', 'python', 'graphql'].filter(
        (term) => !found(detected, term)
      );
      return {
        ok: missing.length === 0,
        actual: `detected=${detected.join(',')} missing=${missing.join(',') || '(none)'}`,
      };
    },
  },
  {
    id: 'K10',
    area: 'keyword-extraction',
    inputs: { job: 'Coordinate over MS Teams with the team.' },
    expectation:
      '"MS" in "MS Teams" is a product name, not a Master of Science, and must not be reported ' +
      'as a degree keyword.',
    baseline: 'fail',
    reproduction:
      'The Phase 2C audit reported this as passing. It does not: the degree rule fires on any ' +
      'upper-case "MS", so the posting yields the keyword id "masters".',
    evaluate: () => {
      const detected = readJobKeywords('Coordinate over MS Teams with the team.');
      const ok = !detected.some((keyword) => keyword.id === 'masters');
      return {
        ok,
        actual: `keywords=${detected.map((k) => `${k.id}/${k.label}`).join(',') || '(none)'}`,
      };
    },
  },
  {
    id: 'R1',
    area: 'role-resolution',
    inputs: { role: 'Senior Software Engineer' },
    expectation: 'A seniority prefix does not stop a supported role from resolving.',
    baseline: 'fail',
    evaluate: () => {
      const id = resolveRoleProfile('Senior Software Engineer')?.id ?? null;
      return { ok: id === 'software-engineer', actual: `resolved=${id}` };
    },
  },
  {
    id: 'R2',
    area: 'role-resolution',
    inputs: { role: 'software engineer / SWE' },
    expectation: 'The plain label and its alias both resolve.',
    baseline: 'pass',
    evaluate: () => {
      const plain = resolveRoleProfile('software engineer')?.id ?? null;
      const alias = resolveRoleProfile('SWE')?.id ?? null;
      return {
        ok: plain === 'software-engineer' && alias === 'software-engineer',
        actual: `plain=${plain} alias=${alias}`,
      };
    },
  },
  {
    id: 'R3',
    area: 'role-resolution',
    inputs: { role: 'Software Engineer II' },
    expectation: 'A level suffix does not stop a supported role from resolving.',
    baseline: 'fail',
    evaluate: () => {
      const id = resolveRoleProfile('Software Engineer II')?.id ?? null;
      return { ok: id === 'software-engineer', actual: `resolved=${id}` };
    },
  },
  {
    id: 'R4',
    area: 'role-resolution',
    inputs: { role: 'Staff Software Engineer' },
    expectation: 'A staff or principal prefix does not stop a supported role from resolving.',
    baseline: 'fail',
    evaluate: () => {
      const id = resolveRoleProfile('Staff Software Engineer')?.id ?? null;
      return { ok: id === 'software-engineer', actual: `resolved=${id}` };
    },
  },
  {
    id: 'R5',
    area: 'role-resolution',
    inputs: { role: 'chief vibes officer' },
    expectation:
      'An unsupported role resolves to null rather than being bent into the nearest supported ' +
      'one. Guessing here would silently analyse the wrong role.',
    baseline: 'pass',
    evaluate: () => {
      const id = resolveRoleProfile('chief vibes officer')?.id ?? null;
      return { ok: id === null, actual: `resolved=${id}` };
    },
  },
  {
    id: 'C1',
    area: 'competency-matching',
    inputs: { resume: 'I have no risk experience whatsoever.', role: 'technical-program-manager' },
    expectation: 'A denied skill is not counted as evidence for the competency it denies.',
    baseline: 'fail',
    evaluate: () => {
      const result = evaluateRoleCoverage(
        corpus({ bodyText: 'I have no risk experience whatsoever.' }),
        ROLE_PROFILES['technical-program-manager']
      );
      const finding = competency(result, 'risk-dependency');
      return {
        ok: (finding?.evidence.length ?? 0) === 0,
        actual: `risk-dependency coverage=${finding?.coverage} evidence=[${finding?.evidence.join('|')}]`,
      };
    },
  },
  {
    id: 'C2',
    area: 'competency-matching',
    inputs: { resume: REACTION_TEXT, role: 'software-engineer' },
    expectation:
      'A competency signal matches whole words only: "reaction" is not evidence of React.',
    baseline: 'fail',
    evaluate: () => {
      const result = evaluateRoleCoverage(
        corpus({ bodyText: REACTION_TEXT }),
        ROLE_PROFILES['software-engineer']
      );
      const hits = evidenced(result);
      return { ok: hits.length === 0, actual: hits.join(' ') || '(no evidence)' };
    },
  },
  {
    id: 'C3',
    area: 'competency-matching',
    inputs: {
      resume: 'Built React and Node services with Jest tests and Terraform on AWS.',
      role: 'software-engineer',
    },
    expectation: 'Genuine evidence is still found after any false-positive fix.',
    baseline: 'pass',
    evaluate: () => {
      const result = evaluateRoleCoverage(
        corpus({ bodyText: 'Built React and Node services with Jest tests and Terraform on AWS.' }),
        ROLE_PROFILES['software-engineer']
      );
      const hits = evidenced(result);
      return { ok: hits.length >= 2, actual: hits.join(' ') || '(no evidence)' };
    },
  },
];

// ---------------------------------------------------------------------------
// Cases added in Phase 3: positive cases and difficult negative controls
// ---------------------------------------------------------------------------

export const ADDED_CASES: BenchmarkCase[] = [
  {
    id: 'N1',
    area: 'keyword-extraction',
    inputs: { job: CAPITALS_POSTING },
    expectation:
      'Company names, places, weekdays and months are capitalized but are not technical skills ' +
      'and must not be extracted as keywords.',
    baseline: 'pass',
    reproduction:
      'Passes at the baseline for the wrong reason: the pre-Phase-3 extractor detects almost ' +
      'nothing outside its word list, so it cannot produce these false positives either. The ' +
      'case exists to keep that true once extraction is widened.',
    evaluate: () => {
      const detected = labels(readJobKeywords(CAPITALS_POSTING));
      const wrong = [
        'Acme',
        'Northwind',
        'Contoso',
        'Francisco',
        'Monday',
        'January',
        'February',
      ].filter((term) => found(detected, term));
      return {
        ok: wrong.length === 0,
        actual: `wrong=${wrong.join(',') || '(none)'} all=${detected.join(',')}`,
      };
    },
  },
  {
    id: 'N2',
    area: 'keyword-extraction',
    inputs: { job: CAPITALS_POSTING },
    expectation:
      'Rejecting capitalized noise must not also reject the real technologies in the same ' +
      'posting.',
    baseline: 'pass',
    evaluate: () => {
      const detected = labels(readJobKeywords(CAPITALS_POSTING));
      const missing = ['Python', 'Kubernetes'].filter((term) => !found(detected, term));
      return {
        ok: missing.length === 0,
        actual: `missing=${missing.join(',') || '(none)'} all=${detected.join(',')}`,
      };
    },
  },
  {
    id: 'N3',
    area: 'keyword-extraction',
    inputs: { job: PUNCTUATED_POSTING },
    expectation:
      'Punctuation-bearing technology names survive extraction intact: C++, C#, .NET, Node.js ' +
      'and CI/CD.',
    baseline: 'pass',
    evaluate: () => {
      const detected = labels(readJobKeywords(PUNCTUATED_POSTING));
      const missing = ['C++', 'C#', '.NET', 'Node.js', 'CI/CD'].filter(
        (term) => !detected.some((label) => label.toLowerCase() === term.toLowerCase())
      );
      return {
        ok: missing.length === 0,
        actual: `missing=${missing.join(',') || '(none)'} all=${detected.join(',')}`,
      };
    },
  },
  {
    id: 'N4',
    area: 'coverage-scoring',
    inputs: { resume: WIDE_RESUME, job: WIDE_POSTING },
    expectation:
      'The denominator behind the coverage percentage is reported, so a percentage computed over ' +
      'a handful of detected keywords cannot read as a verdict on the whole posting.',
    baseline: 'fail',
    evaluate: () => {
      const match: Record<string, unknown> = { ...matchKeywords(WIDE_RESUME, WIDE_POSTING) };
      const detected = match.detectedJobKeywords;
      const basis = match.basis;
      return {
        ok: typeof detected === 'number' && detected > 0 && typeof basis === 'string',
        actual: `detectedJobKeywords=${String(detected)} basis=${basis ? 'present' : 'absent'}`,
      };
    },
  },
  {
    id: 'N5',
    area: 'keyword-extraction',
    inputs: { job: OOV_POSTING },
    expectation:
      'A posting that separates required from preferred qualifications has that distinction ' +
      'carried on its keywords: Grafana is preferred here, Istio is required.',
    baseline: 'fail',
    evaluate: () => {
      const detected = readJobKeywords(OOV_POSTING) as Array<{
        label: string;
        importance?: string;
      }>;
      const grafana = detected.find((keyword) => keyword.label.toLowerCase() === 'grafana');
      const istio = detected.find((keyword) => keyword.label.toLowerCase() === 'istio');
      return {
        ok: grafana?.importance === 'preferred' && istio?.importance === 'required',
        actual: `grafana=${grafana?.importance ?? '(absent)'} istio=${istio?.importance ?? '(absent)'}`,
      };
    },
  },
  {
    id: 'N6',
    area: 'competency-matching',
    inputs: {
      resume: 'Owned API design, Jira hygiene, KPI reviews and OKR planning.',
      role: 'technical-program-manager',
    },
    expectation:
      'Short signals (api, jira, kpi, okr) still match as whole words after boundary matching is ' +
      'introduced.',
    baseline: 'pass',
    evaluate: () => {
      const result = evaluateRoleCoverage(
        corpus({ bodyText: 'Owned API design, Jira hygiene, KPI reviews and OKR planning.' }),
        ROLE_PROFILES['technical-program-manager']
      );
      const all = allEvidence(result);
      const missing = ['jira', 'kpi', 'okr'].filter((signal) => !all.includes(signal));
      return {
        ok: missing.length === 0,
        actual: `evidence=${all.join(',')} missing=${missing.join(',') || '(none)'}`,
      };
    },
  },
  {
    id: 'N7',
    area: 'competency-matching',
    inputs: {
      resume: 'Wrote Javadoc for the Nodejs rewrite and tested the Awslambda adapter.',
      role: 'software-engineer',
    },
    expectation:
      'Short signals do not match inside longer words: java in Javadoc, node in Nodejs and aws ' +
      'in Awslambda are not evidence.',
    baseline: 'fail',
    evaluate: () => {
      const result = evaluateRoleCoverage(
        corpus({
          bodyText: 'Wrote Javadoc for the Nodejs rewrite and tested the Awslambda adapter.',
        }),
        ROLE_PROFILES['software-engineer']
      );
      const all = allEvidence(result);
      const wrong = ['java', 'node', 'aws'].filter((signal) => all.includes(signal));
      return {
        ok: wrong.length === 0,
        actual: `evidence=${all.join(',') || '(none)'} wrong=${wrong.join(',') || '(none)'}`,
      };
    },
  },
  {
    id: 'N8',
    area: 'role-resolution',
    inputs: {
      role: 'Junior Software Engineer / Principal Software Engineer / Senior Data Scientist',
    },
    expectation: 'Junior, Principal and Senior variants all resolve to their base role.',
    baseline: 'fail',
    evaluate: () => {
      const junior = resolveRoleProfile('Junior Software Engineer')?.id ?? null;
      const principal = resolveRoleProfile('Principal Software Engineer')?.id ?? null;
      const senior = resolveRoleProfile('Senior Data Scientist')?.id ?? null;
      return {
        ok:
          junior === 'software-engineer' &&
          principal === 'software-engineer' &&
          senior === 'data-scientist',
        actual: `junior=${junior} principal=${principal} senior=${senior}`,
      };
    },
  },
  {
    id: 'N9',
    area: 'role-resolution',
    inputs: { role: 'Senior Veterinary Surgeon / Staff Attorney / Principal Dancer' },
    expectation:
      'Stripping seniority must not turn an unrelated occupation into a supported role. These ' +
      'stay null.',
    baseline: 'pass',
    evaluate: () => {
      const ids = ['Senior Veterinary Surgeon', 'Staff Attorney', 'Principal Dancer'].map(
        (title) => resolveRoleProfile(title)?.id ?? null
      );
      return { ok: ids.every((id) => id === null), actual: `resolved=${ids.join(',')}` };
    },
  },
  {
    id: 'N10',
    area: 'role-resolution',
    inputs: { role: 'Engineering Manager / Data Engineer' },
    expectation:
      'Occupations that merely share a word with a supported role are not collapsed into it. An ' +
      'Engineering Manager is not a Software Engineer and a Data Engineer is not a Data Scientist.',
    baseline: 'pass',
    evaluate: () => {
      const ids = ['Engineering Manager', 'Data Engineer'].map(
        (title) => resolveRoleProfile(title)?.id ?? null
      );
      return { ok: ids.every((id) => id === null), actual: `resolved=${ids.join(',')}` };
    },
  },
  {
    id: 'N11',
    area: 'competency-matching',
    inputs: {
      resume: 'No experience with Java. Never used AWS. Limited risk ownership.',
      role: 'software-engineer',
    },
    expectation:
      'Negation is read conservatively across its own clause only: "No experience with Java" and ' +
      '"Never used AWS" are not evidence.',
    baseline: 'fail',
    evaluate: () => {
      const result = evaluateRoleCoverage(
        corpus({ bodyText: 'No experience with Java. Never used AWS. Limited risk ownership.' }),
        ROLE_PROFILES['software-engineer']
      );
      const all = allEvidence(result);
      const wrong = ['java', 'aws'].filter((signal) => all.includes(signal));
      return {
        ok: wrong.length === 0,
        actual: `evidence=${all.join(',') || '(none)'} wrong=${wrong.join(',') || '(none)'}`,
      };
    },
  },
  {
    id: 'N12',
    area: 'competency-matching',
    inputs: {
      resume: 'Shipped Java services. Ran AWS migrations. No weekend on-call.',
      role: 'software-engineer',
    },
    expectation:
      'A negation elsewhere in the resume does not suppress unrelated evidence in other ' +
      'sentences.',
    baseline: 'pass',
    evaluate: () => {
      const result = evaluateRoleCoverage(
        corpus({ bodyText: 'Shipped Java services. Ran AWS migrations. No weekend on-call.' }),
        ROLE_PROFILES['software-engineer']
      );
      const all = allEvidence(result);
      const missing = ['java', 'aws'].filter((signal) => !all.includes(signal));
      return {
        ok: missing.length === 0,
        actual: `evidence=${all.join(',') || '(none)'} missing=${missing.join(',') || '(none)'}`,
      };
    },
  },
  {
    id: 'N13',
    area: 'keyword-extraction',
    inputs: { job: 'Partner with Acme Corporation in San Francisco.', resumeSkills: '(none)' },
    expectation:
      'The agent-facing keyword split does not report sentence-final ordinary words as ' +
      'job-description keywords the resume is missing.',
    baseline: 'fail',
    evaluate: () => {
      const groups = classifyKeywords(
        corpus({}),
        'Partner with Acme Corporation in San Francisco.'
      );
      const all = [
        ...groups.matchedInSkills,
        ...groups.presentButNotListedAsSkill,
        ...groups.absentFromResume,
      ];
      const wrong = all.filter((term) => /francisco|corporation|partner/i.test(term));
      return {
        ok: wrong.length === 0,
        actual: `groups=${all.join(',') || '(none)'} wrong=${wrong.join(',') || '(none)'}`,
      };
    },
  },
  {
    id: 'N14',
    area: 'keyword-extraction',
    inputs: { job: OOV_POSTING, resumeSkills: 'Kubernetes' },
    expectation:
      'The agent-facing keyword split sees the same out-of-vocabulary technologies the web path ' +
      'sees, so an assistant and the dashboard do not disagree about what is missing.',
    baseline: 'fail',
    evaluate: () => {
      const groups = classifyKeywords(
        corpus({ skills: ['Kubernetes'], bodyText: 'Ran Kubernetes clusters.' }),
        OOV_POSTING
      );
      const hits = OOV_TECHNOLOGIES.filter((term) => found(groups.absentFromResume, term));
      return {
        ok: hits.length >= 7,
        actual: `absent found ${hits.length}/9: ${hits.join(',') || '(none)'}`,
      };
    },
  },
  {
    id: 'N15',
    area: 'keyword-extraction',
    inputs: { job: TITLE_POSTING, resumeSkills: '(none)' },
    expectation:
      'The words a job title is built from — seniority and role nouns — are not reported as ' +
      'technical keywords, while the technologies named in the same posting still are.',
    baseline: 'fail',
    reproduction:
      'Measured at 5567ea8: the posting yields Senior, Platform, Engineer alongside ' +
      'Kubernetes and Terraform. A posting states its own title twice — once in the heading, ' +
      'once in the blurb — which is exactly the shape the repeated-word rule looks for, so ' +
      'the reader is told they are missing the keyword “Senior”.',
    evaluate: () => {
      const detected = readJobKeywords(TITLE_POSTING);
      const labels = detected.map((keyword) => keyword.label);
      const titleWords = labels.filter((label) => /^(senior|platform|engineer)$/i.test(label));
      const technologies = ['kubernetes', 'terraform', 'istio'].filter((term) =>
        found(labels, term)
      );
      return {
        ok: titleWords.length === 0 && technologies.length === 3,
        actual:
          `titleWords=${titleWords.join(',') || '(none)'} ` +
          `technologies=${technologies.length}/3 detected=${labels.join(',')}`,
      };
    },
  },
  {
    id: 'N16',
    area: 'keyword-extraction',
    inputs: { job: TITLE_PHRASE_POSTING, resumeSkills: '(none)' },
    expectation:
      'A curated multi-word technical phrase built from job-title words still resolves — ' +
      'suppressing the bare words must not reach the phrase pass.',
    baseline: 'pass',
    reproduction:
      'The negative control for N15. The phrase pass runs first and consumes its tokens, so ' +
      'Google Cloud Platform, software engineering, data engineering and product manager ' +
      'never reach the single-word rules the deny set guards.',
    evaluate: () => {
      const labels = readJobKeywords(TITLE_PHRASE_POSTING).map((keyword) => keyword.label);
      const wanted = [
        'google cloud platform',
        'software engineering',
        'data engineering',
        'product manager',
      ];
      const missing = wanted.filter((phrase) => !found(labels, phrase));
      return {
        ok: missing.length === 0,
        actual: `missing=${missing.join(' | ') || '(none)'} detected=${labels.join(',')}`,
      };
    },
  },
];

export const BENCHMARK_CASES: BenchmarkCase[] = [...ORIGINAL_CASES, ...ADDED_CASES];

export interface BenchmarkRow extends BenchmarkCase, CaseOutcome {}

/** Run every case. Pure: no database, no network, no model. */
export function runBenchmark(cases: BenchmarkCase[] = BENCHMARK_CASES): BenchmarkRow[] {
  return cases.map((item) => ({ ...item, ...item.evaluate() }));
}
