/**
 * Durable, cross-instance reservation of agent-run slots.
 *
 * ## Why this is not a count
 *
 * The obvious implementation — count the user's recent runs, and insert a row
 * if the count is under the limit — is wrong under concurrency, and stays wrong
 * however the count is written. Two requests on two instances both read 4 of 5
 * slots used, both decide "allowed", and both insert. `SELECT … FOR UPDATE`
 * does not fix it either: there is nothing to lock. The rows that would
 * conflict are the ones neither transaction has inserted yet, so under READ
 * COMMITTED each simply does not see the other. That is a phantom, not a lost
 * update, and row locks have no answer to it.
 *
 * What closes it is `pg_advisory_xact_lock`, keyed on the user. It is a lock on
 * a *number*, not on a row, so it exists before the rows do. Every reservation
 * attempt for one user has to take it, so the decide-and-insert is serialized
 * across connections, processes and instances; attempts for different users
 * take different keys and never queue behind each other. Postgres drops the
 * lock when the transaction ends, including when the connection dies, so a
 * process that crashes mid-reservation cannot wedge the user.
 *
 * The repository already leans on the neighbouring technique — `FOR UPDATE` in
 * `_admin-panel/platform/auth/roles.ts` serializes concurrent demotions, and
 * the lock is what makes the count that follows it trustworthy. This is the
 * same move for a table whose contended rows do not exist yet.
 *
 * ## What the transaction does *not* contain
 *
 * The LLM call. The transaction opens, takes the lock, reads the window,
 * inserts one row and commits — milliseconds. Execution happens afterwards,
 * outside any transaction, with the reservation already durable. Holding a
 * transaction open for a 43-second rewrite would pin a pooled connection per
 * in-flight run and is what the lease exists to avoid.
 *
 * ## Crashes
 *
 * A reservation that is never released keeps its cost against the window — the
 * tokens really were spent — but stops holding the in-flight slot once
 * `expiresAt` passes. Nothing has to sweep for this to work; the reads simply
 * ignore expired leases. Rows that have aged out of the window are deleted
 * opportunistically by the next reservation for the same user, under the lock
 * that is already held, so the table stays bounded without a cron job.
 */

import { db } from '@/lib/db';
import { interactiveTransactionOptions } from '@/lib/db-transaction';
import { logger } from '@/lib/logger';

import {
  chargeFor,
  decideAgentRun,
  RATE_LIMIT,
  type RateLimitRejection,
  type ReservationRecord,
} from './window';

export { RATE_LIMIT, RUN_COST } from './window';
export type { RateLimitRejection } from './window';

/**
 * Advisory-lock namespace, so these locks cannot collide with any other
 * advisory lock the application might take later. Arbitrary but fixed: changing
 * it during a deploy would let old and new instances reserve concurrently.
 */
const LOCK_NAMESPACE = 8_471_203;

const limitLogger = logger.child({ source: 'agent-rate-limit' });

/**
 * The subset of the Prisma client this module uses.
 *
 * Exists so the concurrency suite can pass genuinely separate `PrismaClient`
 * instances — separate connections, therefore separate Postgres sessions, which
 * is the only way `pg_advisory_xact_lock` can actually be observed to
 * serialize anything. Production always uses the default.
 */
export type ReservationClient = Pick<typeof db, '$transaction' | 'agentRunReservation'>;

export type AgentRunReservation =
  | { allowed: true; reservationId: string }
  | { allowed: false; reason: 'concurrent' | 'quota'; retryAfterSeconds: number };

/**
 * Reserve slots for `userId`, atomically, before any billable work starts.
 *
 * On `{ allowed: true }` the caller MUST eventually call
 * `releaseAgentRunReservation`, including when the run throws — otherwise the
 * user waits out the lease before their next run.
 */
export async function reserveAgentRun(
  userId: string,
  now: number = Date.now(),
  cost: number = 1,
  client: ReservationClient = db
): Promise<AgentRunReservation> {
  const charge = chargeFor(cost);
  const windowStart = new Date(now - RATE_LIMIT.windowMs);

  return client.$transaction(async (tx) => {
    // Everything below is serialized per user by this line. `hashtext` gives
    // an int4 from the id; a collision between two user ids costs an unrelated
    // pair of requests a little queueing and can never under-count.
    // Cast to text because the function returns `void`, which Prisma's raw
    // deserializer has no mapping for. The cast is cosmetic; the lock is taken
    // either way, and it is held until this transaction ends.
    await tx.$queryRaw`SELECT pg_advisory_xact_lock(${LOCK_NAMESPACE}::int4, hashtext(${userId})::int4)::text AS locked`;

    // Housekeeping first, under the lock we already hold. These rows are past
    // the window, so they can affect no decision.
    await tx.agentRunReservation.deleteMany({
      where: { userId, reservedAt: { lt: windowStart } },
    });

    const rows = await tx.agentRunReservation.findMany({
      where: { userId, reservedAt: { gte: windowStart } },
      select: { cost: true, reservedAt: true, releasedAt: true, expiresAt: true },
    });

    const records: ReservationRecord[] = rows.map((row) => ({
      cost: row.cost,
      reservedAt: row.reservedAt.getTime(),
      releasedAt: row.releasedAt?.getTime() ?? null,
      expiresAt: row.expiresAt.getTime(),
    }));

    const decision: RateLimitRejection = decideAgentRun(records, now, charge);
    if (!decision.allowed) return decision;

    const created = await tx.agentRunReservation.create({
      data: {
        userId,
        cost: charge,
        reservedAt: new Date(now),
        expiresAt: new Date(now + RATE_LIMIT.leaseMs),
      },
      select: { id: true },
    });

    return { allowed: true, reservationId: created.id };
  }, interactiveTransactionOptions);
}

/**
 * Give up the in-flight slot. The cost stays on the window until it ages out.
 *
 * Conditional on `releasedAt` still being null, so a late release cannot move
 * a timestamp another path already wrote, and safe to call twice. Never throws:
 * a failure here must not turn a successful run into an error response, and the
 * lease means the slot frees itself anyway.
 */
export async function releaseAgentRunReservation(
  reservationId: string,
  now: number = Date.now(),
  client: ReservationClient = db
): Promise<void> {
  try {
    await client.agentRunReservation.updateMany({
      where: { id: reservationId, releasedAt: null },
      data: { releasedAt: new Date(now) },
    });
  } catch (error) {
    limitLogger.warn('Could not release an agent run reservation; its lease will expire', {
      reservationId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}
