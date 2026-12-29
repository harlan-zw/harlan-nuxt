/**
 * Pure classification of transient Cloudflare D1 and KV infrastructure failures.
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

/** D1 and KV failure families that clear on retry. */
export type InfraTransientReason
  = | 'd1-overloaded'
    | 'd1-connection'
    | 'd1-reset'
    | 'd1-unavailable'
    | 'd1-storage-fault'
    | 'kv-unavailable'

/**
 * Case-insensitive substrings that an app adds, by reason. A built-in reason
 * gains signals, and any other key becomes a reason of the app. Strings only,
 * because the module option travels through runtime config.
 */
export type InfraTransientExtraSignals<Reason extends string = string & {}>
  = Readonly<Partial<Record<InfraTransientReason | Reason, readonly string[]>>>

export type InfraFailureClass<Reason extends string = InfraTransientReason>
  = | { readonly _tag: 'Transient', readonly reason: Reason }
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
 * Case-insensitive substrings or patterns per reason, checked in priority order.
 *
 * Memory, CPU, response size, storage timeout, and subrequest limit errors stay
 * ordinary because the same request hits the same bound again.
 */
export const INFRA_TRANSIENT_SIGNALS: Readonly<Record<InfraTransientReason, readonly (string | RegExp)[]>> = {
  'd1-overloaded': [
    'generating too much load',
    'D1 DB is overloaded',
    'database is overloaded',
    'Requests queued for too long',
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
  'kv-unavailable': [
    // workerd words it `KV <OP> failed: <status> <statusText>`. A 4xx is our own bug.
    /\bKV [A-Z_]+ failed: (?:429|5\d\d)\b/,
  ],
}

const INFRA_TRANSIENT_REASONS: readonly InfraTransientReason[] = [
  'd1-overloaded',
  'd1-reset',
  'd1-connection',
  'd1-unavailable',
  'd1-storage-fault',
  'kv-unavailable',
]

export function isInfraTransientReason(value: unknown): value is InfraTransientReason {
  return INFRA_TRANSIENT_REASONS.includes(value as InfraTransientReason)
}

type SignalTable = readonly (readonly [reason: string, signals: readonly (string | RegExp)[]])[]

/** Built-in reasons first, so an app never renames a failure that has a reason. */
function toSignalTable(extraSignals: InfraTransientExtraSignals = {}): SignalTable {
  const extras = Object.entries(extraSignals)
    // A blank substring matches every failure.
    .map(([reason, signals]) => [
      reason,
      (signals ?? []).filter(signal => signal.trim() !== ''),
    ] as const)
  return [
    ...INFRA_TRANSIENT_REASONS.map(reason => [
      reason,
      [
        ...INFRA_TRANSIENT_SIGNALS[reason],
        ...extras.flatMap(([extraReason, signals]) => extraReason === reason
          ? signals
          : []),
      ],
    ] as const),
    ...extras.filter(([reason]) => !isInfraTransientReason(reason)),
  ]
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

/** The position in the table is the priority. `Infinity` is no match. */
function matchRank(text: string, table: SignalTable): number {
  const lower = text.toLowerCase()
  const rank = table.findIndex(([, signals]) => signals.some(signal => typeof signal === 'string'
    ? lower.includes(signal.toLowerCase())
    : signal.test(text)))
  return rank === -1
    ? Infinity
    : rank
}

function matchObjectRank(current: object, table: SignalTable): number {
  const texts = [
    'name',
    'message',
    'statusMessage',
    'statusText',
  ].map((key) => {
    const value = readProp(current, key)
    return typeof value === 'string'
      ? value
      : undefined
  })
  const [name, message, ...statuses] = texts
  const title = [name, message].filter(part => part !== undefined).join(': ')
  return Math.min(...[title, ...statuses].map(text => matchRank(text ?? '', table)))
}

function rankNode(
  error: unknown,
  table: SignalTable,
  ancestors: Set<unknown>,
  budget: { remaining: number },
): number {
  if (error === undefined || error === null || budget.remaining <= 0 || ancestors.has(error))
    return Infinity

  budget.remaining--
  if (typeof error !== 'object')
    return matchRank(String(error), table)

  ancestors.add(error)
  try {
    // Compound failures (e.g. AggregateError bundling a primary failure and a
    // failed rollback) must never be masked as a single retryable infra blip.
    const errors = readProp(error, 'errors')
    if (Array.isArray(errors) && errors.length > 0)
      return Infinity

    let rank = matchObjectRank(error, table)
    for (const key of ['cause', 'raw', 'error', 'data'] as const) {
      const nested = readProp(error, key)
      if (nested !== undefined && nested !== null)
        rank = Math.min(rank, rankNode(nested, table, ancestors, budget))
    }
    return rank
  }
  finally {
    ancestors.delete(error)
  }
}

/**
 * Classifies a thrown error across its nested `cause` / `raw` / `error` / `data` chain.
 *
 * Pass the same `extraSignals` here, to `infraTransientSentryPatterns`, and to
 * the `infraTransient503` module option, so one failure never gets two answers.
 */
export function classifyInfraFailure<Reason extends string = never>(
  error: unknown,
  extraSignals?: InfraTransientExtraSignals<Reason>,
): InfraFailureClass<InfraTransientReason | Reason> {
  const table = toSignalTable(extraSignals)
  const reason = table[rankNode(error, table, new Set(), { remaining: MAX_CAUSE_DEPTH })]?.[0]
  return reason === undefined
    ? { _tag: 'Ordinary' }
    : { _tag: 'Transient', reason: reason as InfraTransientReason | Reason }
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** The same signals as RegExps for Sentry Drop Rules (`ignoreErrors`). */
export function infraTransientSentryPatterns(extraSignals?: InfraTransientExtraSignals): RegExp[] {
  return toSignalTable(extraSignals).flatMap(([, signals]) => signals.map(signal => typeof signal === 'string'
    ? new RegExp(escapeRegExp(signal), 'i')
    : signal))
}
