import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ fetchGitHubRepos: vi.fn(), fetchRepoReadme: vi.fn() }));

// The real database is never touched: get_github_repos only reads GitHub.
vi.mock('@/lib/db', () => ({ db: {} }));
vi.mock('@/services/github.service', () => ({ fetchGitHubRepos: mocks.fetchGitHubRepos }));
// Only the network call is faked; the website's README summary helper runs for real.
vi.mock('@/services/github-enhanced.service', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/github-enhanced.service')>()),
  fetchRepoReadme: mocks.fetchRepoReadme,
}));

import {
  GetGithubReadmeSchema,
  GetGithubReposSchema,
  githubErrorMessage,
  MAX_README_EXCERPT_LENGTH,
  readmeExcerpt,
  toGithubRepoView,
} from '@/lib/ai-connector/github-repos';
import { getConnectorGithubReadme, getConnectorGithubRepos } from '@/services/ai-connector.service';
import type { GitHubRepo } from '@/types';

function repo(name: string, stars: number, extra: Partial<GitHubRepo> = {}): GitHubRepo {
  return {
    id: stars,
    name,
    full_name: `octocat/${name}`,
    description: `${name} description`,
    html_url: `https://github.com/octocat/${name}`,
    homepage: null,
    language: 'TypeScript',
    stargazers_count: stars,
    forks_count: 0,
    topics: ['nextjs'],
    created_at: '2025-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:00:00Z',
    pushed_at: '2026-01-01T00:00:00Z',
    ...extra,
  };
}

describe('get_github_repos input', () => {
  it.each(['octocat', '@octocat', 'https://github.com/octocat', 'github.com/octocat/hello'])(
    'reads the username from %s',
    (username) => {
      expect(GetGithubReposSchema.parse({ username }).username).toBe('octocat');
    }
  );

  it('refuses blank and impossible usernames', () => {
    expect(GetGithubReposSchema.safeParse({ username: '  ' }).success).toBe(false);
    expect(GetGithubReposSchema.safeParse({ username: 'not a user!' }).success).toBe(false);
  });
});

describe('toGithubRepoView', () => {
  it('keeps what Claude needs for propose_project and cuts long descriptions', () => {
    const view = toGithubRepoView(
      repo('follio', 12, { description: 'x'.repeat(400), homepage: ' https://follio.app ' })
    );
    expect(view).toMatchObject({
      name: 'follio',
      repoUrl: 'https://github.com/octocat/follio',
      website: 'https://follio.app',
      language: 'TypeScript',
      topics: ['nextjs'],
      stars: 12,
    });
    expect(view.description).toHaveLength(300);
  });
});

describe('githubErrorMessage', () => {
  it('explains a missing user and GitHub rate limits', () => {
    expect(githubErrorMessage(new Error('GitHub API error: 404'), 'ghost')).toContain('not found');
    expect(githubErrorMessage(new Error('GitHub API error: 403'), 'ghost')).toContain('limiting');
    expect(githubErrorMessage(new Error('fetch failed'), 'ghost')).toContain('Could not reach');
  });
});

describe('getConnectorGithubRepos', () => {
  beforeEach(() => vi.clearAllMocks());

  it('returns the top repos up to the limit and says nothing was saved', async () => {
    mocks.fetchGitHubRepos.mockResolvedValue([repo('a', 30), repo('b', 20), repo('c', 10)]);

    const result = await getConnectorGithubRepos({ username: 'octocat', limit: 2 });

    expect(mocks.fetchGitHubRepos).toHaveBeenCalledWith('octocat', undefined, { perPage: 100 });
    expect(result.repos.map((r) => r.name)).toEqual(['a', 'b']);
    expect(result.totalRepos).toBe(3);
    expect(result.message).toContain('Nothing was saved');
  });

  it('turns a GitHub 404 into a clear error', async () => {
    mocks.fetchGitHubRepos.mockRejectedValue(new Error('GitHub API error: 404'));

    await expect(getConnectorGithubRepos({ username: 'ghost' })).rejects.toThrow(
      'GitHub user “ghost” was not found'
    );
  });
});

const README = `# Makeup Website

[![build](https://img.shields.io/badge/build-passing-green.svg)](https://ci.example)

A Java web app for browsing makeup products, with search by brand and a saved favorites list.

![screenshot](docs/shot.png)

## Features

- Search by brand and price
- [Favorites](docs/favorites.md) saved per user

\`\`\`bash
./gradlew run
\`\`\`
`;

describe('get_github_readme input', () => {
  it('accepts real repo names and refuses paths', () => {
    expect(GetGithubReadmeSchema.parse({ username: 'octocat', repo: ' Mastermind- ' }).repo).toBe(
      'Mastermind-'
    );
    for (const repo of ['..', 'a/b', '../../users/x', '', 'has space']) {
      expect(GetGithubReadmeSchema.safeParse({ username: 'octocat', repo }).success).toBe(false);
    }
  });
});

describe('readmeExcerpt', () => {
  it('keeps the words and drops badges, images, link targets and code', () => {
    const text = readmeExcerpt(README);
    expect(text).toContain('A Java web app for browsing makeup products');
    expect(text).toContain('Favorites saved per user');
    expect(text).not.toMatch(/shields\.io|shot\.png|gradlew|docs\/favorites/);
  });

  it('cuts long READMEs', () => {
    expect(readmeExcerpt('word '.repeat(2000))).toHaveLength(MAX_README_EXCERPT_LENGTH);
  });
});

describe('getConnectorGithubReadme', () => {
  beforeEach(() => vi.clearAllMocks());

  it("returns the website's summary paragraph and an excerpt", async () => {
    mocks.fetchRepoReadme.mockResolvedValue(README);

    const result = await getConnectorGithubReadme({ username: 'octocat', repo: 'Makeup-Website' });

    expect(mocks.fetchRepoReadme).toHaveBeenCalledWith('octocat/Makeup-Website');
    expect(result).toMatchObject({
      found: true,
      repoUrl: 'https://github.com/octocat/Makeup-Website',
      readmeSummary:
        'A Java web app for browsing makeup products, with search by brand and a saved favorites list.',
    });
  });

  it('tells Claude to ask the user when there is no README', async () => {
    mocks.fetchRepoReadme.mockResolvedValue(null);

    const result = await getConnectorGithubReadme({ username: 'octocat', repo: 'Mastermind-' });

    expect(result.found).toBe(false);
    expect(result.message).toContain('Ask the user');
  });
});
