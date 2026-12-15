import { z } from 'zod';

import { extractGitHubUsername, isValidGitHubUsername } from '@/lib/import/profile-url';
import type { GitHubRepo } from '@/types';

// GITHUB REPOS FOR THE MCP (get_github_repos)
//
// Only reads public GitHub data; nothing is saved here. The user picks repos from the list
// (get_github_repos), Claude reads each picked repo's README (get_github_readme) and adds it with
// propose_project, so it goes through the usual draft + confirm + apply_draft.

/** Most repos one call returns. */
export const MAX_GITHUB_REPOS = 30;
const DEFAULT_GITHUB_REPOS = 15;
/** Long descriptions are cut, to keep the reply small. */
const MAX_DESCRIPTION_LENGTH = 300;

export const GetGithubReposSchema = z.object({
  // Accepts "octocat", "@octocat", or "https://github.com/octocat" and keeps just the username.
  username: z
    .string()
    .trim()
    .min(1, 'GitHub username is required')
    .transform((value) => extractGitHubUsername(value))
    .refine((value) => isValidGitHubUsername(value), 'That is not a valid GitHub username.'),
  limit: z.number().int().min(1).max(MAX_GITHUB_REPOS).optional(),
});

export type GetGithubReposInput = z.infer<typeof GetGithubReposSchema>;

/** GitHub repo names: letters, digits, ".", "_" and "-", up to 100 characters. */
const GITHUB_REPO_NAME_RE = /^[A-Za-z0-9._-]{1,100}$/;

export const GetGithubReadmeSchema = z.object({
  username: GetGithubReposSchema.shape.username,
  repo: z
    .string()
    .trim()
    .refine(
      (value) => GITHUB_REPO_NAME_RE.test(value) && value !== '.' && value !== '..',
      'That is not a valid GitHub repo name. Use the name from get_github_repos.'
    ),
});

export type GetGithubReadmeInput = z.infer<typeof GetGithubReadmeSchema>;

/** How much README text Claude gets to write a description and highlights from. */
export const MAX_README_EXCERPT_LENGTH = 2000;

/**
 * The README as plain readable text: no badges, images, HTML or code blocks, blank lines
 * squeezed, cut to MAX_README_EXCERPT_LENGTH.
 */
export function readmeExcerpt(readme: string): string {
  const text = readme
    .replace(/```[\s\S]*?```/g, ' ') // code blocks
    .replace(/\[!\[.*?\]\(.*?\)\]\(.*?\)/g, '') // linked badges
    .replace(/!\[.*?\]\(.*?\)/g, '') // images
    .replace(/<[^>]+>/g, '') // HTML tags
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1') // links -> their text
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return text.length > MAX_README_EXCERPT_LENGTH
    ? `${text.slice(0, MAX_README_EXCERPT_LENGTH - 1)}…`
    : text;
}

export function githubRepoLimit(input: GetGithubReposInput): number {
  return input.limit ?? DEFAULT_GITHUB_REPOS;
}

function shorten(text: string | null): string | null {
  if (!text) return null;
  const clean = text.trim();
  return clean.length > MAX_DESCRIPTION_LENGTH
    ? `${clean.slice(0, MAX_DESCRIPTION_LENGTH - 1)}…`
    : clean;
}

/** One repo as Claude sees it: what it needs to describe the repo and fill propose_project. */
export function toGithubRepoView(repo: GitHubRepo) {
  return {
    name: repo.name,
    description: shorten(repo.description),
    repoUrl: repo.html_url,
    website: repo.homepage?.trim() || null,
    language: repo.language,
    topics: repo.topics ?? [],
    stars: repo.stargazers_count,
    lastPushed: repo.pushed_at,
  };
}

/**
 * GitHub's error as a message the user can act on. fetchGitHubRepos throws
 * "GitHub API error: <status>".
 */
export function githubErrorMessage(error: unknown, username: string): string {
  const status = Number(/GitHub API error: (\d+)/.exec(String((error as Error)?.message))?.[1]);
  if (status === 404) return `GitHub user “${username}” was not found. Check the username.`;
  if (status === 403 || status === 429) {
    return 'GitHub is limiting requests from Follio right now. Try again in a few minutes.';
  }
  return 'Could not reach GitHub. Try again in a moment.';
}
