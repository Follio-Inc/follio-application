/**
 * Rate limit for the Resume Agent endpoint — compatibility surface.
 *
 * The limiter used to live here as a module-level `Map`, which made it
 * process-local: counts reset on restart and every serverless instance counted
 * separately, so N instances allowed N times the quota. The file header said so
 * plainly and left the durable version as future work.
 *
 * That work is done. The limiter now reserves slots in Postgres under a
 * per-user advisory lock, so one quota is shared by every entry point and every
 * instance — the web route, the rewrite route and the MCP connector all meter
 * against the same rows. The semantics are unchanged: five slots per ten
 * minutes per user, one run in flight, a rewrite costing three slots.
 *
 * This file stays so the paths everything already imports keep resolving. The
 * implementation is in `lib/agent-rate-limit/`, which is where a helper shared
 * by routes, services and the MCP server belongs.
 */

export {
  reserveAgentRun,
  releaseAgentRunReservation,
  RATE_LIMIT,
  RUN_COST,
  type AgentRunReservation,
  type RateLimitRejection,
} from '@/lib/agent-rate-limit/reservation';
