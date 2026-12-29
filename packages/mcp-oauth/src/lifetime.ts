/**
 * How long a connection lives, stated in full.
 *
 * `@cloudflare/workers-oauth-provider` ends a grant 30 days after consent by
 * default, however often the client refreshes it. A registration ends after 90
 * days, and then even a new approval of the same client fails. A server that
 * sets nothing therefore ends the access of a customer who uses it every day.
 */

/** Every field is required, and the names match the provider's own options. */
export interface McpGrantLifetime {
  /** Seconds that a new grant lives without a refresh. */
  readonly refreshTokenTTL: number
  /** Seconds that each refresh adds from that moment. */
  readonly refreshTokenIdleTTL: number
  /** Seconds that a client registration lives after it is written. */
  readonly clientRegistrationTTL: number
}

const DAY_SECONDS = 24 * 60 * 60
/** Workers KV refuses a shorter expiry. */
const MIN_TTL_SECONDS = 60

/**
 * Lifetimes for a grant that ends after `idleSeconds` without use.
 *
 * The provider renews a registration only when a token request finds it past
 * half its life. So half of it must cover a whole idle window, plus a day of
 * slack. A grant then never outlives the registration that issued it.
 */
export function mcpGrantLifetime(policy: { readonly idleSeconds: number }): McpGrantLifetime {
  const { idleSeconds } = policy
  if (!Number.isSafeInteger(idleSeconds) || idleSeconds < MIN_TTL_SECONDS)
    throw new RangeError(`idleSeconds must be an integer of at least ${MIN_TTL_SECONDS}. Received ${idleSeconds}.`)
  return {
    refreshTokenTTL: idleSeconds,
    refreshTokenIdleTTL: idleSeconds,
    clientRegistrationTTL: 2 * (idleSeconds + DAY_SECONDS),
  }
}

export type McpClientRegistrationDecision
  = | {
    _tag: 'Stamp'
    /** Write this over the stored record. */
    record: Record<string, unknown>
    expirationTtl: number
  }
  | { _tag: 'Current' }
  | { _tag: 'NotStored' }

/**
 * Make a registration from provider 0.10.x renewable.
 *
 * That version stored a 90 day KV expiry and no `registrationExpiresAt`.
 * Version 1.4 never renews a record without that field, so it would end under a
 * live grant. Read `client:<id>` at each token request and write what `Stamp`
 * returns. The provider keeps the record from then on.
 *
 * A record from the provider's `createClient()` has no expiry and no
 * `registrationExpiresAt` either. Do not pass one: the stamp would end it.
 */
export function stampMcpClientRegistration(
  stored: unknown,
  lifetime: McpGrantLifetime,
  nowSeconds: number,
): McpClientRegistrationDecision {
  if (!stored || typeof stored !== 'object')
    return { _tag: 'NotStored' }
  if ('registrationExpiresAt' in stored)
    return { _tag: 'Current' }
  return {
    _tag: 'Stamp',
    record: { ...stored, registrationExpiresAt: nowSeconds + lifetime.clientRegistrationTTL },
    expirationTtl: lifetime.clientRegistrationTTL,
  }
}
