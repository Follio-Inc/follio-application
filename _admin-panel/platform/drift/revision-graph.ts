/**
 * The module graph as it was at a git revision (Change Intelligence, P0).
 *
 * **Server-only**: reads git. Lives in `drift/` rather than `scan/` on
 * purpose — `drift` already depends on `scan`, and putting a module that
 * needs `drift/revisions.ts` into `scan` would add an edge back the other
 * way. The dependency direction stays one-way.
 *
 * ## Why a revision graph at all
 *
 * Analysing an old commit with the working tree's graph is a quiet lie: it
 * answers "what depends on this file *today*" while presenting it as "what
 * this commit affected". Imports added or removed since would silently
 * change the answer. The honest alternative is to build the graph from the
 * revision's own source, which is what this does.
 *
 * ## How, without touching the working tree
 *
 * `buildModuleGraph` already accepts a `sources` map — pre-read content used
 * instead of reading from disk — because the synthetic-tree tests needed it.
 * That seam is exactly what a revision needs too: list the revision's
 * eligible files, read their content out of the object database, and hand
 * both to the existing builder. Nothing is checked out, no worktree is
 * created, no file in the repository is written, and the working tree is not
 * read at all.
 *
 * ## What this does **not** make historical
 *
 * The coverage map. It is a TypeScript module evaluated when this process
 * started, so it describes the working tree's map and nothing else.
 * Evaluating `map.ts` from an arbitrary revision would mean executing code
 * out of git history, which is not a trade this platform should make for a
 * nicer attribution. Every analysis of a revision other than the working
 * tree therefore carries an explicit limitation saying so, rather than
 * letting the reader assume otherwise.
 */

import { buildModuleGraph, type ModuleGraph } from '../scan/module-graph';

import { listRevisionFiles, readRevisionSources, type GitRunner } from './revisions';

/**
 * How many revision graphs to keep.
 *
 * Building one parses roughly nine hundred files, which costs about a second
 * — cheap enough to do on request, expensive enough that flipping between
 * two revisions in the UI should not pay it twice. Three covers a base, a
 * target and the one before them without letting a long session hold a
 * hundred parsed trees in memory.
 */
export const REVISION_GRAPH_CACHE_SIZE = 3;

const cache = new Map<string, ModuleGraph>();

/** Drops every cached revision graph. */
export function clearRevisionGraphCache(): void {
  cache.clear();
}

export type RevisionGraphOptions = {
  /** Seam for tests: the files this revision holds. */
  files?: string[];
  /** Seam for tests: the content of those files. */
  sources?: Record<string, string>;
};

export type RevisionGraphResult = {
  graph: ModuleGraph | null;
  /** Files the revision holds that the graph was built from. */
  fileCount: number;
  /** Set when no graph could be built, saying why. */
  unavailable: string | null;
};

/**
 * The module graph for one revision.
 *
 * Returns `unavailable` rather than throwing when the revision holds no
 * readable source: an analysis that cannot build a graph still has a file
 * list and direct attribution to report, and it should say which half is
 * missing instead of failing whole.
 */
export function buildRevisionGraph(
  git: GitRunner,
  repoRoot: string,
  sha: string,
  options: RevisionGraphOptions = {}
): RevisionGraphResult {
  const cacheable = options.files === undefined && options.sources === undefined;

  if (cacheable) {
    const hit = cache.get(sha);
    // A revision is immutable, so a cached graph for one can never be stale —
    // unlike the working-tree graph, which is revalidated by fingerprint.
    if (hit) return { graph: hit, fileCount: hit.modules.size, unavailable: null };
  }

  const files = options.files ?? listRevisionFiles(git, sha);
  if (files.length === 0) {
    return {
      graph: null,
      fileCount: 0,
      unavailable:
        'This revision holds no TypeScript file under the scanned source roots, so no dependency graph could be built for it.',
    };
  }

  const sources = options.sources ?? readRevisionSources(repoRoot, sha, files);
  const readable = files.filter((file) => sources[file] !== undefined);

  if (readable.length === 0) {
    return {
      graph: null,
      fileCount: 0,
      unavailable:
        'None of this revision’s source files could be read out of the object database, so no dependency graph could be built for it.',
    };
  }

  const graph = buildModuleGraph({ repoRoot, files: readable, sources });

  if (cacheable) {
    // Oldest out first. `Map` keeps insertion order, so the first key is the
    // oldest entry that has not been re-inserted.
    while (cache.size >= REVISION_GRAPH_CACHE_SIZE) {
      const oldest = cache.keys().next().value;
      if (oldest === undefined) break;
      cache.delete(oldest);
    }
    cache.set(sha, graph);
  }

  return { graph, fileCount: readable.length, unavailable: null };
}
