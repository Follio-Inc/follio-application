/**
 * In-memory stand-in for the `AgentRunReservation` table.
 *
 * The rate limiter is durable now, so every test that drives a route through
 * it needs somewhere for reservations to live. Spinning up Postgres for a unit
 * test would be the wrong trade — the concurrency guarantee is not what those
 * tests are about, and it is covered for real against a live database in
 * `__tests__/integration/agent-rate-limit.pg.test.ts`, through independent
 * connections, which is the only place it can honestly be proven.
 *
 * What this fake reproduces is the *shape* of the queries the limiter makes,
 * so a change to those queries breaks here too. What it deliberately does not
 * reproduce is isolation: `$transaction` runs the callback inline and
 * `pg_advisory_xact_lock` is a no-op, because a single-threaded fake has
 * nothing to serialize. No test here may claim atomicity.
 *
 * Follows the pattern of `./fake-proposal-db.ts`.
 */

interface Row {
  id: string;
  userId: string;
  cost: number;
  reservedAt: Date;
  expiresAt: Date;
  releasedAt: Date | null;
}

interface DateFilter {
  lt?: Date;
  gte?: Date;
}

export interface FakeReservationDb {
  $queryRaw: (...args: unknown[]) => Promise<unknown[]>;
  $transaction: <T>(fn: (tx: FakeReservationDb) => Promise<T>, options?: unknown) => Promise<T>;
  agentRunReservation: {
    deleteMany: (args: { where: { userId: string; reservedAt?: DateFilter } }) => Promise<{
      count: number;
    }>;
    findMany: (args: {
      where: { userId: string; reservedAt?: DateFilter };
      select?: unknown;
    }) => Promise<Row[]>;
    create: (args: {
      data: Omit<Row, 'id' | 'releasedAt'> & { releasedAt?: Date | null };
      select?: unknown;
    }) => Promise<{ id: string }>;
    updateMany: (args: {
      where: { id: string; releasedAt?: null };
      data: { releasedAt: Date };
    }) => Promise<{ count: number }>;
  };
  /** Test seam: drop every reservation. Replaces the old `resetAgentRateLimit`. */
  reset: () => void;
  /** Test seam: what is currently on the ledger. */
  rows: () => Row[];
}

function matchesDate(value: Date, filter?: DateFilter): boolean {
  if (!filter) return true;
  if (filter.lt !== undefined && !(value.getTime() < filter.lt.getTime())) return false;
  if (filter.gte !== undefined && !(value.getTime() >= filter.gte.getTime())) return false;
  return true;
}

export function createFakeReservationDb(): FakeReservationDb {
  let rows: Row[] = [];
  let nextId = 0;

  const fake: FakeReservationDb = {
    // The limiter's only raw statement is the advisory lock. Returning an empty
    // result set is faithful: `pg_advisory_xact_lock` returns void.
    $queryRaw: async () => [],
    $transaction: async (fn) => fn(fake),
    agentRunReservation: {
      deleteMany: async ({ where }) => {
        const before = rows.length;
        rows = rows.filter(
          (row) => !(row.userId === where.userId && matchesDate(row.reservedAt, where.reservedAt))
        );
        return { count: before - rows.length };
      },
      findMany: async ({ where }) =>
        rows
          .filter(
            (row) => row.userId === where.userId && matchesDate(row.reservedAt, where.reservedAt)
          )
          .map((row) => ({ ...row })),
      create: async ({ data }) => {
        const row: Row = {
          id: `res_${++nextId}`,
          userId: data.userId,
          cost: data.cost,
          reservedAt: data.reservedAt,
          expiresAt: data.expiresAt,
          releasedAt: data.releasedAt ?? null,
        };
        rows.push(row);
        return { id: row.id };
      },
      updateMany: async ({ where, data }) => {
        let count = 0;
        for (const row of rows) {
          if (row.id !== where.id) continue;
          if (where.releasedAt === null && row.releasedAt !== null) continue;
          row.releasedAt = data.releasedAt;
          count++;
        }
        return { count };
      },
    },
    reset: () => {
      rows = [];
      nextId = 0;
    },
    rows: () => rows.map((row) => ({ ...row })),
  };

  return fake;
}
