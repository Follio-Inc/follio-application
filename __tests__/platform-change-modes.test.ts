/**
 * Flexible git Change Intelligence (P0).
 *
 * Every assertion here drives the real `analyzeChange` with a **recorded**
 * git, so what is under test is the argv this feature builds and the shape it
 * parses back — not git itself. The recorder keeps every command, which is
 * what lets a test assert that a refused revision never reached a subprocess
 * at all rather than merely that it produced no result.
 */

import { describe, expect, it } from 'vitest';

import type { PlatformFeature } from '@/_admin-panel/platform/coverage-map';
import { analyzeChange, buildRevisionGraph, isSafeRefToken } from '@/_admin-panel/platform/drift';
import type { ChangeRequest, GitResult } from '@/_admin-panel/platform/drift';
import { buildModuleGraph } from '@/_admin-panel/platform/scan';

const NUL = '\u0000';

/** Two shas the fixtures use as the two sides of a comparison. */
const BASE_SHA = 'a'.repeat(40);
const TARGET_SHA = 'b'.repeat(40);
const FORK_SHA = 'f'.repeat(40);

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

const FEATURES = [
  feature({ id: 'resume', codeLocations: ['lib/resume'], unitTests: ['__tests__/resume.test.ts'] }),
  feature({ id: 'cover', codeLocations: ['lib/cover'], unitTests: ['__tests__/cover.test.ts'] }),
];

/** `--name-status -z` output for a list of `[code, path]` pairs. */
function nameStatus(entries: [string, ...string[]][]): string {
  return entries.map((entry) => entry.join(NUL) + NUL).join('');
}

type Recorder = { commands: string[][]; git: (args: string[], input?: string) => GitResult };

/**
 * A git that answers the commands this feature issues and records them all.
 *
 * `branches` and `commits` shape what `for-each-ref` and `log` report, so a
 * test can describe a repository that has — or pointedly does not have — a
 * particular ref.
 */
function recorder(options: {
  branches?: string[];
  diff?: string;
  show?: string;
  untracked?: string[];
  dirty?: boolean;
  mergeBase?: string | null;
  currentBranch?: string;
}): Recorder {
  const {
    branches = ['main', 'feature/x'],
    diff = '',
    show = '',
    untracked = [],
    dirty = false,
    mergeBase = FORK_SHA,
    currentBranch = 'feature/x',
  } = options;

  const commands: string[][] = [];

  const git = (args: string[]): GitResult => {
    commands.push(args);
    const key = args.join(' ');

    if (key === 'rev-parse --is-inside-work-tree') return { status: 0, stdout: 'true\n' };
    if (key === 'rev-parse --abbrev-ref HEAD') return { status: 0, stdout: `${currentBranch}\n` };
    if (key === 'status --porcelain')
      return { status: 0, stdout: dirty ? ' M lib/resume/a.ts\n' : '' };

    if (args[0] === 'for-each-ref') {
      if (!args.includes('refs/heads')) return { status: 0, stdout: '' };
      // `for-each-ref` takes `%00`, not `%x00`; the module knows that, and
      // this fake emits real NULs so a regression in the format would show
      // up as unparsed rows rather than passing silently.
      const rows = branches.map(
        (name, index) =>
          `${name}${NUL}${String(index).repeat(40)}${NUL}${String(index).repeat(7)}${NUL}2026-01-01T00:00:00+00:00${NUL}subject ${name}`
      );
      return { status: 0, stdout: `${rows.join('\n')}\n` };
    }

    // Two `log -1` callers with two different formats: `readLatestCommit`
    // asks for `%H%x00%h%x00%s`, and the revision describer for `%h%x00%s`.
    // Answering both with one shape would leave the first unable to find a
    // sha, which reads as "this repository has no commits".
    if (args[0] === 'log' && args.includes('-1')) {
      const wantsFullSha = args.some((arg) => arg.startsWith('--format=%H'));
      return wantsFullSha
        ? { status: 0, stdout: `${TARGET_SHA}${NUL}bbbbbbb${NUL}a subject\n` }
        : { status: 0, stdout: `shortsh${NUL}a subject\n` };
    }
    if (args[0] === 'log') {
      return {
        status: 0,
        stdout: `${TARGET_SHA}${NUL}bbbbbbb${NUL}2026-01-01T00:00:00+00:00${NUL}A${NUL}head subject\n`,
      };
    }

    if (args[0] === 'rev-parse' && args.includes('--verify')) {
      const token = `${args[args.length - 1]}`.replace('^{commit}', '');
      if (token === 'HEAD^') return { status: 0, stdout: 'parent\n' };
      if (!branches.includes(token) && !/^[0-9a-f]{7,40}$/.test(token)) {
        return { status: 1, stdout: '' };
      }
      const sha = token === 'main' ? BASE_SHA : TARGET_SHA;
      return { status: 0, stdout: `${/^[0-9a-f]{40}$/.test(token) ? token : sha}\n` };
    }

    if (args[0] === 'merge-base') {
      return mergeBase === null
        ? { status: 1, stdout: '' }
        : { status: 0, stdout: `${mergeBase}\n` };
    }

    if (args[0] === 'show') return { status: 0, stdout: show };
    if (args[0] === 'diff') return { status: 0, stdout: diff };
    if (args[0] === 'ls-files')
      return { status: 0, stdout: untracked.map((p) => p + NUL).join('') };
    if (args[0] === 'ls-tree') return { status: 0, stdout: '' };

    return { status: 1, stdout: '' };
  };

  return { commands, git };
}

/** Runs one request against a recorder, with the graph pass switched off. */
function run(request: ChangeRequest, rec: Recorder) {
  return analyzeChange(request, { git: rec.git, features: FEATURES, graph: null });
}

// ============================================================================

describe('the seven modes issue the right git commands', () => {
  it('reads HEAD for the latest commit, and asks for no ref catalogue', () => {
    const rec = recorder({ show: nameStatus([['M', 'lib/resume/parse.ts']]) });
    const result = run({ mode: 'latest' }, rec);

    expect(result.error).toBeNull();
    expect(result.scope.mode).toBe('latest');
    expect(result.features.map((f) => f.id)).toEqual(['resume']);

    // The mode names no revision, so nothing should have gone looking for one.
    expect(rec.commands.some((args) => args[0] === 'for-each-ref')).toBe(false);
  });

  it('reads tracked and untracked changes for the working tree', () => {
    const rec = recorder({
      diff: nameStatus([['M', 'lib/resume/parse.ts']]),
      untracked: ['lib/cover/new-file.ts'],
    });
    const result = run({ mode: 'working-tree' }, rec);

    expect(result.scope.targetIsWorkingTree).toBe(true);
    expect(result.files.map((f) => f.path).sort()).toEqual([
      'lib/cover/new-file.ts',
      'lib/resume/parse.ts',
    ]);
    // An untracked file has no status code of its own; it is an addition.
    expect(result.files.find((f) => f.path.endsWith('new-file.ts'))?.status).toBe('added');
    expect(result.scope.limitations.join(' ')).toContain('untracked');
  });

  it('shows one chosen commit against its parent', () => {
    const rec = recorder({ show: nameStatus([['M', 'lib/cover/build.ts']]) });
    const result = run({ mode: 'commit', target: TARGET_SHA }, rec);

    expect(result.error).toBeNull();
    expect(result.scope.target?.sha).toBe(TARGET_SHA);
    const shown = rec.commands.find((args) => args[0] === 'show');
    expect(shown?.at(-1)).toBe(TARGET_SHA);
  });

  it('diffs two commits as two argv entries, never as a range string', () => {
    const rec = recorder({ diff: nameStatus([['M', 'lib/resume/parse.ts']]) });
    const result = run({ mode: 'commit-range', base: BASE_SHA, target: TARGET_SHA }, rec);

    expect(result.error).toBeNull();
    const diff = rec.commands.find((args) => args[0] === 'diff');
    expect(diff?.slice(-2)).toEqual([BASE_SHA, TARGET_SHA]);
    for (const token of diff ?? []) expect(token).not.toContain('..');
  });

  it('diffs two branches by their resolved object names', () => {
    const rec = recorder({ diff: nameStatus([['M', 'lib/cover/build.ts']]) });
    const result = run({ mode: 'branch-range', base: 'main', target: 'feature/x' }, rec);

    expect(result.error).toBeNull();
    expect(result.scope.base?.token).toBe('main');
    expect(result.scope.target?.token).toBe('feature/x');
    // Resolved shas reach git, not the names the caller typed.
    expect(rec.commands.find((args) => args[0] === 'diff')?.slice(-2)).toEqual([
      BASE_SHA,
      TARGET_SHA,
    ]);
  });

  it('compares the current branch with the default through their merge base', () => {
    const rec = recorder({ diff: nameStatus([['A', 'lib/resume/new.ts']]) });
    const result = run({ mode: 'branch-vs-default' }, rec);

    expect(result.error).toBeNull();
    expect(result.scope.base?.token).toBe('main');
    expect(rec.commands.some((args) => args[0] === 'merge-base')).toBe(true);
    expect(rec.commands.find((args) => args[0] === 'diff')?.slice(-2)).toEqual([
      FORK_SHA,
      TARGET_SHA,
    ]);
  });

  it('diffs from the merge base when asked what a branch gained', () => {
    const rec = recorder({ diff: nameStatus([['M', 'lib/resume/parse.ts']]) });
    const result = run({ mode: 'merge-base', base: 'main', target: 'feature/x' }, rec);

    expect(result.error).toBeNull();
    expect(rec.commands.find((args) => args[0] === 'diff')?.slice(-2)).toEqual([
      FORK_SHA,
      TARGET_SHA,
    ]);
  });
});

describe('file statuses survive every mode', () => {
  it('reports added, modified, deleted and renamed', () => {
    const rec = recorder({
      diff: nameStatus([
        ['A', 'lib/resume/added.ts'],
        ['M', 'lib/resume/modified.ts'],
        ['D', 'lib/resume/deleted.ts'],
        ['R100', 'lib/resume/old.ts', 'lib/resume/new.ts'],
      ]),
    });
    const result = run({ mode: 'commit-range', base: BASE_SHA, target: TARGET_SHA }, rec);

    expect(result.files.map((f) => f.status)).toEqual(['added', 'modified', 'deleted', 'renamed']);
    // A rename carries both paths, and is reported by its new one.
    const renamed = result.files.find((f) => f.status === 'renamed');
    expect(renamed?.path).toBe('lib/resume/new.ts');
    expect(renamed?.previousPath).toBe('lib/resume/old.ts');
  });
});

describe('a caller-supplied revision is validated before git sees it', () => {
  const hostile = [
    '--upload-pack=touch /tmp/pwned',
    'main..HEAD',
    '../../etc/passwd',
    'main; rm -rf /',
    'main`whoami`',
    'HEAD^',
    'main~3',
    '-f',
    '',
  ];

  it.each(hostile)('refuses %j without running a command for it', (token) => {
    const rec = recorder({});
    const result = run({ mode: 'commit', target: token }, rec);

    expect(result.error).toBe('unknown-revision');
    // The token must never *be* an argument. Compared whole rather than as a
    // substring: `--format` legitimately contains `-f`, and a substring test
    // would fail on git's own flags while proving nothing about the token.
    for (const args of rec.commands) {
      expect(args, `${token} reached: ${args.join(' ')}`).not.toContain(token);
    }
    // Nor may it appear inside a composed argument, such as a rev-parse
    // verify target, which is the one place a token is interpolated.
    for (const args of rec.commands) {
      for (const arg of args) {
        if (token !== '' && arg.includes('^{commit}')) expect(arg).not.toContain(token);
      }
    }
  });

  it('refuses a name this repository does not have', () => {
    const rec = recorder({ branches: ['main'] });
    const result = run({ mode: 'branch-range', base: 'main', target: 'no-such-branch' }, rec);

    expect(result.error).toBe('unknown-revision');
    expect(result.detail).toContain('no-such-branch');
  });

  it('accepts only the shapes a ref can actually have', () => {
    expect(isSafeRefToken('main')).toBe(true);
    expect(isSafeRefToken('feature/a-b_c.1')).toBe(true);
    expect(isSafeRefToken('origin/main')).toBe(true);
    expect(isSafeRefToken('a'.repeat(40))).toBe(true);

    expect(isSafeRefToken('-f')).toBe(false);
    expect(isSafeRefToken('a..b')).toBe(false);
    expect(isSafeRefToken('a^')).toBe(false);
    expect(isSafeRefToken('a~1')).toBe(false);
    expect(isSafeRefToken('a:b')).toBe(false);
    expect(isSafeRefToken('a b')).toBe(false);
    expect(isSafeRefToken(42)).toBe(false);
    expect(isSafeRefToken(null)).toBe(false);
  });
});

describe('modes that cannot run say why', () => {
  it('reports when two revisions share no history', () => {
    const rec = recorder({ mergeBase: null });
    const result = run({ mode: 'merge-base', base: 'main', target: 'feature/x' }, rec);

    expect(result.error).toBe('no-merge-base');
    expect(result.summary.changedFiles).toBe(0);
  });

  it('reports when there is no default branch to compare against', () => {
    const rec = recorder({ branches: ['feature/x'] });
    const result = run({ mode: 'branch-vs-default' }, rec);

    expect(result.error).toBe('no-default-branch');
  });

  it('carries a scope even on a failure', () => {
    const rec = recorder({ branches: ['feature/x'] });
    const result = run({ mode: 'branch-vs-default' }, rec);

    expect(result.scope.mode).toBe('branch-vs-default');
    expect(result.scope.analyzedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });
});

describe('git stays read-only across every mode', () => {
  it('runs no command that could change the repository', () => {
    const forbidden = [
      'checkout',
      'reset',
      'clean',
      'stash',
      'commit',
      'merge',
      'rebase',
      'push',
      'fetch',
      'pull',
      'add',
      'rm',
      'mv',
      'apply',
      'restore',
      'cherry-pick',
    ];

    const requests: ChangeRequest[] = [
      { mode: 'latest' },
      { mode: 'working-tree' },
      { mode: 'commit', target: TARGET_SHA },
      { mode: 'commit-range', base: BASE_SHA, target: TARGET_SHA },
      { mode: 'branch-range', base: 'main', target: 'feature/x' },
      { mode: 'branch-vs-default' },
      { mode: 'merge-base', base: 'main', target: 'feature/x' },
    ];

    for (const request of requests) {
      const rec = recorder({});
      run(request, rec);
      for (const args of rec.commands) {
        expect(forbidden, `${request.mode} ran: ${args.join(' ')}`).not.toContain(args[0]);
      }
    }
  });
});

describe('the dependency graph corresponds to the revision analysed', () => {
  // Two trees for one path: what the file imported then, and what it imports
  // now. A graph built from the wrong one answers the wrong question.
  const THEN = {
    'lib/resume/parse.ts': "import { old } from '../legacy/old';\nexport const parse = old;\n",
    'lib/legacy/old.ts': 'export const old = 1;\n',
  };
  const NOW = {
    'lib/resume/parse.ts':
      "import { fresh } from '../modern/fresh';\nexport const parse = fresh;\n",
    'lib/modern/fresh.ts': 'export const fresh = 1;\n',
  };

  it('builds a graph from the revision’s own source, not the working tree', () => {
    const rec = recorder({});
    const built = buildRevisionGraph(rec.git, '/repo', TARGET_SHA, {
      files: Object.keys(THEN),
      sources: THEN,
    });

    expect(built.graph).not.toBeNull();
    expect(built.graph?.modules.has('lib/legacy/old.ts')).toBe(true);
    expect(built.graph?.modules.has('lib/modern/fresh.ts')).toBe(false);

    // The same builder over today's tree gives the other answer, which is
    // exactly why the revision one has to exist.
    const today = buildModuleGraph({ files: Object.keys(NOW), sources: NOW });
    expect(today.modules.has('lib/modern/fresh.ts')).toBe(true);
    expect(today.modules.has('lib/legacy/old.ts')).toBe(false);
  });

  it('reports rather than throws when a revision holds no readable source', () => {
    const rec = recorder({});
    const built = buildRevisionGraph(rec.git, '/repo', TARGET_SHA, { files: [], sources: {} });

    expect(built.graph).toBeNull();
    expect(built.unavailable).toContain('no TypeScript file');
  });

  it('says that the coverage map is the current one, whatever the revision', () => {
    const rec = recorder({ diff: nameStatus([['M', 'lib/resume/parse.ts']]) });
    const result = run({ mode: 'commit-range', base: BASE_SHA, target: TARGET_SHA }, rec);

    expect(result.scope.mapFidelity).toBe('current-map');
    expect(result.scope.limitations.join(' ')).toContain(
      'coverage map as it exists in the working tree'
    );
  });

  it('warns when HEAD is analysed with an unclean working tree', () => {
    const rec = recorder({ show: nameStatus([['M', 'lib/resume/parse.ts']]), dirty: true });
    // No graph override here: the real decision path has to run.
    const result = analyzeChange(
      { mode: 'latest' },
      { git: rec.git, features: FEATURES, repoRoot: '/nonexistent-repo-root' }
    );

    expect(result.scope.limitations.join(' ')).toContain('uncommitted changes');
  });
});
