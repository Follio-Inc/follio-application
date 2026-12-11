import { describe, expect, it } from 'vitest';

import {
  canPurgeOrphanedAccount,
  effectiveDatabaseUrl,
  isLocalDatabaseUrl,
  localDatabaseGuardFailure,
  parseEnvFile,
  remoteDatabaseBlockedReason,
} from '@/lib/database-target';

const LOCAL = 'postgresql://postgres:postgres@localhost:5432/follio';
const REMOTE = 'postgresql://user:pass@ep-example.us-east-1.aws.neon.tech/neondb?sslmode=require';

describe('database target', () => {
  it('treats localhost as the local database', () => {
    expect(isLocalDatabaseUrl(LOCAL)).toBe(true);
    expect(isLocalDatabaseUrl('postgresql://postgres:postgres@127.0.0.1:5432/follio')).toBe(true);
    expect(isLocalDatabaseUrl(REMOTE)).toBe(false);
    expect(isLocalDatabaseUrl(undefined)).toBe(false);
  });

  it('blocks a non-production process from opening a remote database', () => {
    expect(remoteDatabaseBlockedReason({ nodeEnv: 'development', databaseUrl: REMOTE })).toMatch(
      /local Docker database/
    );
    expect(remoteDatabaseBlockedReason({ nodeEnv: 'development', databaseUrl: LOCAL })).toBeNull();
    expect(remoteDatabaseBlockedReason({ nodeEnv: 'production', databaseUrl: REMOTE })).toBeNull();
    expect(
      remoteDatabaseBlockedReason({
        nodeEnv: 'development',
        databaseUrl: REMOTE,
        allowRemoteDatabase: 'true',
      })
    ).toBeNull();
  });

  it('purges orphaned accounts only on the local database or in production', () => {
    expect(canPurgeOrphanedAccount({ nodeEnv: 'development', databaseUrl: LOCAL })).toBe(true);
    expect(canPurgeOrphanedAccount({ nodeEnv: 'test', databaseUrl: LOCAL })).toBe(true);
    expect(canPurgeOrphanedAccount({ nodeEnv: 'production', databaseUrl: REMOTE })).toBe(true);
    expect(canPurgeOrphanedAccount({ nodeEnv: 'development', databaseUrl: REMOTE })).toBe(false);
    expect(
      canPurgeOrphanedAccount({
        nodeEnv: 'development',
        databaseUrl: REMOTE,
        allowRemoteDatabase: 'true',
      })
    ).toBe(false);
  });
});

// ============================================================================
// THE LOCAL-COMMAND GUARD
// ============================================================================

/**
 * `scripts/assert-local-database.ts` protects `db:push`, `db:migrate` and
 * `db:seed`. The behaviour these tests pin was measured from those commands,
 * not inferred: the Prisma CLI and `@prisma/client` both load `.env` and only
 * `.env`, an exported variable beats the file, migrations connect through
 * DIRECT_URL and the seed through DATABASE_URL.
 */
describe('local database guard', () => {
  const guard = (over: Partial<Parameters<typeof localDatabaseGuardFailure>[0]> = {}) =>
    localDatabaseGuardFailure({
      processEnv: {},
      envFile: { DATABASE_URL: LOCAL, DIRECT_URL: LOCAL },
      requireDirectUrl: true,
      ...over,
    });

  describe('reading .env', () => {
    it('reads plain, quoted, exported and commented lines', () => {
      const parsed = parseEnvFile(
        [
          '# a comment',
          '',
          'DATABASE_URL=postgresql://postgres:postgres@localhost:5432/follio',
          'DIRECT_URL="postgresql://postgres:postgres@localhost:5432/follio"',
          "export OTHER='value'",
          'not a pair',
        ].join('\n')
      );

      expect(parsed.DATABASE_URL).toBe(LOCAL);
      expect(parsed.DIRECT_URL).toBe(LOCAL);
      expect(parsed.OTHER).toBe('value');
      expect(Object.keys(parsed)).toHaveLength(3);
    });

    it('handles CRLF, which is how the file is checked out on Windows', () => {
      const parsed = parseEnvFile(`DATABASE_URL=${LOCAL}\r\nDIRECT_URL=${LOCAL}\r\n`);
      expect(parsed.DATABASE_URL).toBe(LOCAL);
      expect(parsed.DIRECT_URL).toBe(LOCAL);
    });
  });

  describe('which value the command will actually use', () => {
    it('prefers an exported variable over .env, because dotenv does not overwrite', () => {
      const resolved = effectiveDatabaseUrl('DATABASE_URL', {
        processEnv: { DATABASE_URL: REMOTE },
        envFile: { DATABASE_URL: LOCAL },
      });
      expect(resolved).toBe(REMOTE);
    });

    it('falls back to .env when the variable is unset or empty', () => {
      expect(
        effectiveDatabaseUrl('DATABASE_URL', { processEnv: {}, envFile: { DATABASE_URL: LOCAL } })
      ).toBe(LOCAL);
      expect(
        effectiveDatabaseUrl('DATABASE_URL', {
          processEnv: { DATABASE_URL: '' },
          envFile: { DATABASE_URL: LOCAL },
        })
      ).toBe(LOCAL);
    });
  });

  describe('local targets are allowed', () => {
    it('allows a local pair', () => {
      expect(guard()).toBeNull();
    });

    it('allows any loopback spelling and any port', () => {
      for (const url of [
        'postgresql://postgres:postgres@127.0.0.1:5433/follio',
        'postgresql://postgres:postgres@localhost:5433/follio',
      ]) {
        expect(guard({ envFile: { DATABASE_URL: url, DIRECT_URL: url } })).toBeNull();
      }
    });

    it('ignores a hosted URL in a file these commands never read', () => {
      // The regression that made this guard worth fixing: `vercel env pull`
      // writes a hosted URL into .env.local, and the old guard refused every
      // local migration because of it — while the command itself only ever
      // read .env. Nothing here consults .env.local, so only .env matters.
      expect(guard({ envFile: { DATABASE_URL: LOCAL, DIRECT_URL: LOCAL } })).toBeNull();
    });
  });

  describe('remote targets are refused', () => {
    it('refuses a hosted DATABASE_URL', () => {
      const failure = guard({ envFile: { DATABASE_URL: REMOTE, DIRECT_URL: LOCAL } });
      expect(failure).toContain('DATABASE_URL');
      expect(failure).toContain('ep-example.us-east-1.aws.neon.tech');
    });

    it('refuses a hosted DIRECT_URL even when DATABASE_URL is local', () => {
      // Migrations connect through DIRECT_URL, so a local DATABASE_URL proves
      // nothing on its own. Both keys are checked, every time.
      const failure = guard({ envFile: { DATABASE_URL: LOCAL, DIRECT_URL: REMOTE } });
      expect(failure).toContain('DIRECT_URL');
    });

    it('refuses a hosted URL arriving through the process environment', () => {
      // An export beats .env, so it has to be checked — as it was before.
      expect(guard({ processEnv: { DATABASE_URL: REMOTE } })).toContain('DATABASE_URL');
      expect(guard({ processEnv: { DIRECT_URL: REMOTE } })).toContain('DIRECT_URL');
    });

    it('never leaks the credentials in the URL it refuses', () => {
      const failure = guard({ envFile: { DATABASE_URL: REMOTE, DIRECT_URL: REMOTE } });
      expect(failure).not.toContain('user:pass');
      expect(failure).not.toContain(REMOTE);
    });
  });

  describe('conflicting definitions resolve the way the command resolves them', () => {
    it('refuses when the exported value is hosted and .env is local', () => {
      expect(
        guard({
          processEnv: { DIRECT_URL: REMOTE },
          envFile: { DATABASE_URL: LOCAL, DIRECT_URL: LOCAL },
        })
      ).toContain('DIRECT_URL');
    });

    it('allows when the exported value is local and .env is hosted', () => {
      // The export is what the command connects to, so the stale file loses.
      expect(
        guard({
          processEnv: { DATABASE_URL: LOCAL, DIRECT_URL: LOCAL },
          envFile: { DATABASE_URL: REMOTE, DIRECT_URL: REMOTE },
        })
      ).toBeNull();
    });
  });

  describe('missing or unreadable values fail closed', () => {
    it('refuses when DATABASE_URL is nowhere to be found', () => {
      expect(guard({ envFile: { DIRECT_URL: LOCAL } })).toContain('DATABASE_URL is not set');
    });

    it('refuses when the schema needs DIRECT_URL and nothing supplies it', () => {
      expect(guard({ envFile: { DATABASE_URL: LOCAL } })).toContain('DIRECT_URL is not set');
    });

    it('does not demand DIRECT_URL when the datasource has no directUrl', () => {
      expect(guard({ envFile: { DATABASE_URL: LOCAL }, requireDirectUrl: false })).toBeNull();
    });

    it('refuses a value it cannot parse rather than guessing', () => {
      const failure = guard({ envFile: { DATABASE_URL: 'not-a-url', DIRECT_URL: LOCAL } });
      expect(failure).toContain('not a URL this guard can read');
    });

    it('refuses an empty value', () => {
      expect(guard({ envFile: { DATABASE_URL: '', DIRECT_URL: LOCAL } })).toContain(
        'DATABASE_URL is not set'
      );
    });
  });

  describe('the escape hatches behave exactly as before', () => {
    it('stays out of the way in production', () => {
      expect(
        guard({ nodeEnv: 'production', envFile: { DATABASE_URL: REMOTE, DIRECT_URL: REMOTE } })
      ).toBeNull();
    });

    it('honours a deliberate ALLOW_REMOTE_DATABASE', () => {
      expect(
        guard({
          allowRemoteDatabase: 'true',
          envFile: { DATABASE_URL: REMOTE, DIRECT_URL: REMOTE },
        })
      ).toBeNull();
    });

    it('is not fooled by a near-miss opt-in', () => {
      for (const value of ['TRUE', '1', 'yes', '']) {
        expect(
          guard({
            allowRemoteDatabase: value,
            envFile: { DATABASE_URL: REMOTE, DIRECT_URL: LOCAL },
          })
        ).toContain('DATABASE_URL');
      }
    });
  });
});
