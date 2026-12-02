import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  createResumeDownloadToken,
  isResumeDownloadConfigured,
  verifyResumeDownloadToken,
} from '@/lib/resume-download-link';

const SECRET = 'test-secret-that-is-at-least-32-characters-long';
const NOW = new Date('2026-12-01T15:00:00Z');
const minutesLater = (minutes: number) => new Date(NOW.getTime() + minutes * 60_000);

describe('signed resume download links', () => {
  beforeEach(() => vi.stubEnv('RESUME_DOWNLOAD_SECRET', SECRET));
  afterEach(() => vi.unstubAllEnvs());

  it('accepts a link the server made, for that resume, before it expires', () => {
    const { token, expiresAt } = createResumeDownloadToken('p1', NOW);
    expect(expiresAt).toEqual(minutesLater(10));
    expect(verifyResumeDownloadToken(token, 'p1', minutesLater(9))).toBe(true);
  });

  it('refuses the link once it has expired', () => {
    const { token } = createResumeDownloadToken('p1', NOW);
    expect(verifyResumeDownloadToken(token, 'p1', minutesLater(10))).toBe(false);
  });

  it('refuses the link for a different resume', () => {
    const { token } = createResumeDownloadToken('p1', NOW);
    expect(verifyResumeDownloadToken(token, 'p2', NOW)).toBe(false);
  });

  it('refuses a ticket that was changed after stamping', () => {
    const { token } = createResumeDownloadToken('p1', NOW);
    const stamp = token.split('.')[1];
    // Same stamp, but the ticket now says another resume and a much later expiry.
    const forged = Buffer.from(JSON.stringify({ r: 'p2', e: 4_000_000_000 })).toString('base64url');
    expect(verifyResumeDownloadToken(`${forged}.${stamp}`, 'p2', NOW)).toBe(false);
  });

  it('refuses a link stamped with a different secret', () => {
    const { token } = createResumeDownloadToken('p1', NOW);
    vi.stubEnv('RESUME_DOWNLOAD_SECRET', 'another-secret-that-is-also-32-characters-plus');
    expect(verifyResumeDownloadToken(token, 'p1', NOW)).toBe(false);
  });

  it('refuses missing or garbled values', () => {
    for (const value of [null, undefined, '', 'abc', 'a.b.c', '.']) {
      expect(verifyResumeDownloadToken(value, 'p1', NOW)).toBe(false);
    }
  });

  it('makes and accepts no links without a long enough secret', () => {
    const { token } = createResumeDownloadToken('p1', NOW);
    vi.stubEnv('RESUME_DOWNLOAD_SECRET', 'short');
    expect(isResumeDownloadConfigured()).toBe(false);
    expect(verifyResumeDownloadToken(token, 'p1', NOW)).toBe(false);
    expect(() => createResumeDownloadToken('p1', NOW)).toThrow('RESUME_DOWNLOAD_SECRET');
  });
});
