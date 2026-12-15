/**
 * Local development and the production database must stay apart.
 *
 * follio.me and `next dev` use different Clerk apps. The same email gets a
 * different Clerk user id in each. If both apps open one database, signing in
 * locally looks like "this account was deleted" and the live profile is erased.
 */

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1']);

export function databaseHost(databaseUrl: string | undefined): string | null {
  if (!databaseUrl) return null;
  try {
    return new URL(databaseUrl).hostname;
  } catch {
    return null;
  }
}

export function isLocalDatabaseUrl(databaseUrl: string | undefined): boolean {
  const host = databaseHost(databaseUrl);
  return host !== null && LOCAL_HOSTS.has(host);
}

export type DatabaseTargetEnv = {
  nodeEnv?: string;
  databaseUrl?: string;
  allowRemoteDatabase?: string;
};

/**
 * Block `next dev` (and local Prisma scripts) from opening a remote database.
 * Production deploys are unchanged. Set ALLOW_REMOTE_DATABASE=true only for a
 * deliberate investigation — orphan deletion stays disabled in that case.
 */
export function remoteDatabaseBlockedReason(env: DatabaseTargetEnv): string | null {
  if (env.nodeEnv === 'production') return null;
  if (!env.databaseUrl) return null;
  if (env.allowRemoteDatabase === 'true') return null;
  if (isLocalDatabaseUrl(env.databaseUrl)) return null;

  return (
    'Refusing to connect: this process is not production, but DATABASE_URL is not the local Docker database. ' +
    'Point DATABASE_URL and DIRECT_URL at postgresql://postgres:postgres@localhost:5432/follio in both .env and .env.local. ' +
    'A localhost app on the production database can delete live profiles.'
  );
}

/**
 * Deleting an "orphaned" account is safe on the local database, and in the
 * production deployment that owns the live database. Anywhere else, a Clerk
 * 404 can mean "wrong Clerk app", not "user deleted".
 */
export function canPurgeOrphanedAccount(env: DatabaseTargetEnv): boolean {
  if (env.nodeEnv === 'production') return true;
  return isLocalDatabaseUrl(env.databaseUrl);
}

// ============================================================================
// THE LOCAL-COMMAND GUARD
// ============================================================================

/**
 * Keys that decide where a Prisma command actually connects.
 *
 * Both matter, and they are not interchangeable. `prisma migrate dev` and
 * `prisma db push` connect to `DIRECT_URL` whenever the datasource declares
 * `directUrl` — measured, not assumed — while the seed script runs through
 * `PrismaClient`, which uses `DATABASE_URL`. Checking only one leaves the
 * other free to point anywhere.
 */
export const DATABASE_URL_KEYS = ['DATABASE_URL', 'DIRECT_URL'] as const;
export type DatabaseUrlKey = (typeof DATABASE_URL_KEYS)[number];

/**
 * Read `KEY=value` pairs the way the protected commands' loader does.
 *
 * Deliberately small: comments, blank lines, `export ` prefixes and one layer
 * of surrounding quotes. Anything it cannot read becomes a missing value, and
 * a missing value fails the guard closed, so a parse this simple can refuse a
 * run it did not understand but can never wave one through.
 */
export function parseEnvFile(text: string): Record<string, string> {
  const values: Record<string, string> = {};
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const match = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!match) continue;
    const [, key, rawValue] = match;
    let value = rawValue.trim();
    const quoted = /^(['"])([\s\S]*)\1$/.exec(value);
    if (quoted) value = quoted[2];
    values[key] = value;
  }
  return values;
}

export interface LocalDatabaseGuardInput {
  nodeEnv?: string;
  allowRemoteDatabase?: string;
  /** The real process environment, which wins over the file. */
  processEnv: Record<string, string | undefined>;
  /** Parsed `.env`. The only file the protected commands read. */
  envFile: Record<string, string>;
  /** True when the datasource declares `directUrl`, so DIRECT_URL must resolve. */
  requireDirectUrl: boolean;
}

/** What the command will actually connect to, resolved the way the loader does. */
export function effectiveDatabaseUrl(
  key: DatabaseUrlKey,
  input: Pick<LocalDatabaseGuardInput, 'processEnv' | 'envFile'>
): string | undefined {
  // Process environment first: dotenv does not overwrite a variable that is
  // already set, so an exported value is what the command sees. Verified
  // against both the Prisma CLI and `@prisma/client`.
  const fromProcess = input.processEnv[key];
  if (fromProcess !== undefined && fromProcess !== '') return fromProcess;
  const fromFile = input.envFile[key];
  if (fromFile !== undefined && fromFile !== '') return fromFile;
  return undefined;
}

/**
 * Refuse a local Prisma command unless every URL it will use is local.
 *
 * Fails closed, which is the difference between this and
 * `remoteDatabaseBlockedReason`: that one answers "is this URL remote?" and
 * treats a missing URL as nothing to say, which is right for a runtime client
 * that will fail on its own moments later. Here a URL that is missing or
 * unreadable means the target is *unknown*, and a destructive schema command
 * must not run against a target nobody can name.
 *
 * `.env.local` and `.env.development.local` are deliberately not consulted.
 * The protected commands never read them — the Prisma CLI announces
 * "Environment variables loaded from .env", and `@prisma/client` loads the
 * same single file — so a URL there cannot be the one that gets connected to.
 * Refusing because of a file the command ignores blocks safe work while
 * protecting nothing, and teaches people to reach for the escape hatch.
 */
export function localDatabaseGuardFailure(input: LocalDatabaseGuardInput): string | null {
  if (input.nodeEnv === 'production') return null;
  if (input.allowRemoteDatabase === 'true') return null;

  for (const key of DATABASE_URL_KEYS) {
    const value = effectiveDatabaseUrl(key, input);

    if (value === undefined) {
      if (key === 'DIRECT_URL' && !input.requireDirectUrl) continue;
      return (
        `Refusing to run: ${key} is not set in the environment or in .env, so there is no way ` +
        'to tell which database this command would change. Set it to the local Docker database ' +
        'and run the command again.'
      );
    }

    const host = databaseHost(value);
    if (host === null) {
      return (
        `Refusing to run: ${key} is set but is not a URL this guard can read, so the database ` +
        'it points at cannot be confirmed to be local. Fix the value in .env and run again.'
      );
    }

    if (!LOCAL_HOSTS.has(host)) {
      return (
        `Refusing to run: ${key} points at "${host}", which is not the local Docker database. ` +
        'Local schema commands must not touch a hosted database — one can delete live profiles. ' +
        'Point it at localhost in .env (the only env file these commands read), or set ' +
        'ALLOW_REMOTE_DATABASE=true for a deliberate, supervised investigation.'
      );
    }
  }

  return null;
}
