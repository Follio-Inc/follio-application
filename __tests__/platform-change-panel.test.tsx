/**
 * The Change Intelligence panel (P0).
 *
 * Rendered rather than described where rendering can answer the question.
 * The suite runs in a node environment with no DOM library, so interaction
 * is asserted the way the rest of this platform's panel tests do it: the
 * first paint is rendered, and the branches that only a click can reach are
 * asserted against the component's own source.
 */

import { readFileSync } from 'node:fs';
import path from 'node:path';

import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import { ChangeIntelligencePanel } from '@/_admin-panel/platform/ui/change-intelligence-panel';

const PANEL = '_admin-panel/platform/ui/change-intelligence-panel.tsx';
const source = readFileSync(path.join(process.cwd(), PANEL), 'utf8');

describe('the first paint', () => {
  const html = renderToStaticMarkup(<ChangeIntelligencePanel />);

  it('offers all seven analysis modes', () => {
    for (const label of [
      'Latest commit',
      'Uncommitted changes',
      'A chosen commit',
      'Between two commits',
      'Between two branches',
      'This branch vs default',
      'Since branches diverged',
    ]) {
      expect(html).toContain(label);
    }
  });

  it('shows a loading state for the repository it has not read yet', () => {
    // The catalogue is fetched after mount, so the first paint must say so
    // rather than rendering an empty branch name as though it were the answer.
    expect(html).toContain('Reading this repository');
  });

  it('starts on the mode that needs no revision, with the button enabled', () => {
    expect(html).toContain('Run analysis');
    expect(html).not.toContain('disabled=""');
  });

  it('names no result before anything has been analysed', () => {
    expect(html).not.toContain('Result');
    expect(html).not.toContain('Changed files');
  });

  it('labels its controls for a screen reader', () => {
    expect(html).toContain('for="change-mode"');
    expect(html).toContain('id="change-mode"');
  });
});

describe('what the panel sends', () => {
  it('posts a mode and at most two revisions, and nothing else', () => {
    expect(source).toMatch(/const body: \{ mode: ChangeMode; base\?: string; target\?: string \}/);
    expect(source).toContain("method: 'POST'");
    // A revision is only included when the chosen mode has a slot for it.
    expect(source).toMatch(/if \(spec\.base !== 'none' && base\.trim\(\) !== ''\)/);
    expect(source).toMatch(/if \(spec\.target !== 'none' && target\.trim\(\) !== ''\)/);
  });

  it('computes no impact of its own', () => {
    // Everything shown comes back resolved. A panel that walked a graph or
    // read the coverage map would be a second answer to the same question.
    expect(source).not.toMatch(/featuresCovering|COVERAGE_MAP|buildModuleGraph|importedBy/);
  });

  it('reuses the existing result renderer rather than restating it', () => {
    expect(source).toMatch(
      /import \{[^}]*ChangeAnalysisResult[^}]*\} from '\.\/drift-change-panel'/
    );
    expect(source).toContain('<ChangeAnalysisResult');
  });
});

describe('the states a run moves through', () => {
  it('has a distinct branch for loading, error, empty and success', () => {
    expect(source).toMatch(/\{running && \(/);
    expect(source).toMatch(/\{error !== null && \(/);
    expect(source).toMatch(/analysis\.files\.length === 0 \?/);
    expect(source).toMatch(/<ChangeAnalysisResult analysis=\{analysis\}/);
  });

  it('blocks the button until a mode has the revisions it needs', () => {
    expect(source).toMatch(/const missingRevision =/);
    expect(source).toMatch(/disabled=\{running \|\| missingRevision\}/);
  });

  it('shows the scope and the time of every analysis', () => {
    expect(source).toContain('analysis.scope.label');
    expect(source).toContain('analysis.scope.analyzedAt');
    expect(source).toContain('analysis.scope.graphSource');
  });

  it('surfaces the server’s limitations instead of inventing its own', () => {
    expect(source).toContain('analysis.scope.limitations');
    expect(source).toContain('Where this answer is incomplete');
    // The panel must not decide what is incomplete; it only renders what the
    // server already said.
    expect(source).not.toMatch(/limitations\.push|limitations = \[/);
  });

  it('says how stale the remote-tracking copy is, and never fetches', () => {
    expect(source).toContain('lastFetchedAt');
    expect(source).toContain('Nothing here fetches');
    expect(source).not.toMatch(/'fetch'|git fetch/);
  });
});
