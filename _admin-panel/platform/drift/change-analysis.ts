/**
 * Recent change analysis — reading the latest commit (PLATFORM_TODO: Drift
 * intelligence, step 1).
 *
 * **Server-only**: spawns git. `change-types.ts` is the client-safe half and
 * is what `platform/ui` imports.
 *
 * ## Git safety
 *
 * Read-only, and structurally so. Every command is a fixed `argv` array passed
 * to `spawnSync` with **no shell**, so there is nothing for an argument to
 * escape into, and the argv is a literal in this file rather than anything a
 * caller supplies. The browser sends no git input at all — not a range, not a
 * sha, not a path — because this step supports exactly one analysis: `HEAD`.
 * That is why `analyzeLatestChange` takes no commit parameter; adding ranges
 * later means adding a validated, server-side allowlist, not a passthrough.
 *
 * Only `rev-parse`, `log` and `show` are ever run. Nothing here checks out,
 * resets, cleans, stashes, adds, commits, restores, merges or rebases, and
 * nothing writes to the repository, the index or the working tree.
 *
 * The same contract `platform/tests/history.ts` already uses for `readCommit`
 * — array argv, `windowsHide`, status checked, output shape validated — is
 * followed here deliberately rather than reinvented.
 *
 * ## Why `--name-status -z`
 *
 * Machine-readable rather than human-formatted. `-z` makes records
 * NUL-separated, so a path containing a space, a quote or non-ASCII arrives
 * intact instead of being git-quoted. The record shapes were verified against
 * real git output:
 *
 *     A\0added.ts\0            M\0keep.ts\0            R100\0old/a.ts\0new-a.ts\0
 *
 * A rename or copy carries **two** paths; everything else carries one.
 *
 * ## Mapping
 *
 * `featuresCovering` from `platform/scan/surface.ts` does the owning — the
 * same single implementation every drift signal uses. This module builds no
 * second feature inventory and no second notion of "which feature owns this
 * file". For a rename, both the old and the new path are offered to it, so a
 * feature that still declares the old path is found.
 */

import { spawnSync } from 'node:child_process';

import { LIVE_QA_PATHWAYS } from '../../modules/developer/live-qa/catalog';
import { COVERAGE_MAP } from '../coverage-map';
import type { PlatformFeature } from '../coverage-map';
import { buildModuleGraph } from '../scan/module-graph';
import type { ModuleGraph } from '../scan/module-graph';
import { SOURCE_ROOTS } from '../scan/source-facts';
import { featuresCovering } from '../scan/surface';

import type {
  AffectedFeature,
  AffectedPathway,
  AnalyzedCommit,
  ChangeAnalysis,
  ChangeAnalysisError,
  ChangedFile,
  ChangeStatus,
  ImpactChain,
  UnresolvedChange,
} from './change-types';

/**
 * Field separator for the `log` format.
 *
 * `%x00` is git's own escape: it is passed through as those four characters
 * and git emits a real NUL. A literal NUL cannot be put in the argument — argv
 * entries are NUL-terminated, and Node rejects the string outright — so the
 * escape is the only way to get an unambiguous separator into the output. A
 * commit subject can contain anything else, including tabs and pipes.
 */
const UNIT_ESCAPE = '%x00';
const UNIT = '\u0000';

export type ChangeAnalysisOptions = {
  repoRoot?: string;
  features?: PlatformFeature[];
  /** Seam for tests: runs git and returns its result. Never takes a shell. */
  git?: GitRunner;
  /**
   * The module graph the transitive pass walks backwards.
   *
   * Defaults to the full-tree graph the scanner memoises, which the Drift
   * page's own scan has usually already built — so the extra pass is a cache
   * hit rather than a second parse of the repository. Pass a graph to drive
   * the walk over a synthetic tree, or `null` to skip the transitive pass
   * entirely and get exactly the path-based analysis this function produced
   * before it existed.
   */
  graph?: ModuleGraph | null;
};

export type GitResult = { status: number | null; stdout: string };

/**
 * Runs one fixed git command.
 *
 * The seam exists so tests can drive the parser and the mapper with recorded
 * git output instead of needing a repository shaped a particular way. The real
 * implementation is the only thing that ever spawns.
 */
export type GitRunner = (args: string[]) => GitResult;

function realGit(repoRoot: string): GitRunner {
  return (args) => {
    const result = spawnSync('git', args, {
      cwd: repoRoot,
      encoding: 'utf8',
      windowsHide: true,
      // A commit touching thousands of files should truncate, not wedge.
      maxBuffer: 8 * 1024 * 1024,
    });
    return { status: result.status, stdout: `${result.stdout ?? ''}` };
  };
}

/** Maps git's status code to the vocabulary in `change-types.ts`. */
export function toChangeStatus(code: string): ChangeStatus {
  switch (code.charAt(0)) {
    case 'A':
      return 'added';
    case 'M':
      return 'modified';
    case 'D':
      return 'deleted';
    case 'R':
      return 'renamed';
    case 'C':
      return 'copied';
    case 'T':
      return 'type-changed';
    default:
      return 'other';
  }
}

/**
 * Parses `git show --name-status -z` output.
 *
 * Walks NUL-separated fields, taking one path normally and two after a rename
 * or copy. A trailing partial record — which is what a truncated `maxBuffer`
 * looks like — is dropped rather than half-read.
 */
export function parseNameStatus(stdout: string): ChangedFile[] {
  const fields = stdout.split('\0').filter((field) => field !== '');
  const files: ChangedFile[] = [];

  for (let i = 0; i < fields.length; ) {
    const code = fields[i];
    const status = toChangeStatus(code);
    const takesTwo = status === 'renamed' || status === 'copied';

    if (takesTwo) {
      if (i + 2 >= fields.length) break;
      files.push({ path: fields[i + 2], status, code, previousPath: fields[i + 1] });
      i += 3;
      continue;
    }

    if (i + 1 >= fields.length) break;
    files.push({ path: fields[i + 1], status, code, previousPath: null });
    i += 2;
  }

  return files;
}

/** Resolves a feature's declared pathway ids against the Live QA catalog. */
function resolvePathways(ids: string[]): AffectedPathway[] {
  return ids.map((id) => {
    const pathway = LIVE_QA_PATHWAYS.find((entry) => entry.id === id);
    return {
      id,
      title: pathway?.title ?? null,
      spec: pathway?.spec ?? null,
    };
  });
}

/** Every path a changed file should be matched by — new and, for a rename, old. */
function pathsFor(file: ChangedFile): string[] {
  return file.previousPath === null ? [file.path] : [file.path, file.previousPath];
}

/**
 * Whether this path is the *kind* of thing the module graph covers.
 *
 * Eligibility by location only. A `.d.ts` passes here and is still absent from
 * the graph, which drops type-only artifacts — and that distinction is the
 * point: saying such a file sits "outside the source roots" would be false,
 * so it is reported as eligible-but-missing instead.
 */
function couldBeModule(relativePath: string): boolean {
  if (!/\.tsx?$/.test(relativePath)) return false;
  return SOURCE_ROOTS.some((root) => relativePath === root || relativePath.startsWith(`${root}/`));
}

/**
 * Every module reachable by following imports **backwards** from the changed
 * files, with a shortest chain explaining each one.
 *
 * Breadth-first, so the first chain found for a module is a shortest one, and
 * neighbours are taken in sorted order from a sorted seed list — so the chain
 * reported for a module never depends on traversal order. Two runs over the
 * same graph and the same commit produce byte-identical output.
 *
 * Three things keep the walk finite and honest:
 *
 * - A module already reached is skipped, which is what makes a **cycle** safe:
 *   `a → b → a` stops when `a` is seen the second time.
 * - A **changed file** is never recorded as transitively impacted, by itself
 *   or by another changed file. It is already reported as a direct change, and
 *   listing it again would double-count the thing that started the walk.
 * - A **shared utility** naturally fans out to every importer, which is the
 *   point; the breadth-first order means each of them carries the shortest
 *   chain back to the utility rather than an arbitrary one.
 */
function reverseImpact(
  graph: ModuleGraph,
  seeds: string[]
): { modules: string[]; chainFor: Map<string, ImpactChain> } {
  const chainFor = new Map<string, ImpactChain>();
  const changed = new Set(seeds);
  const queue: { module: string; from: string; trail: string[] }[] = [...seeds]
    .sort()
    .map((seed) => ({ module: seed, from: seed, trail: [seed] }));

  for (let head = 0; head < queue.length; head += 1) {
    const { module, from, trail } = queue[head];

    for (const importer of [...(graph.modules.get(module)?.importedBy ?? [])].sort()) {
      if (changed.has(importer) || chainFor.has(importer)) continue;

      const modules = [...trail, importer];
      chainFor.set(importer, { from, modules, hops: trail.length });
      queue.push({ module: importer, from, trail: modules });
    }
  }

  return { modules: [...chainFor.keys()].sort(), chainFor };
}

function failure(error: ChangeAnalysisError, detail: string): ChangeAnalysis {
  return {
    commit: null,
    files: [],
    features: [],
    transitiveFeatures: [],
    unmapped: [],
    unresolved: [],
    unitTests: [],
    pathways: [],
    summary: {
      changedFiles: 0,
      affectedFeatures: 0,
      unmappedFiles: 0,
      featuresWithoutTests: 0,
      featuresWithoutPathways: 0,
      transitiveFeatures: 0,
      transitiveModules: 0,
      unresolvedFiles: 0,
    },
    error,
    detail,
  };
}

/** Reads HEAD's sha, short sha and subject. Null when git cannot say. */
export function readLatestCommit(git: GitRunner): AnalyzedCommit | null {
  const log = git([
    'log',
    '-1',
    '--no-color',
    `--format=%H${UNIT_ESCAPE}%h${UNIT_ESCAPE}%s`,
    'HEAD',
  ]);
  if (log.status !== 0) return null;

  const [sha, shortSha, ...rest] = log.stdout.replace(/\n$/, '').split(UNIT);
  if (!/^[0-9a-f]{40}$/.test(`${sha}`)) return null;

  // `--verify -q HEAD^` exits non-zero on the repository's first commit, which
  // is how a root commit is detected without parsing an error message.
  const parent = git(['rev-parse', '--verify', '-q', 'HEAD^']);

  return {
    sha,
    shortSha: `${shortSha}`,
    subject: rest.join(UNIT),
    hasParent: parent.status === 0,
  };
}

/**
 * Analyses the latest commit against the coverage map.
 *
 * Takes no commit argument on purpose — see the git-safety note above.
 */
export function analyzeLatestChange(options: ChangeAnalysisOptions = {}): ChangeAnalysis {
  const repoRoot = options.repoRoot ?? process.cwd();
  const features = options.features ?? COVERAGE_MAP;
  const git = options.git ?? realGit(repoRoot);

  let inside: GitResult;
  try {
    inside = git(['rev-parse', '--is-inside-work-tree']);
  } catch {
    return failure('git-unavailable', 'git could not be run, so no commit could be read.');
  }
  if (inside.status !== 0 || inside.stdout.trim() !== 'true') {
    return failure('not-a-repository', 'This directory is not a git work tree.');
  }

  let commit: AnalyzedCommit | null;
  try {
    commit = readLatestCommit(git);
  } catch {
    return failure('read-failed', 'git failed while reading the latest commit.');
  }
  if (commit === null) {
    return failure('no-commits', 'The repository has no commit to analyse yet.');
  }

  // On a root commit `git show` lists the whole tree as added, which is the
  // honest answer for "what did this commit change" and needs no special case.
  let shown: GitResult;
  try {
    shown = git([
      'show',
      '--no-color',
      '--name-status',
      '--find-renames',
      '--format=',
      '-z',
      'HEAD',
    ]);
  } catch {
    return failure('read-failed', 'git failed while listing the commit’s files.');
  }
  if (shown.status !== 0) {
    return failure('read-failed', 'git could not list the files in the latest commit.');
  }

  const files = parseNameStatus(shown.stdout);

  // One pass: every file either maps to features or is unmapped. The matched
  // paths and locations are collected per feature so the panel can show *why*
  // a feature is here rather than asking the reader to trust it.
  const byFeature = new Map<string, { paths: Set<string>; locations: Set<string> }>();
  const unmapped: string[] = [];

  for (const file of files) {
    const targets = pathsFor(file);
    const owners = featuresCovering(targets, features);

    if (owners.length === 0) {
      unmapped.push(file.path);
      continue;
    }

    for (const id of owners) {
      const entry = byFeature.get(id) ?? { paths: new Set(), locations: new Set() };
      entry.paths.add(file.path);
      const feature = features.find((candidate) => candidate.id === id);
      for (const location of feature?.codeLocations ?? []) {
        if (targets.some((target) => target === location || target.startsWith(`${location}/`))) {
          entry.locations.add(location);
        }
      }
      byFeature.set(id, entry);
    }
  }

  const affected: AffectedFeature[] = [...byFeature.entries()]
    .map(([id, matched]) => {
      const feature = features.find((candidate) => candidate.id === id);
      return {
        id,
        name: feature?.name ?? id,
        category: feature?.category ?? '',
        featureStatus: feature?.status ?? '',
        matchedPaths: [...matched.paths].sort(),
        matchedLocations: [...matched.locations].sort(),
        unitTests: [...(feature?.unitTests ?? [])],
        pathways: resolvePathways(feature?.pathways ?? []),
        labId: feature?.lab ?? null,
        impact: 'direct' as const,
        impactedModules: [],
        chains: [],
      };
    })
    .sort((a, b) => a.id.localeCompare(b.id));

  const sortedUnmapped = [...new Set(unmapped)].sort();

  // ----------------------------------------------------------------
  // Transitive pass: who imports what changed?
  // ----------------------------------------------------------------

  const graph = options.graph === null ? null : (options.graph ?? buildModuleGraph({ repoRoot }));

  const seeds: string[] = [];
  const unresolved: UnresolvedChange[] = [];

  if (graph) {
    for (const file of files) {
      // Deletion is decided before graph membership, not after. A graph built
      // from HEAD will not hold a file this commit removed — but a caller may
      // pass an older graph, and treating a deleted file as a live seed would
      // report dependants of something that is no longer there.
      if (file.status === 'deleted') {
        unresolved.push({
          path: file.path,
          reason: 'deleted',
          detail:
            'Removed by this commit, so the graph built from HEAD holds no importers to walk back from. Anything that still imports it is a broken import, which the build reports rather than this.',
        });
        continue;
      }
      // A rename is seeded by its new path; the old one is gone by design and
      // is not a gap in the answer.
      if (graph.modules.has(file.path)) {
        seeds.push(file.path);
        continue;
      }
      if (!couldBeModule(file.path)) {
        unresolved.push({
          path: file.path,
          reason: 'outside-source-roots',
          detail:
            'Not a `.ts`/`.tsx` file under the scanned source roots, so the module graph never saw it and cannot say what depends on it.',
        });
        continue;
      }
      unresolved.push({
        path: file.path,
        reason: 'not-in-graph',
        detail:
          'Eligible for the module graph but absent from it — a declaration file, or one the walk could not parse. No dependants could be derived.',
      });
    }
  }

  const impact = graph
    ? reverseImpact(graph, seeds)
    : { modules: [] as string[], chainFor: new Map<string, ImpactChain>() };

  // Modules → features, skipping any feature already reported as direct. That
  // de-duplication is what keeps the two lists disjoint.
  const directIds = new Set(affected.map((feature) => feature.id));
  const byTransitive = new Map<string, { modules: string[]; chains: ImpactChain[] }>();

  for (const module of impact.modules) {
    const chain = impact.chainFor.get(module);
    if (!chain) continue;

    for (const id of featuresCovering([module], features)) {
      if (directIds.has(id)) continue;
      const entry = byTransitive.get(id) ?? { modules: [], chains: [] };
      entry.modules.push(module);
      entry.chains.push(chain);
      byTransitive.set(id, entry);
    }
  }

  const transitiveFeatures: AffectedFeature[] = [...byTransitive.entries()]
    .map(([id, reached]) => {
      const feature = features.find((candidate) => candidate.id === id);
      return {
        id,
        name: feature?.name ?? id,
        category: feature?.category ?? '',
        featureStatus: feature?.status ?? '',
        // No changed path matched this feature; that is what makes it
        // transitive, and leaving these empty keeps the unmapped/mapped
        // partition over `files` exactly as it was.
        matchedPaths: [],
        matchedLocations: [],
        unitTests: [...(feature?.unitTests ?? [])],
        pathways: resolvePathways(feature?.pathways ?? []),
        labId: feature?.lab ?? null,
        impact: 'transitive' as const,
        impactedModules: reached.modules,
        chains: reached.chains,
      };
    })
    .sort((a, b) => a.id.localeCompare(b.id));

  // The union a caller would otherwise rebuild, deduplicated once here.
  const everyFeature = [...affected, ...transitiveFeatures];
  const unitTests = [...new Set(everyFeature.flatMap((feature) => feature.unitTests))].sort();
  const pathways = [
    ...new Map(
      everyFeature.flatMap((feature) => feature.pathways).map((pathway) => [pathway.id, pathway])
    ).values(),
  ].sort((a, b) => a.id.localeCompare(b.id));

  return {
    commit,
    files,
    features: affected,
    transitiveFeatures,
    unmapped: sortedUnmapped,
    unresolved,
    unitTests,
    pathways,
    summary: {
      changedFiles: files.length,
      affectedFeatures: affected.length,
      unmappedFiles: sortedUnmapped.length,
      featuresWithoutTests: affected.filter((feature) => feature.unitTests.length === 0).length,
      featuresWithoutPathways: affected.filter((feature) => feature.pathways.length === 0).length,
      transitiveFeatures: transitiveFeatures.length,
      transitiveModules: impact.modules.length,
      unresolvedFiles: unresolved.length,
    },
    error: null,
    detail: describe(
      files.length,
      affected.length,
      sortedUnmapped.length,
      commit,
      transitiveFeatures.length
    ),
  };
}

function describe(
  changed: number,
  affected: number,
  unmapped: number,
  commit: AnalyzedCommit,
  transitive: number
): string {
  if (changed === 0) {
    return `${commit.shortSha} changed no files that git reports.`;
  }

  const root = commit.hasParent ? '' : ' It is the first commit, so every file counts as added.';
  const owned = affected === 1 ? '1 mapped feature' : `${affected} mapped features`;
  const files = changed === 1 ? '1 file' : `${changed} files`;
  const tail =
    unmapped === 0
      ? 'Every changed file is claimed by the coverage map.'
      : `${unmapped} changed ${unmapped === 1 ? 'file is' : 'files are'} not claimed by any feature.`;
  // Appended rather than folded into the sentence above, so the wording a
  // reader already knows is unchanged when nothing is indirectly affected.
  const indirect =
    transitive === 0
      ? ''
      : ` ${transitive} further ${transitive === 1 ? 'feature depends' : 'features depend'} on the changed code through imports.`;

  return `${commit.shortSha} changed ${files}, touching ${owned}. ${tail}${indirect}${root}`;
}
