'use client';

import { useCallback, useEffect, useState } from 'react';

import type { ChangeAnalysis, ChangeMode, RevisionCatalog } from '../drift/change-types';

import { platformAction } from './action-styles';
import { ChangeAnalysisResult, DriftChangePanel } from './drift-change-panel';

/**
 * Change Intelligence (P0).
 *
 * The seven analyses the server supports, driven entirely from the browser.
 * Everything rendered comes back from `/analyze` already resolved against the
 * coverage map; this component maps no path to a feature, walks no graph and
 * computes no number of its own. The result is rendered by
 * `ChangeAnalysisResult`, which the original panel also uses, so the two
 * surfaces cannot drift apart in how an analysis looks.
 *
 * ## What it sends
 *
 * A mode from the closed list below, and at most two revision names chosen
 * from what `/refs` said this repository has. The server validates all three
 * again regardless — a selector that only ever offers real branch names is
 * convenience, not authorization, and the route refuses anything it did not
 * resolve itself.
 *
 * ## Searchable selectors
 *
 * A text input bound to a `datalist`. Native, so it filters as you type, is
 * reachable by keyboard, and is announced by a screen reader without this
 * component reimplementing any of that. A repository with two hundred recent
 * commits is searchable; one with fifty thousand is not sent in the first
 * place, because the server bounds the list.
 */

const REFS_ROUTE = '/api/admin/platform/drift/refs';
const ANALYZE_ROUTE = '/api/admin/platform/drift/analyze';

/** What each mode compares, and which selectors it needs. */
type ModeSpec = {
  id: ChangeMode;
  label: string;
  description: string;
  /** Which revision inputs to show, and what they pick from. */
  base: 'none' | 'branch' | 'commit';
  target: 'none' | 'branch' | 'commit';
};

const MODES: ModeSpec[] = [
  {
    id: 'latest',
    label: 'Latest commit',
    description: 'The newest commit on the current branch, against its parent.',
    base: 'none',
    target: 'none',
  },
  {
    id: 'working-tree',
    label: 'Uncommitted changes',
    description: 'Staged, unstaged and untracked files against HEAD. Ignored files are excluded.',
    base: 'none',
    target: 'none',
  },
  {
    id: 'commit',
    label: 'A chosen commit',
    description: 'One commit against its parent.',
    base: 'none',
    target: 'commit',
  },
  {
    id: 'commit-range',
    label: 'Between two commits',
    description: 'Two commits compared directly.',
    base: 'commit',
    target: 'commit',
  },
  {
    id: 'branch-range',
    label: 'Between two branches',
    description: 'Two branch tips compared directly, ignoring where they diverged.',
    base: 'branch',
    target: 'branch',
  },
  {
    id: 'branch-vs-default',
    label: 'This branch vs default',
    description: 'The current branch against main, since the two diverged.',
    base: 'none',
    target: 'none',
  },
  {
    id: 'merge-base',
    label: 'Since branches diverged',
    description: 'Everything the target gained since it last shared history with the base.',
    base: 'branch',
    target: 'branch',
  },
];

function specFor(mode: ChangeMode): ModeSpec {
  return MODES.find((entry) => entry.id === mode) ?? MODES[0];
}

/** A short, local rendering of an ISO timestamp. */
function when(iso: string | null): string {
  if (iso === null) return 'never';
  const parsed = new Date(iso);
  return Number.isNaN(parsed.getTime()) ? iso : parsed.toLocaleString();
}

/** One revision input, backed by a native searchable list. */
function RevisionPicker({
  id,
  label,
  kind,
  value,
  catalog,
  onChange,
}: {
  id: string;
  label: string;
  kind: 'branch' | 'commit';
  value: string;
  catalog: RevisionCatalog | null;
  onChange: (next: string) => void;
}) {
  const listId = `${id}-options`;

  const options =
    kind === 'branch'
      ? [...(catalog?.branches ?? []), ...(catalog?.remotes ?? [])].map((ref) => ({
          value: ref.name,
          hint: `${ref.shortSha} — ${ref.subject}`,
        }))
      : (catalog?.commits ?? []).map((commit) => ({
          value: commit.sha,
          hint: `${commit.shortSha} — ${commit.subject}`,
        }));

  return (
    <div className="flex-1">
      <label htmlFor={id} className="text-xs font-medium text-muted-foreground">
        {label}
      </label>
      <input
        id={id}
        list={listId}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        placeholder={kind === 'branch' ? 'Branch or remote-tracking ref' : 'Commit'}
        autoComplete="off"
        spellCheck={false}
        className="mt-1 w-full rounded-lg border bg-background px-3 py-2 font-mono text-xs"
      />
      <datalist id={listId}>
        {options.map((option) => (
          <option key={option.value} value={option.value} label={option.hint} />
        ))}
      </datalist>
    </div>
  );
}

/**
 * Both change surfaces, stacked.
 *
 * The Drift page is a thin shim by rule — it passes slots and carries no
 * markup of its own — so the decision to show these two together is made
 * here, in the UI layer, rather than by wrapping them in a div on the route.
 */
export function ChangeIntelligenceSection() {
  return (
    <div className="space-y-4">
      <ChangeIntelligencePanel />
      {/* The original single-mode panel: one click, no selectors, still the
          fastest way to ask about HEAD. */}
      <DriftChangePanel />
    </div>
  );
}

export function ChangeIntelligencePanel() {
  const [catalog, setCatalog] = useState<RevisionCatalog | null>(null);
  const [catalogError, setCatalogError] = useState<string | null>(null);
  const [mode, setMode] = useState<ChangeMode>('latest');
  const [base, setBase] = useState('');
  const [target, setTarget] = useState('');
  const [analysis, setAnalysis] = useState<ChangeAnalysis | null>(null);
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const loadCatalog = useCallback(async () => {
    try {
      const response = await fetch(REFS_ROUTE);
      const payload = (await response.json().catch(() => null)) as
        | RevisionCatalog
        | { error?: string }
        | null;

      if (payload !== null && 'branches' in payload) {
        setCatalog(payload);
        setCatalogError(null);
        return;
      }

      setCatalogError(
        (payload as { error?: string } | null)?.error ??
          `This repository's branches could not be read (HTTP ${response.status}).`
      );
    } catch (caught) {
      setCatalogError(
        caught instanceof Error ? caught.message : 'The branch list could not be requested.'
      );
    }
  }, []);

  useEffect(() => {
    void loadCatalog();
  }, [loadCatalog]);

  const spec = specFor(mode);

  async function analyze() {
    setRunning(true);
    setError(null);
    try {
      const body: { mode: ChangeMode; base?: string; target?: string } = { mode };
      if (spec.base !== 'none' && base.trim() !== '') body.base = base.trim();
      if (spec.target !== 'none' && target.trim() !== '') body.target = target.trim();

      const response = await fetch(ANALYZE_ROUTE, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });

      const payload = (await response.json().catch(() => null)) as
        | ChangeAnalysis
        | { error?: string }
        | null;

      if (payload !== null && 'summary' in payload) {
        setAnalysis(payload);
        return;
      }

      setAnalysis(null);
      setError(
        (payload as { error?: string } | null)?.error ??
          `The analysis could not be run (HTTP ${response.status}).`
      );
    } catch (caught) {
      setAnalysis(null);
      setError(caught instanceof Error ? caught.message : 'The request could not be sent.');
    } finally {
      setRunning(false);
    }
  }

  const missingRevision =
    (spec.base !== 'none' && base.trim() === '') ||
    (spec.target !== 'none' && target.trim() === '');

  return (
    <section className="rounded-xl border bg-card p-5 shadow-sm">
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="text-sm font-semibold">Change Intelligence</h3>
        <span className="inline-flex items-center rounded-full bg-muted px-2.5 py-1 text-xs font-medium text-muted-foreground">
          Read-only
        </span>
      </div>
      <p className="mt-1 max-w-3xl text-sm text-muted-foreground">
        Analyse any commit, branch comparison or your uncommitted work, and see which mapped
        features and existing tests the change reaches. Nothing here fetches, checks out or modifies
        the repository.
      </p>

      {/* ---------------------------------------------------------------- */}
      {/* Where we are                                                      */}
      {/* ---------------------------------------------------------------- */}

      <div className="mt-4 rounded-lg border bg-background px-3 py-2 text-xs">
        {catalogError !== null ? (
          <p role="status" className="text-muted-foreground">
            {catalogError}
          </p>
        ) : catalog === null ? (
          <p className="text-muted-foreground">Reading this repository&rsquo;s branches…</p>
        ) : (
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
            <span>
              <span className="text-muted-foreground">Branch: </span>
              <code className="font-mono">{catalog.currentBranch ?? 'detached HEAD'}</code>
            </span>
            <span>
              <span className="text-muted-foreground">HEAD: </span>
              <code className="font-mono">{catalog.head?.shortSha ?? '—'}</code>{' '}
              <span className="text-muted-foreground">{catalog.head?.subject ?? ''}</span>
            </span>
            <span
              className={
                catalog.dirty ? 'text-amber-600 dark:text-amber-400' : 'text-muted-foreground'
              }
            >
              {catalog.dirty ? 'Uncommitted changes present' : 'Working tree clean'}
            </span>
          </div>
        )}
      </div>

      {catalog !== null && catalog.remotes.length > 0 && (
        <p className="mt-2 text-xs text-muted-foreground">
          Remote-tracking branches are a local copy taken at the last fetch (
          {when(catalog.lastFetchedAt)}
          ). Nothing here fetches, so commits pushed to the remote since then are not visible to
          this analysis.
        </p>
      )}

      {/* ---------------------------------------------------------------- */}
      {/* What to analyse                                                   */}
      {/* ---------------------------------------------------------------- */}

      <div className="mt-4">
        <label
          htmlFor="change-mode"
          className="text-xs font-medium uppercase tracking-wide text-muted-foreground"
        >
          Analysis mode
        </label>
        <select
          id="change-mode"
          value={mode}
          onChange={(event) => {
            setMode(event.target.value as ChangeMode);
            setAnalysis(null);
            setError(null);
          }}
          className="mt-1 w-full rounded-lg border bg-background px-3 py-2 text-sm sm:max-w-sm"
        >
          {MODES.map((entry) => (
            <option key={entry.id} value={entry.id}>
              {entry.label}
            </option>
          ))}
        </select>
        <p className="mt-1 text-xs text-muted-foreground">{spec.description}</p>
      </div>

      {(spec.base !== 'none' || spec.target !== 'none') && (
        <div className="mt-3 flex flex-col gap-3 sm:flex-row">
          {spec.base !== 'none' && (
            <RevisionPicker
              id="change-base"
              label={mode === 'merge-base' ? 'Base (diverged from)' : 'Base (older side)'}
              kind={spec.base}
              value={base}
              catalog={catalog}
              onChange={setBase}
            />
          )}
          {spec.target !== 'none' && (
            <RevisionPicker
              id="change-target"
              label={spec.base === 'none' ? 'Commit' : 'Target (newer side)'}
              kind={spec.target}
              value={target}
              catalog={catalog}
              onChange={setTarget}
            />
          )}
        </div>
      )}

      <div className="mt-4 flex flex-wrap items-center gap-3">
        <button
          type="button"
          onClick={() => void analyze()}
          disabled={running || missingRevision}
          className={platformAction({
            className: 'disabled:cursor-not-allowed disabled:opacity-60',
          })}
        >
          {running ? 'Analysing…' : 'Run analysis'}
        </button>
        {missingRevision && (
          <span className="text-xs text-muted-foreground">
            Choose {spec.base !== 'none' && base.trim() === '' ? 'a base' : ''}
            {spec.base !== 'none' &&
            base.trim() === '' &&
            spec.target !== 'none' &&
            target.trim() === ''
              ? ' and '
              : ''}
            {spec.target !== 'none' && target.trim() === '' ? 'a target' : ''} revision to run this
            mode.
          </span>
        )}
      </div>

      {/* ---------------------------------------------------------------- */}
      {/* States                                                            */}
      {/* ---------------------------------------------------------------- */}

      {running && (
        <p role="status" className="mt-3 text-sm text-muted-foreground">
          Reading the comparison and building the dependency graph for it. A revision other than the
          working tree is parsed from its own source, which takes a moment.
        </p>
      )}

      {error !== null && (
        <div
          className="mt-3 rounded-lg border border-amber-500/30 bg-amber-500/5 px-3 py-2"
          role="status"
        >
          <p className="text-sm">{error}</p>
        </div>
      )}

      {analysis !== null && (
        <div className="mt-5">
          <div className="rounded-lg border bg-background px-3 py-2">
            <p className="text-sm">
              <span className="text-muted-foreground">Analysed: </span>
              {analysis.scope.label}
            </p>
            <p className="mt-0.5 text-xs text-muted-foreground">
              {when(analysis.scope.analyzedAt)} · dependency graph from{' '}
              {analysis.scope.graphSource === 'working-tree'
                ? 'the working tree'
                : analysis.scope.graphSource === 'revision'
                  ? `revision ${analysis.scope.graphRevision?.slice(0, 7) ?? ''}`
                  : 'no graph — dependency impact was not computed'}
            </p>
          </div>

          {analysis.scope.limitations.length > 0 && (
            <div className="mt-3 rounded-lg border border-sky-500/30 bg-sky-500/5 px-3 py-2">
              <h4 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                Where this answer is incomplete
              </h4>
              <ul className="mt-1 space-y-1">
                {analysis.scope.limitations.map((limitation) => (
                  <li key={limitation} className="text-xs text-muted-foreground">
                    {limitation}
                  </li>
                ))}
              </ul>
            </div>
          )}

          {analysis.error !== null ? (
            <div className="mt-3 rounded-lg border border-amber-500/30 bg-amber-500/5 px-3 py-2">
              <p className="text-sm">
                <span className="font-medium">{analysis.error}</span> — {analysis.detail}
              </p>
            </div>
          ) : analysis.files.length === 0 ? (
            <p className="mt-3 text-sm text-muted-foreground">
              git reports no file change for this comparison, so there is nothing to attribute.
            </p>
          ) : (
            <ChangeAnalysisResult analysis={analysis} heading="Result" />
          )}
        </div>
      )}
    </section>
  );
}
