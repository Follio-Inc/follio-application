import { AI_CONNECTOR_SCOPES, type AiConnectorScope } from './constants';

export type { AiConnectorScope };

const SCOPE_SET = new Set<string>(AI_CONNECTOR_SCOPES);

/**
 * What a client gets when it asks for scopes but names none that Follio knows.
 *
 * Read is the least authority that still lets a connection do anything at all,
 * so a client that asked for something unrelated gets the weakest grant rather
 * than the strongest.
 */
const FALLBACK_SCOPE: AiConnectorScope = 'follio.read';

/**
 * Turn an OAuth `scope` parameter into the scopes Follio will grant.
 *
 * Two different situations, deliberately answered differently:
 *
 *   - **No scope at all** (absent or blank). RFC 6749 §3.3 lets the server
 *     apply a default, and Follio's is the full set. That is safe here because
 *     the consent screen renders exactly these scopes and the user has to press
 *     Allow, so nothing is granted that they were not shown. Unchanged.
 *
 *   - **A scope string naming nothing Follio recognises** (e.g. a client that
 *     sends `openid email` out of habit). This used to fall through to the same
 *     full set, which handed `follio.apply` — delete a resume, apply a draft —
 *     to a client that never asked for any of it. Least privilege says the
 *     answer is the weakest scope, not the strongest.
 *
 * A string naming at least one Follio scope is filtered to those, as before, so
 * every client that speaks Follio's scopes is unaffected.
 */
export function parseScopeString(value: string | null | undefined): AiConnectorScope[] {
  if (!value || !value.trim()) {
    return [...AI_CONNECTOR_SCOPES];
  }

  const requested = value
    .split(/[\s,]+/)
    .map((scope) => scope.trim())
    .filter(Boolean);

  const allowed = requested.filter((scope): scope is AiConnectorScope => SCOPE_SET.has(scope));
  return allowed.length > 0 ? uniqueScopes(allowed) : [FALLBACK_SCOPE];
}

/**
 * Filter an arbitrary scope list down to the ones Follio knows, deduplicated
 * and in a fixed order.
 *
 * Takes `readonly string[]` so a list read back from the database can be passed
 * straight in. Unlike `parseScopeString` this has no default branch: an input
 * naming nothing recognisable yields an empty list, which is the honest answer
 * for a grant that has already been made. Only a *request* gets a default.
 */
export function uniqueScopes(scopes: readonly string[]): AiConnectorScope[] {
  return AI_CONNECTOR_SCOPES.filter((scope) => scopes.includes(scope));
}

export function hasScope(granted: string[], needed: AiConnectorScope): boolean {
  return granted.includes(needed);
}

export function formatScopeList(scopes: string[]): string {
  return scopes.join(' ');
}
