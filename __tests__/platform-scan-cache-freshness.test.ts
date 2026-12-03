/**
 * Scanner cache freshness.
 *
 * The scanner memoises two expensive things per process — the module graph and
 * the source facts — because parsing ~670 files costs about a second and every
 * signal wants the same answer. The memo was previously keyed by repo root
 * alone, so a long-lived server (`next dev`, or the Drift page's own server
 * component) kept answering from the tree as it was when the process started.
 * Editing a file and reloading the page showed the previous report.
 *
 * The fix is a fingerprint of the source tree, recomputed on every lookup and
 * compared against the one the entry was built under. These tests drive the
 * real functions against a real temporary repository and assert the property
 * directly: **a second scan reflects changes made after the first one**, for
 * every way a tree can change — creation, modification, deletion and rename.
 *
 * They also pin the other half of the contract, which is just as easy to lose:
 * when nothing changed, the memo is still used and nothing is reparsed.
 */

import { mkdirSync, mkdtempSync, renameSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  buildModuleGraph,
  clearModuleGraphCache,
  clearSourceFactsCache,
  collectSourceFacts,
  readSourceTree,
  runDriftScan,
  sourceTreeFingerprint,
} from '@/_admin-panel/platform/scan';

// ============================================================================
// A real temporary repository
// ============================================================================

const repos: string[] = [];

/**
 * A throwaway repo with a `lib/` root, which is one of `SOURCE_ROOTS`.
 *
 * `app/` and `__tests__/` are created empty as well. The product-surface and
 * test-attribution signals walk those two directly, with their own walkers
 * rather than through `readSourceTree`, and neither guards against the
 * directory being absent — so a whole `runDriftScan` needs them to exist. The
 * remaining `SOURCE_ROOTS` may be missing, which is what the tree walk's
 * missing-root handling covers.
 */
function makeRepo(files: Record<string, string> = {}): string {
  const repo = mkdtempSync(path.join(tmpdir(), 'follio-cache-fresh-'));
  repos.push(repo);
  mkdirSync(path.join(repo, 'lib'), { recursive: true });
  mkdirSync(path.join(repo, 'app'), { recursive: true });
  mkdirSync(path.join(repo, '__tests__'), { recursive: true });
  for (const [relative, contents] of Object.entries(files)) write(repo, relative, contents);
  return repo;
}

function write(repo: string, relative: string, contents: string): void {
  const absolute = path.join(repo, relative);
  mkdirSync(path.dirname(absolute), { recursive: true });
  writeFileSync(absolute, contents, 'utf8');
}

/**
 * Moves a file's mtime without touching its bytes.
 *
 * Used for the one case a size comparison cannot see: an edit that replaces a
 * file with different content of exactly the same length. Setting the time
 * explicitly also keeps the test off the clock, so it asserts the mechanism
 * rather than racing filesystem timestamp granularity.
 */
function touch(repo: string, relative: string, secondsAhead: number): void {
  const when = new Date(Date.now() + secondsAhead * 1000);
  utimesSync(path.join(repo, relative), when, when);
}

afterEach(() => {
  // Each test uses its own repo root, so the caches cannot collide between
  // them — but clearing keeps one test's entry from outliving its directory.
  clearModuleGraphCache();
  clearSourceFactsCache();
  for (const repo of repos.splice(0)) rmSync(repo, { recursive: true, force: true });
});

// ============================================================================

describe('the source-tree fingerprint sees every kind of change', () => {
  it('is stable when nothing changed', () => {
    const repo = makeRepo({ 'lib/a.ts': 'export const a = 1;\n' });

    expect(sourceTreeFingerprint(repo)).toBe(sourceTreeFingerprint(repo));
  });

  it('changes when a file is created', () => {
    const repo = makeRepo({ 'lib/a.ts': 'export const a = 1;\n' });
    const before = sourceTreeFingerprint(repo);

    write(repo, 'lib/b.ts', 'export const b = 2;\n');

    expect(sourceTreeFingerprint(repo)).not.toBe(before);
  });

  it('changes when a file is modified', () => {
    const repo = makeRepo({ 'lib/a.ts': 'export const a = 1;\n' });
    const before = sourceTreeFingerprint(repo);

    write(repo, 'lib/a.ts', 'export const a = 1;\nexport const extra = 2;\n');

    expect(sourceTreeFingerprint(repo)).not.toBe(before);
  });

  it('changes when a file is edited to the same length', () => {
    // Same byte count, different bytes. Only the timestamp distinguishes them,
    // which is why the fingerprint carries mtime and not size alone.
    const repo = makeRepo({ 'lib/a.ts': 'export const a = 1;\n' });
    const before = sourceTreeFingerprint(repo);

    write(repo, 'lib/a.ts', 'export const a = 9;\n');
    touch(repo, 'lib/a.ts', 5);

    expect(sourceTreeFingerprint(repo)).not.toBe(before);
  });

  it('changes when a file is deleted', () => {
    const repo = makeRepo({
      'lib/a.ts': 'export const a = 1;\n',
      'lib/b.ts': 'export const b = 2;\n',
    });
    const before = sourceTreeFingerprint(repo);

    rmSync(path.join(repo, 'lib/b.ts'));

    expect(sourceTreeFingerprint(repo)).not.toBe(before);
  });

  it('changes when a file is renamed, even with identical contents', () => {
    const repo = makeRepo({ 'lib/a.ts': 'export const a = 1;\n' });
    const before = sourceTreeFingerprint(repo);

    renameSync(path.join(repo, 'lib/a.ts'), path.join(repo, 'lib/renamed.ts'));

    expect(sourceTreeFingerprint(repo)).not.toBe(before);
  });

  it('ignores files that are not TypeScript', () => {
    const repo = makeRepo({ 'lib/a.ts': 'export const a = 1;\n' });
    const before = sourceTreeFingerprint(repo);

    write(repo, 'lib/notes.md', '# not source\n');

    expect(sourceTreeFingerprint(repo)).toBe(before);
  });

  it('describes the tree, not the order it was walked in', () => {
    const repo = makeRepo({ 'lib/a.ts': 'export const a = 1;\n' });
    const snapshot = readSourceTree(repo);

    expect(snapshot.files).toEqual([...snapshot.files].sort());
    expect(snapshot.fingerprint).toMatch(/^[0-9a-f]{40}$/);
  });
});

// ============================================================================

describe('a second module-graph build reflects changes made after the first', () => {
  it('sees a file created since the last build', () => {
    const repo = makeRepo({ 'lib/a.ts': 'export const a = 1;\n' });
    expect(buildModuleGraph({ repoRoot: repo }).paths).toEqual(['lib/a.ts']);

    write(repo, 'lib/b.ts', 'export const b = 2;\n');

    expect(buildModuleGraph({ repoRoot: repo }).paths).toEqual(['lib/a.ts', 'lib/b.ts']);
  });

  it('sees a file deleted since the last build', () => {
    const repo = makeRepo({
      'lib/a.ts': 'export const a = 1;\n',
      'lib/b.ts': 'export const b = 2;\n',
    });
    expect(buildModuleGraph({ repoRoot: repo }).paths).toEqual(['lib/a.ts', 'lib/b.ts']);

    rmSync(path.join(repo, 'lib/b.ts'));

    expect(buildModuleGraph({ repoRoot: repo }).paths).toEqual(['lib/a.ts']);
  });

  it('sees a file renamed since the last build', () => {
    const repo = makeRepo({ 'lib/a.ts': 'export const a = 1;\n' });
    expect(buildModuleGraph({ repoRoot: repo }).paths).toEqual(['lib/a.ts']);

    renameSync(path.join(repo, 'lib/a.ts'), path.join(repo, 'lib/renamed.ts'));

    expect(buildModuleGraph({ repoRoot: repo }).paths).toEqual(['lib/renamed.ts']);
  });

  it('sees an import added since the last build', () => {
    // The edge, not just the file list: a stale graph would still believe
    // `a.ts` imports nothing, which is what the reachability signal reads.
    const repo = makeRepo({
      'lib/a.ts': 'export const a = 1;\n',
      'lib/b.ts': 'export const b = 2;\n',
    });
    expect(buildModuleGraph({ repoRoot: repo }).modules.get('lib/a.ts')?.references).toEqual([]);

    write(repo, 'lib/a.ts', "import { b } from './b';\nexport const a = b;\n");

    const graph = buildModuleGraph({ repoRoot: repo });
    expect(graph.modules.get('lib/a.ts')?.references).toEqual(['lib/b.ts']);
    expect(graph.modules.get('lib/b.ts')?.importedBy).toEqual(['lib/a.ts']);
  });

  it('still answers from the memo when nothing changed', () => {
    // The other half of the contract. Revalidation must not become a rebuild:
    // an unchanged tree returns the very same object, so nothing was reparsed.
    const repo = makeRepo({ 'lib/a.ts': 'export const a = 1;\n' });

    expect(buildModuleGraph({ repoRoot: repo })).toBe(buildModuleGraph({ repoRoot: repo }));
  });

  it('rebuilds rather than reusing when the tree moved', () => {
    const repo = makeRepo({ 'lib/a.ts': 'export const a = 1;\n' });
    const first = buildModuleGraph({ repoRoot: repo });

    write(repo, 'lib/b.ts', 'export const b = 2;\n');

    expect(buildModuleGraph({ repoRoot: repo })).not.toBe(first);
  });
});

// ============================================================================

describe('a second source-facts pass reflects changes made after the first', () => {
  it('sees a created file', () => {
    const repo = makeRepo({ 'lib/a.ts': 'export const a = 1;\n' });
    expect(collectSourceFacts({ repoRoot: repo }).files).toEqual(['lib/a.ts']);

    write(repo, 'lib/b.ts', 'export const b = 2;\n');

    expect(collectSourceFacts({ repoRoot: repo }).files).toEqual(['lib/a.ts', 'lib/b.ts']);
  });

  it('sees a deleted file', () => {
    const repo = makeRepo({
      'lib/a.ts': 'export const a = 1;\n',
      'lib/b.ts': 'export const b = 2;\n',
    });
    expect(collectSourceFacts({ repoRoot: repo }).files).toEqual(['lib/a.ts', 'lib/b.ts']);

    rmSync(path.join(repo, 'lib/b.ts'));

    expect(collectSourceFacts({ repoRoot: repo }).files).toEqual(['lib/a.ts']);
  });

  it('sees a renamed file', () => {
    const repo = makeRepo({ 'lib/a.ts': 'export const a = 1;\n' });

    renameSync(path.join(repo, 'lib/a.ts'), path.join(repo, 'lib/renamed.ts'));

    expect(collectSourceFacts({ repoRoot: repo }).files).toEqual(['lib/renamed.ts']);
  });

  it('still answers from the memo when nothing changed', () => {
    const repo = makeRepo({ 'lib/a.ts': 'export const a = 1;\n' });

    expect(collectSourceFacts({ repoRoot: repo })).toBe(collectSourceFacts({ repoRoot: repo }));
  });
});

// ============================================================================

describe('a whole drift scan reflects changes made after the previous scan', () => {
  it('reports the new file in a second scan', () => {
    // End to end through `runDriftScan`, which is what the Drift page and the
    // CLI both call. This is the behaviour the page's reload depends on.
    const repo = makeRepo({ 'lib/a.ts': 'export const a = 1;\n' });

    const first = runDriftScan({ repoRoot: repo });
    const firstReach = first.signals.find((signal) => signal.signal === 'reachability');
    expect(firstReach?.summary.modules).toBe(1);

    write(repo, 'lib/b.ts', 'export const b = 2;\n');

    const second = runDriftScan({ repoRoot: repo });
    const secondReach = second.signals.find((signal) => signal.signal === 'reachability');
    expect(secondReach?.summary.modules).toBe(2);
  });

  it('reports a file removed since the previous scan', () => {
    const repo = makeRepo({
      'lib/a.ts': 'export const a = 1;\n',
      'lib/b.ts': 'export const b = 2;\n',
    });

    const before = runDriftScan({ repoRoot: repo }).signals.find(
      (signal) => signal.signal === 'reachability'
    );
    expect(before?.summary.modules).toBe(2);

    rmSync(path.join(repo, 'lib/b.ts'));

    const after = runDriftScan({ repoRoot: repo }).signals.find(
      (signal) => signal.signal === 'reachability'
    );
    expect(after?.summary.modules).toBe(1);
  });

  it('keeps the source facts consistent with the graph across scans', () => {
    // The scan primes the facts cache from the graph's single parse. If that
    // entry outlived the tree, the facts and the graph would disagree about
    // which files exist — the facts would name a file the graph had dropped.
    const repo = makeRepo({
      'lib/a.ts': 'export const a = 1;\n',
      'lib/b.ts': 'export const b = 2;\n',
    });
    runDriftScan({ repoRoot: repo });

    rmSync(path.join(repo, 'lib/b.ts'));
    runDriftScan({ repoRoot: repo });

    expect(collectSourceFacts({ repoRoot: repo }).files).toEqual(['lib/a.ts']);
    expect(buildModuleGraph({ repoRoot: repo }).paths).toEqual(['lib/a.ts']);
  });
});

// ============================================================================

describe('explicit invalidation still works', () => {
  it('clearing the graph cache forces a rebuild', () => {
    // Quarantine, restore and delete call these through
    // `invalidateScannerCaches()`. They move files, so they already know the
    // tree changed and clear rather than wait to be revalidated.
    const repo = makeRepo({ 'lib/a.ts': 'export const a = 1;\n' });
    const first = buildModuleGraph({ repoRoot: repo });

    clearModuleGraphCache();

    expect(buildModuleGraph({ repoRoot: repo })).not.toBe(first);
  });

  it('clearing the facts cache forces a reparse', () => {
    const repo = makeRepo({ 'lib/a.ts': 'export const a = 1;\n' });
    const first = collectSourceFacts({ repoRoot: repo });

    clearSourceFactsCache();

    expect(collectSourceFacts({ repoRoot: repo })).not.toBe(first);
  });

  it('a caller that names its own files is never served from the memo', () => {
    // The synthetic-tree tests depend on this: an explicit file list always
    // reads fresh, and never writes into the full-tree entry either.
    const repo = makeRepo({ 'lib/a.ts': 'export const a = 1;\n' });

    const named = buildModuleGraph({ repoRoot: repo, files: ['lib/a.ts'] });
    expect(buildModuleGraph({ repoRoot: repo, files: ['lib/a.ts'] })).not.toBe(named);
  });
});
