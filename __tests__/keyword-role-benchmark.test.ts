/**
 * The keyword and role-classification benchmark, as a regression test.
 *
 * The cases, their inputs and their pre-Phase-3 baselines live in
 * `__tests__/utils/keyword-role-benchmark.ts`. This file only runs them and
 * states what the suite guarantees about them:
 *
 * 1. Every case passes. A case that regresses names itself and prints what it
 *    produced, so the failure is readable without a debugger.
 * 2. No case silently gets easier. The expectations are prose and the
 *    baselines are history; both are asserted to still be there.
 *
 * Deliberately not asserted: a pass rate as a measure of quality. Thirty-two
 * synthetic cases chosen because they were already known to be interesting say
 * nothing about accuracy on real postings, and writing "100%" here would
 * invite exactly that reading.
 */

import { describe, expect, it } from 'vitest';

import { classifyKeywords } from '@/services/agents/resume/jd-tools';
import { matchKeywords, readJobKeywords } from '@/services/ai/evaluate/keywords';

import {
  ADDED_CASES,
  BENCHMARK_CASES,
  ORIGINAL_CASES,
  runBenchmark,
} from './utils/keyword-role-benchmark';

import type { ResumeCorpus } from '@/lib/jd-match/types';

const POSTING =
  'Backend Engineer\n\n' +
  'Requirements:\n' +
  'You will work with Pulumi, Istio, Envoy and Temporal. Experience with Python is expected.';

const RESUME_TEXT = 'Backend work in Python. Ran Istio meshes in production.';

const RESUME_CORPUS: ResumeCorpus = {
  id: 'consistency-resume',
  handle: 'consistency',
  resumeTitle: 'Backend Engineer',
  headline: null,
  summary: null,
  skills: ['Python'],
  roles: [],
  companies: [],
  bodyText: 'Ran Istio meshes in production.',
};

describe('keyword and role benchmark', () => {
  describe('the eighteen cases carried over from the Phase 2C audit', () => {
    for (const benchmarkCase of ORIGINAL_CASES) {
      it(`${benchmarkCase.id}: ${benchmarkCase.expectation}`, () => {
        const outcome = benchmarkCase.evaluate();
        expect(outcome.ok, `${benchmarkCase.id} produced: ${outcome.actual}`).toBe(true);
      });
    }
  });

  describe('positive cases and negative controls added in Phase 3', () => {
    for (const benchmarkCase of ADDED_CASES) {
      it(`${benchmarkCase.id}: ${benchmarkCase.expectation}`, () => {
        const outcome = benchmarkCase.evaluate();
        expect(outcome.ok, `${benchmarkCase.id} produced: ${outcome.actual}`).toBe(true);
      });
    }
  });

  /**
   * The dashboard reads a posting through `matchKeywords`; a connected
   * assistant reads the same posting through `classifyKeywords`, which
   * `find_missing_keywords` calls on behalf of `analyze_resume`. Both now go
   * through one extractor, so the two surfaces cannot disagree about what a
   * posting asks for. Before Phase 3 they used different readers and did.
   */
  describe('the dashboard and a connected assistant read one posting the same way', () => {
    it('detects the same job keywords on both paths', () => {
      const web = matchKeywords(RESUME_TEXT, POSTING);
      const agent = classifyKeywords(RESUME_CORPUS, POSTING);

      const fromWeb = [...web.presentOnResume, ...web.missingFromResume].sort();
      const fromAgent = [
        ...agent.matchedInSkills,
        ...agent.presentButNotListedAsSkill,
        ...agent.absentFromResume,
      ].sort();

      expect(fromAgent).toEqual(fromWeb);
      expect(fromWeb).toEqual(
        readJobKeywords(POSTING)
          .map((keyword) => keyword.label)
          .sort()
      );
    });

    it('agrees on which of them the resume is missing', () => {
      const web = matchKeywords(RESUME_TEXT, POSTING);
      const agent = classifyKeywords(RESUME_CORPUS, POSTING);

      expect([...agent.absentFromResume].sort()).toEqual([...web.missingFromResume].sort());
      expect(web.missingFromResume).toContain('Pulumi');
      expect(web.missingFromResume).toContain('Envoy');
      expect(web.presentOnResume).toContain('Istio');
    });

    it('splits the present keywords the way only the agent path can', () => {
      const agent = classifyKeywords(RESUME_CORPUS, POSTING);

      // The extra distinction the agent path exists to make: Python is listed
      // as a skill, Istio is only written in a bullet.
      expect(agent.matchedInSkills).toContain('Python');
      expect(agent.presentButNotListedAsSkill).toContain('Istio');
    });
  });

  describe('the harness itself', () => {
    it('runs every case and reports an outcome for each', () => {
      const rows = runBenchmark();

      expect(rows).toHaveLength(BENCHMARK_CASES.length);
      for (const row of rows) {
        expect(typeof row.ok, row.id).toBe('boolean');
        expect(row.actual.length, `${row.id} reported nothing`).toBeGreaterThan(0);
      }
    });

    it('gives every case a unique id and a stated expectation', () => {
      const ids = BENCHMARK_CASES.map((item) => item.id);

      expect(new Set(ids).size).toBe(ids.length);
      for (const item of BENCHMARK_CASES) {
        expect(item.expectation.length, `${item.id} states no expectation`).toBeGreaterThan(30);
        expect(Object.keys(item.inputs).length, `${item.id} records no inputs`).toBeGreaterThan(0);
      }
    });

    it('keeps the recorded pre-Phase-3 baseline: nine of the original eighteen passed', () => {
      // History, not a target. Nine, not the eleven the Phase 2C audit
      // reported: two of its verdicts did not survive being rebuilt as code,
      // and each of those cases carries the reason in `reproduction`.
      const passed = ORIGINAL_CASES.filter((item) => item.baseline === 'pass');

      expect(ORIGINAL_CASES).toHaveLength(18);
      expect(passed).toHaveLength(9);
      for (const item of ORIGINAL_CASES.filter((candidate) => candidate.reproduction)) {
        expect(item.reproduction?.length, `${item.id}`).toBeGreaterThan(30);
      }
    });

    it('covers every area the audit found a defect in', () => {
      const areas = new Set(BENCHMARK_CASES.map((item) => item.area));

      expect([...areas].sort()).toEqual([
        'competency-matching',
        'coverage-scoring',
        'keyword-extraction',
        'keyword-matching',
        'role-resolution',
      ]);
    });
  });
});
