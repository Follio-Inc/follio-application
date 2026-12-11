/**
 * Local Prisma commands must not run against a hosted database.
 *
 * Guards `db:push`, `db:migrate` and `db:seed`. What each of those actually
 * reads was measured rather than assumed, and the three agree:
 *
 *   - `prisma db push` / `prisma migrate dev` load **`.env` only** (the CLI
 *     prints "Environment variables loaded from .env") and connect to
 *     `DIRECT_URL`, because the datasource declares `directUrl`. With
 *     `directUrl` declared and DIRECT_URL unset, Prisma refuses to start.
 *   - `tsx prisma/seed.ts` loads no env file itself; `@prisma/client` loads
 *     `.env` when it is imported, and the client connects to `DATABASE_URL`.
 *   - In every case an already-exported variable wins, because dotenv does not
 *     overwrite one that is set.
 *
 * So `.env.local` and `.env.development.local` are irrelevant here, however
 * much Next.js cares about them: nothing in these three commands reads them.
 * This file used to scan `.env.local`, which refused perfectly safe runs
 * whenever that file held a hosted URL — common, since `vercel env pull`
 * writes one — while still being blind to a hosted URL arriving through the
 * process environment or through an unreadable value.
 *
 * The decision itself lives in `lib/database-target.ts` so it can be tested.
 */

import { readFileSync } from 'node:fs';

import { localDatabaseGuardFailure, parseEnvFile } from '@/lib/database-target';

function read(path: string): string {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return '';
  }
}

/**
 * Whether the datasource declares `directUrl`. When it does, DIRECT_URL has to
 * resolve to something local; when it does not, Prisma never looks at it.
 */
function schemaDeclaresDirectUrl(): boolean {
  return /^\s*directUrl\s*=/m.test(read('prisma/schema.prisma'));
}

const failure = localDatabaseGuardFailure({
  nodeEnv: process.env.NODE_ENV,
  allowRemoteDatabase: process.env.ALLOW_REMOTE_DATABASE,
  processEnv: process.env,
  envFile: parseEnvFile(read('.env')),
  requireDirectUrl: schemaDeclaresDirectUrl(),
});

if (failure) {
  console.error(failure);
  process.exit(1);
}
