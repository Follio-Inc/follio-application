/**
 * Transitive change impact (Drift intelligence, step 2).
 *
 * Before this, `analyzeLatestChange()` answered one question: *which features
 * declare a `codeLocations` prefix that covers a changed path?* That is a
 * string comparison, so a change to a shared utility reported only the feature
 * that owns the utility — never the twenty features that import it.
 *
 * The transitive pass walks the **existing** module graph backwards from each
 * changed file and maps what it reaches onto features. These tests drive it
 * over a synthetic repository described entirely in memory via
 * `buildModuleGraph({ files, sources })`, so nothing here depends on the real
 * tree and the assertions do not move when the repository does.
 *
 * What the tests pin, beyond "it finds things":
 *
 * - **Direct attribution is untouched.** A feature a changed path matched is
 *   reported exactly as before, and never also as transitive.
 * - **Evidence is deterministic** — the same chain, every run.
 * - **The answer says where it is incomplete** rather than presenting partial
 *   impact as total.
 * - **No symbol-level claim.** A barrel re-export reaches every importer of
 *   the barrel, and the module says so rather than pretending to know better.
 */

import { readFileSync } from 'node:fs';
import path from 'node:path';

import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import type { PlatformFeature } from '@/_admin-panel/platform/coverage-map';
import { analyzeLatestChange } from '@/_admin-panel/platform/drift';
import type { ChangeAnalysis, GitResult } from '@/_admin-panel/platform/drift';
import { buildModuleGraph } from '@/_admin-panel/platform/scan';
import { DriftChangePanel } from '@/_admin-panel/platform/ui/drift-change-panel';

// ============================================================================
// A synthetic repository
// ============================================================================

/**
 * Shapes every case below needs, in one tree:
 *
 * ```
 *   lib/shared/format.ts      ← shared utility, imported by two chains
 *     ├── lib/resume/parse.ts ── services/resume.service.ts ── app/resume/page.tsx
 *     └── lib/cover/build.ts
 *
 *   lib/barrel/impl.ts ── lib/barrel/index.ts (re-export) ── services/uses-barrel.ts
 *
 *   lib/cycle/a.ts ⇄ lib/cycle/b.ts          ← a genuine import cycle
 *
 *   lib/lonely.ts                            ← nothing imports it
 * ```
 */
const SOURCES: Record<string, string> = {
  'lib/shared/format.ts': 'export const format = (value: string) => value.trim();\n',
  'lib/resume/parse.ts':
    "import { format } from '../shared/format';\nexport const parse = (v: string) => format(v);\n",
  'services/resume.service.ts':
    "import { parse } from '../lib/resume/parse';\nexport const load = (v: string) => parse(v);\n",
  'app/resume/page.tsx':
    "import { load } from '../../services/resume.service';\nexport default function Page() { return load('x'); }\n",
  'lib/cover/build.ts':
    "import { format } from '../shared/format';\nexport const build = (v: string) => format(v);\n",
  'lib/barrel/impl.ts': 'export const impl = 1;\nexport const other = 2;\n',
  'lib/barrel/index.ts': "export { impl, other } from './impl';\n",
  'services/uses-barrel.ts': "import { impl } from '../lib/barrel';\nexport const used = impl;\n",
  'lib/cycle/a.ts': "import { b } from './b';\nexport const a = b;\n",
  'lib/cycle/b.ts': "import { a } from './a';\nexport const b = a;\n",
  'lib/lonely.ts': 'export const lonely = 1;\n',
};

const GRAPH = buildModuleGraph({ files: Object.keys(SOURCES), sources: SOURCES });

/** A minimal feature, so a test states only the fields it depends on. */
function feature(overrides: Partial<PlatformFeature> & { id: string }): PlatformFeature {
  return {
    name: overrides.id,
    userDescription: 'x',
    codeLocations: [],
    category: 'Builder',
    status: 'shipped',
    unitTests: [],
    pathways: [],
    ...overrides,
  } as PlatformFeature;
}

const FEATURES: PlatformFeature[] = [
  feature({ id: 'shared', codeLocations: ['lib/shared'], unitTests: ['__tests__/shared.test.ts'] }),
  feature({
    id: 'resume-parse',
    codeLocations: ['lib/resume'],
    unitTests: ['__tests__/parse.test.ts'],
    pathways: ['resume.parse'],
  }),
  feature({
    id: 'resume-service',
    codeLocations: ['services/resume.service.ts'],
    unitTests: ['__tests__/service.test.ts'],
  }),
  feature({
    id: 'resume-page',
    codeLocations: ['app/resume'],
    // Shares a test with `resume-service`, so the union must deduplicate.
    unitTests: ['__tests__/service.test.ts', '__tests__/page.test.ts'],
    pathways: ['resume.parse', 'resume.view'],
  }),
  feature({ id: 'cover', codeLocations: ['lib/cover'], unitTests: ['__tests__/cover.test.ts'] }),
  feature({ id: 'barrel-impl', codeLocations: ['lib/barrel/impl.ts'] }),
  feature({ id: 'barrel-consumer', codeLocations: ['services/uses-barrel.ts'] }),
  feature({ id: 'cycle', codeLocations: ['lib/cycle'] }),
];

// ----------------------------------------------------------------------------

const INSIDE = { status: 0, stdout: 'true\n' };
const LOG_KEY = 'log -1 --no-color --format=%H%x00%h%x00%s HEAD';
const SHOW_KEY = 'show --no-color --name-status --find-renames --format= -z HEAD';
const PARENT_KEY = 'rev-parse --verify -q HEAD^';
const SHA = 'c'.repeat(40);

function fakeGit(nameStatus: string) {
  const responses: Record<string, GitResult> = {
    'rev-parse --is-inside-work-tree': INSIDE,
    [LOG_KEY]: { status: 0, stdout: `${SHA}\u0000ccccccc\u0000feat: x\n` },
    [PARENT_KEY]: { status: 0, stdout: 'parent\n' },
    [SHOW_KEY]: { status: 0, stdout: nameStatus },
  };
  return (args: string[]): GitResult => responses[args.join(' ')] ?? { status: 1, stdout: '' };
}

/** `git show -z` output for a list of `[code, path]` pairs. */
function nameStatus(...entries: [string, ...string[]][]): string {
  return entries.map((entry) => entry.join('\u0000')).join('\u0000') + '\u0000';
}

function analyze(...entries: [string, ...string[]][]): ChangeAnalysis {
  return analyzeLatestChange({
    features: FEATURES,
    graph: GRAPH,
    git: fakeGit(nameStatus(...entries)),
  });
}

const idsOf = (analysis: ChangeAnalysis) => analysis.transitiveFeatures.map((f) => f.id);

// ============================================================================

describe('direct impact is unchanged by the transitive pass', () => {
  it('still attributes a changed file by codeLocations prefix', () => {
    const result = analyze(['M', 'lib/resume/parse.ts']);

    expect(result.features.map((f) => f.id)).toEqual(['resume-parse']);
    expect(result.features[0].matchedPaths).toEqual(['lib/resume/parse.ts']);
    expect(result.features[0].matchedLocations).toEqual(['lib/resume']);
    expect(result.features[0].impact).toBe('direct');
  });

  it('leaves a direct feature with no transitive evidence', () => {
    // The chains explain indirect impact. A direct feature needs none, and
    // filling them in would blur the distinction the two lists exist to draw.
    const result = analyze(['M', 'lib/resume/parse.ts']);

    expect(result.features[0].impactedModules).toEqual([]);
    expect(result.features[0].chains).toEqual([]);
  });

  it('never lists a directly affected feature as transitive as well', () => {
    // `lib/shared/format.ts` is owned by `shared` and imported by `resume-parse`
    // and `cover`. `shared` must appear once, as direct.
    const result = analyze(['M', 'lib/shared/format.ts']);

    expect(result.features.map((f) => f.id)).toEqual(['shared']);
    expect(idsOf(result)).not.toContain('shared');
  });
});

// ============================================================================

describe('indirect impact through the module graph', () => {
  it('finds a single-hop importer', () => {
    const result = analyze(['M', 'services/resume.service.ts']);

    // `app/resume/page.tsx` imports the service directly.
    expect(idsOf(result)).toEqual(['resume-page']);
    const [page] = result.transitiveFeatures;
    expect(page.impact).toBe('transitive');
    expect(page.impactedModules).toEqual(['app/resume/page.tsx']);
    expect(page.chains[0]).toEqual({
      from: 'services/resume.service.ts',
      modules: ['services/resume.service.ts', 'app/resume/page.tsx'],
      hops: 1,
    });
  });

  it('follows the chain multiple hops', () => {
    const result = analyze(['M', 'lib/shared/format.ts']);

    // format → parse → service → page, and format → cover/build.
    expect(idsOf(result)).toEqual(['cover', 'resume-page', 'resume-parse', 'resume-service']);

    const page = result.transitiveFeatures.find((f) => f.id === 'resume-page');
    expect(page?.chains[0]).toEqual({
      from: 'lib/shared/format.ts',
      modules: [
        'lib/shared/format.ts',
        'lib/resume/parse.ts',
        'services/resume.service.ts',
        'app/resume/page.tsx',
      ],
      hops: 3,
    });
  });

  it('reports the shortest chain, not the first one walked', () => {
    const result = analyze(['M', 'lib/shared/format.ts']);
    const parse = result.transitiveFeatures.find((f) => f.id === 'resume-parse');

    expect(parse?.chains[0].hops).toBe(1);
    expect(parse?.chains[0].modules).toEqual(['lib/shared/format.ts', 'lib/resume/parse.ts']);
  });

  it('fans a shared utility out to every dependent feature', () => {
    // The case path-prefix matching could never answer: one changed file,
    // four features that do not own it.
    const result = analyze(['M', 'lib/shared/format.ts']);

    expect(result.summary.affectedFeatures).toBe(1);
    expect(result.summary.transitiveFeatures).toBe(4);
    expect(result.summary.transitiveModules).toBe(4);
  });

  it('reports nothing indirect when nothing imports the change', () => {
    const result = analyze(['M', 'lib/lonely.ts']);

    expect(result.transitiveFeatures).toEqual([]);
    expect(result.summary.transitiveModules).toBe(0);
  });

  it('counts modules reached, not features', () => {
    const result = analyze(['M', 'lib/shared/format.ts']);
    const reached = result.transitiveFeatures.flatMap((f) => f.impactedModules);

    expect(new Set(reached).size).toBe(result.summary.transitiveModules);
  });
});

// ============================================================================

describe('awkward graph shapes', () => {
  it('terminates on a cycle and does not report the change as impacting itself', () => {
    // `a` and `b` import each other. Walking back from `a` reaches `b`, and
    // from `b` reaches `a` — which is the seed, so the walk stops.
    const result = analyze(['M', 'lib/cycle/a.ts']);

    expect(result.features.map((f) => f.id)).toEqual(['cycle']);
    // `cycle` owns both files and is already direct, so nothing is added.
    expect(idsOf(result)).toEqual([]);
  });

  it('reaches the other side of a cycle when the features differ', () => {
    const split = [
      feature({ id: 'cycle-a', codeLocations: ['lib/cycle/a.ts'] }),
      feature({ id: 'cycle-b', codeLocations: ['lib/cycle/b.ts'] }),
    ];
    const result = analyzeLatestChange({
      features: split,
      graph: GRAPH,
      git: fakeGit(nameStatus(['M', 'lib/cycle/a.ts'])),
    });

    expect(result.features.map((f) => f.id)).toEqual(['cycle-a']);
    expect(result.transitiveFeatures.map((f) => f.id)).toEqual(['cycle-b']);
  });

  it('reaches through a re-export barrel', () => {
    const result = analyze(['M', 'lib/barrel/impl.ts']);

    expect(idsOf(result)).toEqual(['barrel-consumer']);
    expect(result.transitiveFeatures[0].chains[0].modules).toEqual([
      'lib/barrel/impl.ts',
      'lib/barrel/index.ts',
      'services/uses-barrel.ts',
    ]);
  });

  it('does not claim the barrel chain is symbol-level', () => {
    // `uses-barrel` imports only `impl`, but a change to `other` — also behind
    // the barrel — produces the same chain. The type and the panel both say
    // the evidence is module-level; this pins that we do not over-claim by
    // filtering the chain on the changed symbol, which the graph cannot know.
    const result = analyze(['M', 'lib/barrel/impl.ts']);
    const chain = result.transitiveFeatures[0].chains[0];

    expect(chain.modules).toContain('lib/barrel/index.ts');
    expect(Object.keys(chain)).toEqual(['from', 'modules', 'hops']);
  });
});

// ============================================================================

describe('file statuses the walk cannot follow are reported, not hidden', () => {
  it('marks a deleted file unresolved', () => {
    const result = analyze(['D', 'lib/shared/format.ts']);

    expect(result.unresolved).toEqual([
      {
        path: 'lib/shared/format.ts',
        reason: 'deleted',
        detail: expect.stringContaining('Removed by this commit'),
      },
    ]);
    expect(result.summary.unresolvedFiles).toBe(1);
  });

  it('still attributes a deleted file directly', () => {
    // Unresolved is about dependants. The map still claims the path.
    const result = analyze(['D', 'lib/shared/format.ts']);

    expect(result.features.map((f) => f.id)).toEqual(['shared']);
  });

  it('follows a rename by its new path', () => {
    // Recorded shape: `R100\0<old>\0<new>\0`. The new path is in the graph;
    // the old one is gone by design and is not an unresolved gap.
    const result = analyze(['R100', 'lib/old-name.ts', 'services/resume.service.ts']);

    expect(result.unresolved).toEqual([]);
    expect(idsOf(result)).toEqual(['resume-page']);
  });

  it('marks a renamed-in file unresolved when the new path is not a module', () => {
    const result = analyze(['R100', 'lib/shared/format.ts', 'docs/notes.md']);

    expect(result.unresolved.map((entry) => entry.reason)).toEqual(['outside-source-roots']);
  });

  it('marks a non-source file outside the roots', () => {
    const result = analyze(['M', 'prisma/schema.prisma']);

    expect(result.unresolved).toEqual([
      {
        path: 'prisma/schema.prisma',
        reason: 'outside-source-roots',
        detail: expect.stringContaining('module graph never saw it'),
      },
    ]);
  });

  it('marks a declaration file as not in the graph', () => {
    // `.d.ts` sits under a source root and looks eligible, but the graph drops
    // type-only artifacts. Saying "outside the roots" would be wrong.
    const result = analyze(['M', 'lib/types.d.ts']);

    expect(result.unresolved.map((entry) => entry.reason)).toEqual(['not-in-graph']);
  });

  it('marks an eligible path the graph does not hold', () => {
    const result = analyze(['A', 'lib/brand-new.ts']);

    expect(result.unresolved.map((entry) => entry.reason)).toEqual(['not-in-graph']);
  });

  it('keeps unmapped reporting exactly as it was', () => {
    const result = analyze(['M', 'prisma/schema.prisma']);

    expect(result.unmapped).toEqual(['prisma/schema.prisma']);
    expect(result.summary.unmappedFiles).toBe(1);
  });

  it('partitions every changed file into mapped or unmapped, as before', () => {
    const result = analyze(['M', 'lib/shared/format.ts'], ['M', 'prisma/schema.prisma']);
    const mapped = new Set(result.features.flatMap((f) => f.matchedPaths));

    for (const file of result.files) {
      expect(mapped.has(file.path) !== result.unmapped.includes(file.path)).toBe(true);
    }
  });
});

// ============================================================================

describe('deduplication across both lists', () => {
  it('lists each transitive feature once however many modules reached it', () => {
    const result = analyze(['M', 'lib/shared/format.ts']);

    expect(idsOf(result)).toEqual([...new Set(idsOf(result))]);
  });

  it('deduplicates a module reached from two changed files', () => {
    const result = analyze(['M', 'lib/resume/parse.ts'], ['M', 'services/resume.service.ts']);
    const reached = result.transitiveFeatures.flatMap((f) => f.impactedModules);

    expect(reached).toEqual([...new Set(reached)]);
    expect(idsOf(result)).toEqual(['resume-page']);
  });

  it('unions unit tests across direct and transitive features, deduplicated', () => {
    // `resume-service` and `resume-page` both declare `service.test.ts`.
    const result = analyze(['M', 'lib/shared/format.ts']);

    expect(result.unitTests).toEqual([
      '__tests__/cover.test.ts',
      '__tests__/page.test.ts',
      '__tests__/parse.test.ts',
      '__tests__/service.test.ts',
      '__tests__/shared.test.ts',
    ]);
  });

  it('unions pathways by id, deduplicated', () => {
    // `resume.parse` is declared by two features.
    const result = analyze(['M', 'lib/shared/format.ts']);

    expect(result.pathways.map((pathway) => pathway.id)).toEqual(['resume.parse', 'resume.view']);
  });

  it('includes a direct feature’s own tests in the union', () => {
    const result = analyze(['M', 'lib/shared/format.ts']);

    expect(result.unitTests).toContain('__tests__/shared.test.ts');
  });
});

// ============================================================================

describe('the output is deterministic', () => {
  it('produces an identical analysis on a second run', () => {
    const first = analyze(['M', 'lib/shared/format.ts']);
    const second = analyze(['M', 'lib/shared/format.ts']);

    expect(second).toEqual(first);
  });

  it('does not depend on the order git listed the files', () => {
    const forwards = analyze(['M', 'lib/shared/format.ts'], ['M', 'lib/barrel/impl.ts']);
    const backwards = analyze(['M', 'lib/barrel/impl.ts'], ['M', 'lib/shared/format.ts']);

    expect(idsOf(backwards)).toEqual(idsOf(forwards));
    expect(backwards.unitTests).toEqual(forwards.unitTests);
  });

  it('sorts features, modules and the unions', () => {
    const result = analyze(['M', 'lib/shared/format.ts']);

    expect(idsOf(result)).toEqual([...idsOf(result)].sort());
    expect(result.unitTests).toEqual([...result.unitTests].sort());
    for (const affected of result.transitiveFeatures) {
      expect(affected.impactedModules).toEqual([...affected.impactedModules].sort());
    }
  });

  it('pairs each chain with its module by position', () => {
    const result = analyze(['M', 'lib/shared/format.ts']);

    for (const affected of result.transitiveFeatures) {
      expect(affected.chains).toHaveLength(affected.impactedModules.length);
      affected.chains.forEach((chain, index) => {
        expect(chain.modules.at(-1)).toBe(affected.impactedModules[index]);
        expect(chain.modules).toHaveLength(chain.hops + 1);
      });
    }
  });
});

// ============================================================================

describe('backward compatibility', () => {
  it('skips the transitive pass entirely when the graph is null', () => {
    const result = analyzeLatestChange({
      features: FEATURES,
      graph: null,
      git: fakeGit(nameStatus(['M', 'lib/shared/format.ts'])),
    });

    expect(result.transitiveFeatures).toEqual([]);
    expect(result.unresolved).toEqual([]);
    expect(result.summary.transitiveModules).toBe(0);
  });

  it('gives the same direct attribution with and without the graph', () => {
    const withGraph = analyze(['M', 'lib/shared/format.ts']);
    const without = analyzeLatestChange({
      features: FEATURES,
      graph: null,
      git: fakeGit(nameStatus(['M', 'lib/shared/format.ts'])),
    });

    expect(without.features).toEqual(withGraph.features);
    expect(without.unmapped).toEqual(withGraph.unmapped);
    expect(without.summary.affectedFeatures).toBe(withGraph.summary.affectedFeatures);
  });

  it('keeps every pre-existing field on a failed analysis', () => {
    const result = analyzeLatestChange({ git: () => ({ status: 1, stdout: '' }) });

    expect(result.error).toBe('not-a-repository');
    expect(result.features).toEqual([]);
    expect(result.transitiveFeatures).toEqual([]);
    expect(result.unresolved).toEqual([]);
    expect(result.unitTests).toEqual([]);
    expect(result.summary.transitiveFeatures).toBe(0);
  });

  it('still names the commit in the detail sentence', () => {
    const result = analyze(['M', 'lib/shared/format.ts']);

    expect(result.detail).toContain('ccccccc');
    expect(result.detail).toContain('4 further features depend');
  });

  it('leaves the sentence unchanged when nothing is indirectly affected', () => {
    const result = analyze(['M', 'lib/lonely.ts']);

    expect(result.detail).not.toContain('further');
  });
});

// ============================================================================

describe('the panel renders impact and its evidence', () => {
  const html = renderToStaticMarkup(<DriftChangePanel />);

  it('renders its explanation and control before anything is analysed', () => {
    // The counts and the two feature lists only exist once an analysis has
    // come back, so the initial render is the invitation to run one. The
    // sections themselves are asserted against the source below, because
    // this panel holds its analysis in client state no server render reaches.
    expect(html).toContain('Analyze latest commit');
    expect(html).not.toContain('Indirectly affected');
  });

  it('is a client component that takes no server data as props', () => {
    expect(DriftChangePanel.length).toBe(0);
  });

  it('renders a transitive feature with its chain', () => {
    const source = readPanel();

    expect(source).toContain('analysis.transitiveFeatures');
    expect(source).toContain('impact-chains');
    expect(source).toContain('chain.modules.map');
  });

  it('renders the unresolved list with each reason and detail', () => {
    const source = readPanel();

    expect(source).toContain('Not analysed for dependants');
    expect(source).toContain('analysis.unresolved.map');
    expect(source).toContain('entry.reason');
    expect(source).toContain('entry.detail');
  });

  it('labels direct and indirect features distinguishably', () => {
    const source = readPanel();

    expect(source).toContain("feature.impact === 'direct' ? 'Direct' : 'Indirect'");
  });

  it('tells the reader the evidence is module-level, not symbol-level', () => {
    // The panel must not let a reader take an import edge for proof that the
    // changed symbol reaches them.
    const source = readPanel();

    expect(source).toContain('module-level');
    expect(source).toContain('not that it uses the part of it that changed');
  });

  it('says plainly when nothing is indirectly affected', () => {
    const source = readPanel();

    expect(source).toContain('No other mapped feature imports the changed code');
  });
});

/**
 * The panel's own source.
 *
 * Read rather than rendered because the panel holds its analysis in client
 * state that no server render reaches: `renderToStaticMarkup` only ever shows
 * the pre-analysis view. Asserting the sections against source text is the
 * same convention `platform-drift-change.test.tsx` uses on this file, and it
 * is why `platform-scan-tests.test.ts` labels both as source-text tests.
 */
function readPanel(): string {
  // The path is a literal rather than a constant on purpose: the scanner's
  // `source-text` detection reads string-literal arguments to
  // `path.join(process.cwd(), …)`, so routing it through a variable would hide
  // from the coverage map that this file asserts on another file's text.
  return readFileSync(
    path.join(process.cwd(), '_admin-panel/platform/ui/drift-change-panel.tsx'),
    'utf8'
  );
}
