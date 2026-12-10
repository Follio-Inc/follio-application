/**
 * Git revision discovery, validation and reading (Change Intelligence, P0).
 *
 * **Server-only**: spawns git. Nothing here parses a diff or maps a path to a
 * feature — `change-analysis.ts` does that, and this module deliberately
 * depends on nothing in it, so the two can be read and tested apart.
 *
 * ## Why this file exists
 *
 * `analyzeLatestChange` supported exactly one analysis, `HEAD`, and took no
 * input at all. That is what made it safe: there was no caller-supplied value
 * to validate, because there was no caller-supplied value. Supporting seven
 * modes means accepting revisions from a browser, and the note in
 * `change-analysis.ts` already said what that would require — "a validated,
 * server-side allowlist, not a passthrough". This is that allowlist.
 *
 * ## The rule a revision must pass
 *
 * A token is accepted only if it is **either**:
 *
 * 1. an exact member of the set of ref names this repository actually has, as
 *    `git for-each-ref` reports them — not a pattern match, not a prefix, the
 *    whole string; **or**
 * 2. a hex object name of 7-40 characters that `git rev-parse --verify
 *    <token>^{commit}` resolves to a commit.
 *
 * Anything else is refused before it reaches an argv. A syntactic pre-filter
 * runs first so a hostile token is rejected without being handed to git at
 * all: no leading dash (which git would read as an option), no whitespace, no
 * range or arithmetic syntax, and nothing outside a conservative character
 * set.
 *
 * Ranges are never spelled as one token. A range string is something git
 * would parse; this module passes base and target as **two separate argv
 * entries** so there is no range syntax for a value to hide inside.
 *
 * ## Read-only, structurally
 *
 * Every command below is `for-each-ref`, `rev-parse`, `rev-list`, `log`,
 * `diff`, `show`, `status`, `ls-files`, `ls-tree`, `cat-file` or
 * `merge-base`. Nothing fetches, checks out, resets, cleans, stashes, adds,
 * commits, merges or rebases, and nothing writes to the repository, the index
 * or the working tree. A test asserts that command allowlist.
 */

import { spawnSync } from 'node:child_process';
import { statSync } from 'node:fs';

import { SOURCE_ROOTS } from '../scan/source-facts';

/** One git invocation's result. `stdout` only; stderr is never surfaced. */
export type GitResult = { status: number | null; stdout: string };

/**
 * Runs one git command.
 *
 * `input` is written to the child's stdin, which only `cat-file --batch`
 * uses. The seam exists so tests drive the parsers with recorded output
 * instead of needing a repository shaped a particular way.
 */
export type GitRunner = (args: string[], input?: string) => GitResult;

/** The real runner. The only thing in this module that spawns. */
export function createGitRunner(repoRoot: string): GitRunner {
  return (args, input) => {
    const result = spawnSync('git', args, {
      cwd: repoRoot,
      encoding: 'utf8',
      windowsHide: true,
      input,
      // A revision touching thousands of files should truncate, not wedge.
      maxBuffer: 64 * 1024 * 1024,
    });
    return { status: result.status, stdout: `${result.stdout ?? ''}` };
  };
}

/**
 * Field separators for `--format` output.
 *
 * Two of them, because git's two format dialects spell a literal byte
 * differently and silently emit the other one as text:
 *
 * - `log` and `show` take `%x00`, the form `change-analysis.ts` already uses.
 * - `for-each-ref` takes `%00`; given `%x00` it prints those four characters
 *   and every field lands in one unsplit string.
 *
 * Verified against real output rather than assumed. A single constant here
 * would parse one of the two commands into nothing at all.
 */
const UNIT_ESCAPE = '%x00';
const REF_UNIT_ESCAPE = '%00';
const UNIT = '\u0000';

/* ===========================================================================
 * Validation
 * ======================================================================== */

/**
 * Whether a token is *shaped* like something we would ever pass to git.
 *
 * Syntax only — it says nothing about whether the ref exists. Both checks
 * must pass; this one runs first so a hostile value never reaches an argv.
 */
export function isSafeRefToken(token: unknown): token is string {
  if (typeof token !== 'string') return false;
  if (token.length === 0 || token.length > 255) return false;
  // A leading dash would be read as an option, whatever follows it.
  if (token.startsWith('-')) return false;
  // Range and arithmetic syntax: this module never needs either, because a
  // comparison is two argv entries rather than one range token.
  if (token.includes('..') || token.includes('~') || token.includes('^')) return false;
  if (token.includes(':')) return false;
  // Conservative set: what a branch, tag or object name is actually made of.
  return /^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(token);
}

/** A 7-40 character hex object name. */
function looksLikeObjectName(token: string): boolean {
  return /^[0-9a-f]{7,40}$/.test(token);
}

/* ===========================================================================
 * Discovery
 * ======================================================================== */

export type RefKind = 'branch' | 'remote' | 'tag';

/** One ref this repository has, as `for-each-ref` reports it. */
export type GitRef = {
  name: string;
  kind: RefKind;
  sha: string;
  shortSha: string;
  subject: string;
  committedAt: string;
  /** True for the branch HEAD is on. */
  isCurrent: boolean;
};

/** One commit, for the commit picker. */
export type GitCommit = {
  sha: string;
  shortSha: string;
  subject: string;
  author: string;
  committedAt: string;
};

export type RepositoryRefs = {
  currentBranch: string | null;
  head: GitCommit | null;
  branches: GitRef[];
  remotes: GitRef[];
  tags: GitRef[];
  recentCommits: GitCommit[];
  /** Whether the working tree has staged, unstaged or untracked changes. */
  dirty: boolean;
  /**
   * What the default branch resolves to here, for the "branch vs main" mode.
   * Null when the repository has neither `main` nor `origin/main`.
   */
  defaultBranch: string | null;
};

function parseRefLines(stdout: string, kind: RefKind, current: string | null): GitRef[] {
  const refs: GitRef[] = [];
  for (const line of stdout.split('\n')) {
    if (line.trim() === '') continue;
    const [name, sha, shortSha, committedAt, ...rest] = line.split(UNIT);
    if (!name || !/^[0-9a-f]{40}$/.test(`${sha}`)) continue;
    // A remote HEAD is a symbolic pointer, not a branch anyone analyses.
    if (kind === 'remote' && name.endsWith('/HEAD')) continue;
    refs.push({
      name,
      kind,
      sha,
      shortSha: `${shortSha}`,
      subject: rest.join(UNIT),
      committedAt: `${committedAt}`,
      isCurrent: kind === 'branch' && name === current,
    });
  }
  return refs;
}

function parseCommitLines(stdout: string): GitCommit[] {
  const commits: GitCommit[] = [];
  for (const line of stdout.split('\n')) {
    if (line.trim() === '') continue;
    const [sha, shortSha, committedAt, author, ...rest] = line.split(UNIT);
    if (!/^[0-9a-f]{40}$/.test(`${sha}`)) continue;
    commits.push({
      sha,
      shortSha: `${shortSha}`,
      committedAt: `${committedAt}`,
      author: `${author}`,
      subject: rest.join(UNIT),
    });
  }
  return commits;
}

/**
 * Every ref and recent commit a selector can offer.
 *
 * `commitLimit` bounds the commit list: a repository with fifty thousand
 * commits must not send fifty thousand rows to a browser, and a picker that
 * searches the most recent few hundred is what the modes actually need.
 */
export function listRepositoryRefs(git: GitRunner, commitLimit = 200): RepositoryRefs {
  const branchName = git(['rev-parse', '--abbrev-ref', 'HEAD']);
  const current =
    branchName.status === 0 && branchName.stdout.trim() !== 'HEAD'
      ? branchName.stdout.trim()
      : null;

  const format = `%(refname:short)${REF_UNIT_ESCAPE}%(objectname)${REF_UNIT_ESCAPE}%(objectname:short)${REF_UNIT_ESCAPE}%(committerdate:iso-strict)${REF_UNIT_ESCAPE}%(contents:subject)`;

  const localRefs = git(['for-each-ref', `--format=${format}`, 'refs/heads']);
  const remoteRefs = git(['for-each-ref', `--format=${format}`, 'refs/remotes']);
  const tagRefs = git(['for-each-ref', `--format=${format}`, 'refs/tags']);

  const commits = git([
    'log',
    '--no-color',
    `--max-count=${Math.max(1, Math.min(1000, commitLimit))}`,
    `--format=%H${UNIT_ESCAPE}%h${UNIT_ESCAPE}%cI${UNIT_ESCAPE}%an${UNIT_ESCAPE}%s`,
    'HEAD',
  ]);

  const status = git(['status', '--porcelain']);
  const branches = parseRefLines(localRefs.stdout, 'branch', current);
  const remotes = parseRefLines(remoteRefs.stdout, 'remote', current);

  const defaultBranch =
    branches.find((ref) => ref.name === 'main')?.name ??
    remotes.find((ref) => ref.name === 'origin/main')?.name ??
    branches.find((ref) => ref.name === 'master')?.name ??
    remotes.find((ref) => ref.name === 'origin/master')?.name ??
    null;

  const recentCommits = parseCommitLines(commits.stdout);

  return {
    currentBranch: current,
    head: recentCommits[0] ?? null,
    branches,
    remotes,
    tags: parseRefLines(tagRefs.stdout, 'tag', current),
    recentCommits,
    dirty: status.status === 0 && status.stdout.trim() !== '',
    defaultBranch,
  };
}

/**
 * When this repository last fetched, as the mtime of `FETCH_HEAD`.
 *
 * Remote-tracking refs are a local copy taken at that moment. They are not
 * the remote's current state, and this module never fetches to find out — so
 * the honest thing is to say when the copy was taken and let the reader
 * decide whether it is stale.
 */
export function lastFetchedAt(git: GitRunner): string | null {
  const located = git(['rev-parse', '--git-path', 'FETCH_HEAD']);
  if (located.status !== 0) return null;
  const file = located.stdout.trim();
  if (file === '') return null;
  try {
    return statSync(file).mtime.toISOString();
  } catch {
    return null;
  }
}

/* ===========================================================================
 * Resolution
 * ======================================================================== */

export type ResolvedRevision = {
  /** The token as supplied, once validated. */
  token: string;
  sha: string;
  shortSha: string;
  subject: string;
  /** The ref this token named, when it named one rather than an object. */
  ref: GitRef | null;
};

export type RevisionFailure = { ok: false; reason: 'malformed' | 'unknown'; detail: string };
export type RevisionOutcome = { ok: true; revision: ResolvedRevision } | RevisionFailure;

/**
 * Validates a caller-supplied revision and resolves it to a commit.
 *
 * `known` is the ref set this repository actually has. A token that is not an
 * exact member of it must be an object name, and must verify as a commit.
 */
export function resolveRevision(
  git: GitRunner,
  token: unknown,
  known: RepositoryRefs
): RevisionOutcome {
  if (!isSafeRefToken(token)) {
    return {
      ok: false,
      reason: 'malformed',
      detail:
        'A revision must be a branch, tag or commit name made of letters, digits, dot, dash, underscore or slash. Range and arithmetic syntax is not accepted here.',
    };
  }

  const refs = [...known.branches, ...known.remotes, ...known.tags];
  const named = refs.find((ref) => ref.name === token) ?? null;

  if (named === null && !looksLikeObjectName(token)) {
    return {
      ok: false,
      reason: 'unknown',
      detail: `No branch, tag or remote-tracking ref named ${token} exists in this repository, and it is not a commit id.`,
    };
  }

  // Even a token that matched a ref name is verified: the ref list and this
  // call are two reads, and the second is what the analysis actually uses.
  const verified = git(['rev-parse', '--verify', '-q', `${token}^{commit}`]);
  if (verified.status !== 0) {
    return {
      ok: false,
      reason: 'unknown',
      detail: `${token} does not resolve to a commit in this repository.`,
    };
  }

  const sha = verified.stdout.trim();
  if (!/^[0-9a-f]{40}$/.test(sha)) {
    return { ok: false, reason: 'unknown', detail: `${token} did not resolve to a commit id.` };
  }

  const described = git(['log', '-1', '--no-color', `--format=%h${UNIT_ESCAPE}%s`, sha]);
  const [shortSha, ...rest] = described.stdout.replace(/\n$/, '').split(UNIT);

  return {
    ok: true,
    revision: {
      token,
      sha,
      shortSha: `${shortSha}`,
      subject: rest.join(UNIT),
      ref: named,
    },
  };
}

/** The merge base of two commits, or null when they share no history. */
export function mergeBaseOf(git: GitRunner, a: string, b: string): string | null {
  const result = git(['merge-base', a, b]);
  if (result.status !== 0) return null;
  const sha = result.stdout.trim();
  return /^[0-9a-f]{40}$/.test(sha) ? sha : null;
}

/**
 * How far apart two commits are, counted both ways.
 *
 * The three-dot form asks git for the two sides of a symmetric difference,
 * which is the only place a range string appears in this module — and both
 * of its halves are object names this module resolved itself.
 */
export function aheadBehind(
  git: GitRunner,
  base: string,
  target: string
): { ahead: number; behind: number } | null {
  if (!/^[0-9a-f]{40}$/.test(base) || !/^[0-9a-f]{40}$/.test(target)) return null;

  const result = git(['rev-list', '--left-right', '--count', `${base}...${target}`]);
  if (result.status !== 0) return null;

  const [behind, ahead] = result.stdout
    .trim()
    .split(/\s+/)
    .map((value) => Number.parseInt(value, 10));

  if (!Number.isFinite(behind) || !Number.isFinite(ahead)) return null;
  return { ahead, behind };
}

/* ===========================================================================
 * Reading a revision's source
 * ======================================================================== */

/** Whether a path is one the module graph would ever hold. */
function isGraphEligible(relativePath: string): boolean {
  if (!/\.tsx?$/.test(relativePath)) return false;
  return SOURCE_ROOTS.some((root) => relativePath === root || relativePath.startsWith(`${root}/`));
}

/**
 * Every graph-eligible file a revision contains.
 *
 * Scoped to `SOURCE_ROOTS` by the same rule the working-tree walk uses, so a
 * revision graph covers the same ground as a working-tree one.
 */
export function listRevisionFiles(git: GitRunner, sha: string): string[] {
  const listed = git(['ls-tree', '-r', '--name-only', '-z', sha, '--', ...SOURCE_ROOTS]);
  if (listed.status !== 0) return [];
  return listed.stdout
    .split('\0')
    .filter((entry) => entry !== '' && isGraphEligible(entry))
    .sort();
}

/**
 * The content of every named path at a revision.
 *
 * One batch read for the whole list rather than one `git show` per file: a
 * revision holds roughly nine hundred eligible files here, and nine hundred
 * process spawns on Windows costs minutes where one costs well under a
 * second.
 *
 * The batch protocol is a header line of `<oid> <type> <size>`, then the
 * content, then a newline. `size` is in **bytes**, so content is sliced by
 * byte offset from a Buffer and decoded afterwards; slicing the decoded
 * string would misplace every boundary after the first non-ASCII character.
 */
export function readRevisionSources(
  repoRoot: string,
  sha: string,
  files: string[],
  batch?: (specs: string[]) => Buffer
): Record<string, string> {
  if (files.length === 0) return {};

  const specs = files.map((file) => `${sha}:${file}`);
  const stdout = batch
    ? batch(specs)
    : spawnSync('git', ['cat-file', '--batch'], {
        cwd: repoRoot,
        input: `${specs.join('\n')}\n`,
        windowsHide: true,
        maxBuffer: 256 * 1024 * 1024,
      }).stdout;

  if (!stdout) return {};

  const sources: Record<string, string> = {};
  let offset = 0;
  let index = 0;

  while (offset < stdout.length && index < files.length) {
    const newline = stdout.indexOf('\n', offset);
    if (newline === -1) break;

    const header = stdout.toString('utf8', offset, newline);
    offset = newline + 1;

    // A header ending in `missing` means the revision does not hold that
    // path. Skipped rather than guessed at: the file did not exist then.
    if (header.endsWith(' missing')) {
      index += 1;
      continue;
    }

    const size = Number.parseInt(header.split(' ')[2] ?? '', 10);
    if (!Number.isFinite(size)) break;

    sources[files[index]] = stdout.toString('utf8', offset, offset + size);
    // The body is followed by a newline the header did not count.
    offset += size + 1;
    index += 1;
  }

  return sources;
}

/* ===========================================================================
 * Diffs
 * ======================================================================== */

/**
 * A comparison, as raw `--name-status -z` stdout.
 *
 * Parsing belongs to `change-analysis.ts`, which already owns the record
 * shapes. Base and target are separate argv entries; see the range note above.
 */
export function diffNameStatus(git: GitRunner, base: string, target: string): GitResult {
  return git(['diff', '--no-color', '--name-status', '--find-renames', '-z', base, target]);
}

/** One commit against its parent, as raw `--name-status -z` stdout. */
export function showNameStatus(git: GitRunner, sha: string): GitResult {
  return git(['show', '--no-color', '--name-status', '--find-renames', '--format=', '-z', sha]);
}

/**
 * Everything the working tree has that `HEAD` does not: staged, unstaged and
 * untracked.
 *
 * Two reads rather than one status call, because they answer different
 * questions and mixing them loses information. The diff reports tracked
 * changes with git's own status codes and rename detection; the file listing
 * reports untracked files that are not ignored, which carry no status code
 * because git is not tracking them yet.
 */
export function workingTreeNameStatus(git: GitRunner): {
  tracked: GitResult;
  untracked: string[];
} {
  const tracked = git(['diff', '--no-color', '--name-status', '--find-renames', '-z', 'HEAD']);

  const others = git(['ls-files', '--others', '--exclude-standard', '-z']);
  const untracked =
    others.status === 0
      ? others.stdout
          .split('\0')
          .filter((entry) => entry !== '')
          .sort()
      : [];

  return { tracked, untracked };
}
