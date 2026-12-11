/**
 * The durable rate limiter against real PostgreSQL, through separate connections.
 *
 * The unit tests in `resume-agent-api.test.ts` prove the *semantics* — window,
 * cost, one run in flight — against an in-memory ledger. They cannot prove the
 * one property the durable rewrite exists for, because a single-threaded fake
 * has nothing to serialize. Only a real database can settle these:
 *
 *   - six genuinely simultaneous reservations for one user produce exactly one
 *     winner and exactly one row, which is what `pg_advisory_xact_lock` buys
 *     and what a bare count or `SELECT … FOR UPDATE` cannot (the rows that
 *     would conflict do not exist yet, so there is nothing to lock and each
 *     transaction reads a window the other has not written to);
 *   - the quota is shared across connections, so a second process or instance
 *     cannot hand the same user a second full allowance;
 *   - a lease that expired because its process died stops blocking the user
 *     without refunding the slots it spent.
 *
 * ── Safety ────────────────────────────────────────────────────────────────
 *
 *   1. **Skips entirely** unless `DATABASE_URL` points at loopback. A hosted
 *      database is never touched, and a developer with no local Postgres gets
 *      a skipped suite rather than a failure.
 *   2. Every row is keyed to a marker-prefixed synthetic user id that no real
 *      account can hold, and cleanup matches on that same prefix, so it can
 *      never delete a row it did not create.
 *   3. It touches one table — `AgentRunReservation` — and no resume, profile
 *      or proposal data.
 *   4. It makes no model call and costs nothing to run.
 */

import { PrismaClient } from '@prisma/client';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import {
  RATE_LIMIT,
  RUN_COST,
  releaseAgentRunReservation,
  reserveAgentRun,
  type ReservationClient,
} from '@/lib/agent-rate-limit/reservation';

/** Only loopback. A hosted database must never see this suite. */
function isLocalDatabase(): boolean {
  const url = process.env.DATABASE_URL;
  if (!url) return false;
  try {
    return ['localhost', '127.0.0.1', '::1'].includes(new URL(url).hostname);
  } catch {
    return false;
  }
}

const LOCAL = isLocalDatabase();

/** Prefixes every synthetic user id, and is what cleanup matches on. */
const MARKER = 'ratelimit-pg-integration';

/**
 * Independent clients, so each reservation runs on its own connection and
 * therefore its own Postgres session. Sharing one client would put every
 * statement on one pooled connection and the lock would never be contended —
 * the test would pass without testing anything.
 */
const clients: PrismaClient[] = [];

function clientAt(index: number): ReservationClient {
  return clients[index % clients.length];
}

function userId(label: string): string {
  return `${MARKER}-${label}-${Math.random().toString(36).slice(2, 10)}`;
}

beforeAll(async () => {
  if (!LOCAL) return;
  for (let i = 0; i < 6; i++) clients.push(new PrismaClient());
  await Promise.all(clients.map((client) => client.$connect()));
});

afterEach(async () => {
  if (!LOCAL) return;
  await clients[0].agentRunReservation.deleteMany({
    where: { userId: { startsWith: MARKER } },
  });
});

afterAll(async () => {
  if (!LOCAL) return;
  await clients[0].agentRunReservation.deleteMany({
    where: { userId: { startsWith: MARKER } },
  });
  await Promise.all(clients.map((client) => client.$disconnect()));
});

describe.skipIf(!LOCAL)('durable agent rate limit — real PostgreSQL', () => {
  it('lets exactly one of six simultaneous reservations through', async () => {
    const user = userId('simultaneous');

    // Fired together, each on its own connection. Nothing releases, so the
    // in-flight rule allows exactly one — and the only thing that can enforce
    // "exactly one" against six transactions that all read an empty window is
    // the advisory lock.
    const results = await Promise.all(
      clients.map((client) => reserveAgentRun(user, Date.now(), RUN_COST.singleAgent, client))
    );

    const allowed = results.filter((result) => result.allowed);
    expect(allowed).toHaveLength(1);

    const refused = results.filter((result) => !result.allowed);
    expect(refused).toHaveLength(clients.length - 1);
    for (const result of refused) {
      expect(result).toMatchObject({ allowed: false, reason: 'concurrent' });
    }

    // The ledger agrees: one attempt, one row. Over-granting would show up
    // here as a second row even if the callers somehow agreed.
    const rows = await clients[0].agentRunReservation.findMany({ where: { userId: user } });
    expect(rows).toHaveLength(1);
  });

  it('shares one quota across connections rather than one per connection', async () => {
    const user = userId('shared-quota');

    // Five single-slot runs, each reserved and released on a *different*
    // connection. A per-process limiter would give each of these its own
    // allowance and never reach the limit.
    for (let i = 0; i < RATE_LIMIT.maxRunsPerWindow; i++) {
      const client = clientAt(i);
      const slot = await reserveAgentRun(user, Date.now(), RUN_COST.singleAgent, client);
      expect(slot.allowed).toBe(true);
      if (slot.allowed) await releaseAgentRunReservation(slot.reservationId, Date.now(), client);
    }

    const sixth = await reserveAgentRun(user, Date.now(), RUN_COST.singleAgent, clientAt(5));
    expect(sixth).toMatchObject({ allowed: false, reason: 'quota' });
    if (!sixth.allowed) expect(sixth.retryAfterSeconds).toBeGreaterThan(0);
  });

  it('charges a rewrite three slots, so a second one cannot start', async () => {
    const user = userId('rewrite-cost');

    const first = await reserveAgentRun(user, Date.now(), RUN_COST.rewrite, clientAt(0));
    expect(first.allowed).toBe(true);
    if (first.allowed)
      await releaseAgentRunReservation(first.reservationId, Date.now(), clientAt(0));

    // Six of five slots, so it is refused outright rather than part-charged.
    const second = await reserveAgentRun(user, Date.now(), RUN_COST.rewrite, clientAt(1));
    expect(second).toMatchObject({ allowed: false, reason: 'quota' });

    // Two slots remain, so an ordinary analysis still works.
    const analysis = await reserveAgentRun(user, Date.now(), RUN_COST.multiAgent, clientAt(2));
    expect(analysis.allowed).toBe(true);
  });

  it('frees a dead lease without refunding what it spent', async () => {
    const user = userId('dead-lease');
    const now = Date.now();

    // A run whose process died: reserved, never released, lease already past.
    await clients[0].agentRunReservation.create({
      data: {
        userId: user,
        cost: RUN_COST.multiAgent,
        reservedAt: new Date(now - RATE_LIMIT.leaseMs - 1_000),
        expiresAt: new Date(now - 1_000),
      },
    });

    // No longer in flight, so the user is not stuck behind a crash...
    const next = await reserveAgentRun(user, now, RUN_COST.multiAgent, clientAt(1));
    expect(next.allowed).toBe(true);
    if (next.allowed) await releaseAgentRunReservation(next.reservationId, now, clientAt(1));

    // ...but its cost still counts. Released, so the in-flight rule is out of
    // the way and quota is what answers: 2 + 2 spent, a third 2-slot run
    // would need 6 of 5.
    const third = await reserveAgentRun(user, now, RUN_COST.multiAgent, clientAt(2));
    expect(third).toMatchObject({ allowed: false, reason: 'quota' });
  });

  it('keeps an unexpired lease blocking even across a different connection', async () => {
    const user = userId('live-lease');

    const held = await reserveAgentRun(user, Date.now(), RUN_COST.singleAgent, clientAt(0));
    expect(held.allowed).toBe(true);

    // Another instance would use another connection. It must still see the
    // in-flight run.
    const elsewhere = await reserveAgentRun(user, Date.now(), RUN_COST.singleAgent, clientAt(3));
    expect(elsewhere).toMatchObject({ allowed: false, reason: 'concurrent' });
  });

  it('releases idempotently and never moves a timestamp twice', async () => {
    const user = userId('idempotent-release');

    const slot = await reserveAgentRun(user, Date.now(), RUN_COST.singleAgent, clientAt(0));
    expect(slot.allowed).toBe(true);
    if (!slot.allowed) return;

    await releaseAgentRunReservation(slot.reservationId, 1_000, clientAt(0));
    await releaseAgentRunReservation(slot.reservationId, 2_000, clientAt(1));

    const row = await clients[0].agentRunReservation.findUnique({
      where: { id: slot.reservationId },
    });
    expect(row?.releasedAt?.getTime()).toBe(1_000);
  });

  it('prunes rows that have aged out of the window', async () => {
    const user = userId('pruning');
    const now = Date.now();

    await clients[0].agentRunReservation.create({
      data: {
        userId: user,
        cost: RUN_COST.rewrite,
        reservedAt: new Date(now - RATE_LIMIT.windowMs - 60_000),
        expiresAt: new Date(now - RATE_LIMIT.windowMs),
        releasedAt: new Date(now - RATE_LIMIT.windowMs),
      },
    });

    // The stale row is past the window, so it must neither block this run nor
    // survive it.
    const slot = await reserveAgentRun(user, now, RUN_COST.rewrite, clientAt(0));
    expect(slot.allowed).toBe(true);

    const rows = await clients[0].agentRunReservation.findMany({ where: { userId: user } });
    expect(rows).toHaveLength(1);
    expect(rows[0].id).toBe(slot.allowed ? slot.reservationId : '');
  });
});
