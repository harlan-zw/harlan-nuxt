/**
 * Pure classification of transient Cloudflare D1 infrastructure failures.
 *
 * Shared across HTTP 503 reclassification, Sentry Drop Rules (`ignoreErrors`),
 * and outer queue-retry policies. Dependency free so `nuxt.config.ts` can
 * import it at build time.
 *
 * Distinct from `classifyD1RetryError` in `./d1`: `d1-overloaded` is
 * classified as transient here so HTTP callers receive a retryable 503 with
 * `Retry-After` and Sentry drops the blip, whereas in-request write retries
 * never replay overloaded errors in order not to amplify load shedding.
 */

/** Documented D1 failure families that clear on retry. */
export type InfraTransientReason
  = | 'd1-overloaded'
    | 'd1-connection'
    | 'd1-reset'
    | 'd1-unavailable'
    | 'd1-storage-fault'

export type InfraFailureClass
  = | { readonly _tag: 'Transient', readonly reason: InfraTransientReason }
    | { readonly _tag: 'Ordinary' }

/** Default `Retry-After` header duration in seconds for transient 503 answers. */
export const INFRA_TRANSIENT_RETRY_AFTER_SECONDS = 5

/**
 * Thrown when a guarded read-only D1 statement or batch misses its hard
 * timeout even after a primary-pinned retry.
 */
export class D1ReadUnavailableError extends Error {
  constructor(message = 'D1 read did not settle within the hard bound') {
    super(message)
    this.name = 'D1ReadUnavailableError'
  }
}

/**
 * Case-insensitive substrings per reason, checked in priority order.
 *
 * Memory, CPU, response size, and storage timeout errors stay ordinary because
 * replaying the same query hits the same bound.
 */
export const INFRA_TRANSIENT_SIGNALS: Readonly<Record<InfraTransientReason, readonly string[]>> = {
  'd1-overloaded': [
    'generating too much load',
    'D1 DB is overloaded',
  ],
  'd1-reset': [
    'D1_RESET_DO',
    'D1 DB reset because its code was updated',
    'storage caused object to be reset',
    // Match the Durable Object clause, never the generic "Connection closed" prefix.
    'Durable Object instance is no longer active',
  ],
  'd1-connection': [
    'Network connection lost',
    'cannot resolve d1 db due to transient issue on remote node',
    'Replica disconnected from primary',
  ],
  'd1-unavailable': [
    'D1ReadUnavailableError',
  ],
  'd1-storage-fault': [
    'D1_ERROR: internal error; reference =',
  ],
}

const INFRA_TRANSIENT_REASONS: readonly InfraTransientReason[] = [
  'd1-overloaded',
  'd1-reset',
  'd1-connection',
  'd1-unavailable',
  'd1-storage-fault',
]

export function isInfraTransientReason(value: unknown): value is InfraTransientReason {
  return INFRA_TRANSIENT_REASONS.includes(value as InfraTransientReason)
}

const MAX_CAUSE_DEPTH = 16

function readProp(target: object, key: string): unknown {
  try {
    return key in target
      ? (target as Record<string, unknown>)[key]
      : undefined
  }
  catch {
    // Host proxies or getters can throw on property access; treat as absent.
    return undefined
  }
}

function walkErrorChain(error: unknown, visit: (current: NonNullable<unknown>) => void): void {
  const queue: unknown[] = [error]
  const seen = new Set<unknown>()
  let visited = 0
  const enqueue = (value: unknown) => {
    if (value !== undefined && value !== null && visited + queue.length < MAX_CAUSE_DEPTH)
      queue.push(value)
  }
  while (queue.length > 0 && visited < MAX_CAUSE_DEPTH) {
    const current = queue.shift()
    if (current === undefined || current === null || seen.has(current))
      continue
    seen.add(current)
    visited++
    visit(current)
    if (typeof current === 'object') {
      enqueue(readProp(current, 'cause'))
      enqueue(readProp(current, 'raw'))
      enqueue(readProp(current, 'error'))
      enqueue(readProp(current, 'data'))
    }
  }
}

/** Collects messages from an error and its nested `cause` / `raw` / `error` / `data` chain, outermost first. */
export function causeMessages(error: unknown): string[] {
  const messages: string[] = []
  walkErrorChain(error, (current) => {
    if (typeof current !== 'object') {
      messages.push(String(current))
      return
    }
    const message = readProp(current, 'message')
    if (typeof message === 'string')
      messages.push(message)
  })
  return messages
}

function higherPriorityReason(
  current: InfraTransientReason | undefined,
  candidate: InfraTransientReason | undefined,
): InfraTransientReason | undefined {
  if (!candidate)
    return current
  if (!current)
    return candidate
  return INFRA_TRANSIENT_REASONS.indexOf(candidate) < INFRA_TRANSIENT_REASONS.indexOf(current)
    ? candidate
    : current
}

function matchTransientReason(text: string): InfraTransientReason | undefined {
  const lower = text.toLowerCase()
  for (const reason of INFRA_TRANSIENT_REASONS) {
    if (INFRA_TRANSIENT_SIGNALS[reason].some(signal => lower.includes(signal.toLowerCase())))
      return reason
  }
  return undefined
}

function matchObjectTexts(current: NonNullable<unknown>): InfraTransientReason | undefined {
  if (typeof current !== 'object')
    return matchTransientReason(String(current))
  let matched: InfraTransientReason | undefined
  const rawName = readProp(current, 'name')
  const rawMessage = readProp(current, 'message')
  const name = typeof rawName === 'string'
    ? rawName
    : undefined
  const message = typeof rawMessage === 'string'
    ? rawMessage
    : undefined
  if (name !== undefined || message !== undefined)
    matched = higherPriorityReason(matched, matchTransientReason([name, message].filter(part => part !== undefined).join(': ')))
  const statusMessage = readProp(current, 'statusMessage')
  if (typeof statusMessage === 'string')
    matched = higherPriorityReason(matched, matchTransientReason(statusMessage))
  const statusText = readProp(current, 'statusText')
  if (typeof statusText === 'string')
    matched = higherPriorityReason(matched, matchTransientReason(statusText))
  return matched
}

function classifyNode(
  error: unknown,
  ancestors: Set<unknown>,
  budget: { remaining: number },
): InfraFailureClass {
  if (error === undefined || error === null || budget.remaining <= 0 || ancestors.has(error))
    return { _tag: 'Ordinary' }

  budget.remaining--
  if (typeof error !== 'object') {
    const reason = matchTransientReason(String(error))
    return reason
      ? { _tag: 'Transient', reason }
      : { _tag: 'Ordinary' }
  }

  ancestors.add(error)
  try {
    // Compound failures (e.g. AggregateError bundling a primary failure and a
    // failed rollback) must never be masked as a single retryable infra blip.
    const errors = readProp(error, 'errors')
    if (Array.isArray(errors) && errors.length > 0)
      return { _tag: 'Ordinary' }

    let bestReason = matchObjectTexts(error)
    for (const key of ['cause', 'raw', 'error', 'data'] as const) {
      if (budget.remaining <= 0)
        break
      const nested = readProp(error, key)
      if (nested === undefined || nested === null)
        continue
      const nestedClass = classifyNode(nested, ancestors, budget)
      if (nestedClass._tag === 'Transient')
        bestReason = higherPriorityReason(bestReason, nestedClass.reason)
    }
    return bestReason
      ? { _tag: 'Transient', reason: bestReason }
      : { _tag: 'Ordinary' }
  }
  finally {
    ancestors.delete(error)
  }
}

/**
 * Classifies a thrown error across its nested `cause` / `raw` / `error` / `data` chain.
 */
export function classifyInfraFailure(error: unknown): InfraFailureClass {
  return classifyNode(error, new Set(), { remaining: MAX_CAUSE_DEPTH })
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** The same transient D1 signals compiled as case-insensitive RegExps for Sentry Drop Rules. */
export const INFRA_TRANSIENT_SENTRY_PATTERNS: readonly RegExp[] = INFRA_TRANSIENT_REASONS.flatMap(reason =>
  INFRA_TRANSIENT_SIGNALS[reason].map(signal => new RegExp(escapeRegExp(signal), 'i')),
)
