import { createHmac, timingSafeEqual } from 'crypto';

// SIGNED DOWNLOAD LINKS (runs on our server)
//
// A link like /api/export/<handle>/pdf?dl=<ticket>.<stamp> lets whoever has it download ONE
// resume's PDF for a few minutes, without being signed in to Follio. The MCP download_resume
// tool makes them, after the usual token and owner checks.
//
// - ticket: which resume and when the link expires, as readable JSON (base64url).
// - stamp: HMAC-SHA256 of the ticket with RESUME_DOWNLOAD_SECRET. Only the server knows the
//   secret, so nobody can make up a link or change a ticket (another resume, a later expiry):
//   the stamp would no longer match. The secret itself is never put in the link.

/** How long a download link works. */
export const RESUME_DOWNLOAD_LINK_MINUTES = 10;

/** A random secret is 32 bytes (`openssl rand -base64 32` prints 44 characters). */
const MIN_SECRET_LENGTH = 32;

interface DownloadTicket {
  /** Resume (profile) id. */
  r: string;
  /** Expiry, in seconds since 1970. */
  e: number;
}

function downloadSecret(): string | null {
  const secret = process.env.RESUME_DOWNLOAD_SECRET?.trim();
  return secret && secret.length >= MIN_SECRET_LENGTH ? secret : null;
}

/** False until RESUME_DOWNLOAD_SECRET is set; then no links are made or accepted. */
export function isResumeDownloadConfigured(): boolean {
  return downloadSecret() !== null;
}

function stampFor(ticket: string, secret: string): string {
  return createHmac('sha256', secret).update(ticket).digest('base64url');
}

/** Makes the `dl` value for one resume. Throws if the secret isn't set. */
export function createResumeDownloadToken(
  resumeId: string,
  now: Date = new Date()
): { token: string; expiresAt: Date } {
  const secret = downloadSecret();
  if (!secret) throw new Error('RESUME_DOWNLOAD_SECRET is not set');

  const expiresAt = new Date(now.getTime() + RESUME_DOWNLOAD_LINK_MINUTES * 60_000);
  const body: DownloadTicket = { r: resumeId, e: Math.floor(expiresAt.getTime() / 1000) };
  const ticket = Buffer.from(JSON.stringify(body)).toString('base64url');
  return { token: `${ticket}.${stampFor(ticket, secret)}`, expiresAt };
}

/**
 * True only if the stamp matches (the server made this exact ticket), the ticket is for this
 * resume, and it hasn't expired. Anything else (missing secret, garbled value) is false.
 */
export function verifyResumeDownloadToken(
  token: string | null | undefined,
  resumeId: string,
  now: Date = new Date()
): boolean {
  const secret = downloadSecret();
  if (!secret || !token) return false;

  const [ticket, stamp, extra] = token.split('.');
  if (!ticket || !stamp || extra !== undefined) return false;

  // Compare in constant time, so the response time doesn't hint how much of the stamp was right.
  const expected = Buffer.from(stampFor(ticket, secret));
  const given = Buffer.from(stamp);
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) return false;

  try {
    const body = JSON.parse(Buffer.from(ticket, 'base64url').toString('utf8')) as DownloadTicket;
    return body.r === resumeId && typeof body.e === 'number' && body.e * 1000 > now.getTime();
  } catch {
    return false;
  }
}
