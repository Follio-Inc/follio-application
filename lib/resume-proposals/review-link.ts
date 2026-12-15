/**
 * The link that takes someone from a rewrite proposed elsewhere to reviewing
 * it in the Builder.
 *
 * Shared between the MCP connector, which puts the link in its result, and the
 * Builder, which reads the parameter back — so the two cannot drift apart on
 * the spelling of a query key.
 *
 * The link carries no authority. It names a batch; it does not grant access to
 * one. Opening it still requires the Clerk session the Builder already demands,
 * and the batch is then fetched through the ownership-scoped proposal endpoint,
 * which answers a batch belonging to another user exactly as it answers one
 * that does not exist.
 */

/** Query key on `/builder` naming a proposal batch to open for review. */
export const REVIEW_BATCH_PARAM = 'proposals';

/** Relative path that opens the Builder with one batch ready to review. */
export function builderReviewPath(batchId: string): string {
  return `/builder?${REVIEW_BATCH_PARAM}=${encodeURIComponent(batchId)}`;
}
