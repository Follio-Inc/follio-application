/**
 * The rate-limit decision, with no I/O in it.
 *
 * This is the arithmetic that used to live inside the process-local limiter in
 * `app/api/resumes/[resumeId]/agent/rate-limit.ts`: a rolling window, a slot
 * cost per run, and one run in flight per user. It is unchanged — only its
 * storage moved. Keeping it pure means the semantics can be tested exhaustively
 * without a database, and means the durable store in `./reservation.ts` has
 * nothing to decide for itself.
 *
 * Nothing here is a reservation. Deciding and reserving have to happen under
 * one lock or two callers both read "allowed" and both proceed; see
 * `./reservation.ts` for how that is closed.
 */

/** Rolling window for the per-user quota. */
const WINDOW_MS = 10 * 60 * 1000;

/** Completed or in-flight runs allowed per user per window. */
const MAX_RUNS_PER_WINDOW = 5;

/**
 * How long a reservation holds the in-flight slot before it is assumed dead.
 *
 * Tied to `maxDuration = 300` on the agent routes: past that the platform has
 * already killed the function, so a reservation still marked in-flight can only
 * be the debris of a crash. Deliberately shorter than the window, which is what
 * lets the in-flight check reuse the window scan — any unexpired lease was
 * necessarily taken inside the last `WINDOW_MS`.
 */
const LEASE_MS = 5 * 60 * 1000;

/** Seconds to wait before retrying a run blocked by the user's own in-flight run. */
const CONCURRENT_RETRY_SECONDS = 5;

/**
 * Slots one run consumes from the window.
 *
 * A multi-agent request runs an orchestrator plus one or two specialists, so
 * it costs roughly two to three times a single-agent request in tokens and
 * wall-clock. Charging it one slot would let the orchestrated path spend
 * several times the budget the limit was sized for, so it is charged two.
 */
export const RUN_COST = {
  singleAgent: 1,
  multiAgent: 2,
  /**
   * A rewrite run is the most expensive thing Follio does: an orchestrator,
   * an analysis specialist, a rewrite specialist and a verifier, plus up to
   * two more rewrite/verify rounds. Charging it three of the five slots means
   * one rewrite per window per user, which is the right guard for a billable
   * run a user is meant to think about before asking for — and it leaves two
   * slots so an ordinary analysis still works afterwards.
   */
  rewrite: 3,
} as const;

export const RATE_LIMIT = {
  windowMs: WINDOW_MS,
  maxRunsPerWindow: MAX_RUNS_PER_WINDOW,
  leaseMs: LEASE_MS,
} as const;

export type RateLimitRejection =
  | { allowed: true }
  | { allowed: false; reason: 'concurrent' | 'quota'; retryAfterSeconds: number };

/** One row of the ledger, as milliseconds so the arithmetic needs no Date. */
export interface ReservationRecord {
  cost: number;
  reservedAt: number;
  /** Null while the run is still going. */
  releasedAt: number | null;
  expiresAt: number;
}

/** A reservation still occupying the user's single in-flight slot. */
export function isInFlight(record: ReservationRecord, now: number): boolean {
  return record.releasedAt === null && record.expiresAt > now;
}

/** A reservation whose cost still counts against the rolling window. */
export function isInWindow(record: ReservationRecord, now: number): boolean {
  return now - record.reservedAt < WINDOW_MS;
}

/** Slots a run of this cost actually charges. Fractions and zero never apply. */
export function chargeFor(cost: number): number {
  return Math.max(1, Math.floor(cost));
}

/**
 * Decide whether a run may start, given everything already on the ledger.
 *
 * `records` must be every reservation for this user inside the window. Because
 * `LEASE_MS < WINDOW_MS`, that set also contains every possible in-flight
 * reservation, so the caller never needs a second query.
 *
 * A request that cannot afford its full cost is refused outright rather than
 * part-charged, so an expensive run never starts on a budget sized for a cheap
 * one.
 */
export function decideAgentRun(
  records: readonly ReservationRecord[],
  now: number,
  cost: number = RUN_COST.singleAgent
): RateLimitRejection {
  if (records.some((record) => isInFlight(record, now))) {
    return { allowed: false, reason: 'concurrent', retryAfterSeconds: CONCURRENT_RETRY_SECONDS };
  }

  const inWindow = records.filter((record) => isInWindow(record, now));
  const spent = inWindow.reduce((total, record) => total + chargeFor(record.cost), 0);
  const charge = chargeFor(cost);

  if (spent + charge > MAX_RUNS_PER_WINDOW) {
    // The oldest reservation is what frees up the next slot.
    const oldest =
      inWindow.length > 0 ? Math.min(...inWindow.map((record) => record.reservedAt)) : now;
    return {
      allowed: false,
      reason: 'quota',
      retryAfterSeconds: Math.max(1, Math.ceil((WINDOW_MS - (now - oldest)) / 1000)),
    };
  }

  return { allowed: true };
}
