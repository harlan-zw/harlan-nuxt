/**
 * Zero-dependency Cloudflare Tail Worker factory for OOM and job attribution.
 *
 * A Tail Worker is the one delivery path that still executes after a producer
 * isolate dies from `exceededMemory` or `exceededCpu`. This module extracts
 * normalized routes, queue job markers (`cfjob:`), and slice identifiers
 * (`cfslice:`), redacts secrets and emails from untrusted log/error strings,
 * and writes compact rows to Workers Analytics Engine.
 */

export interface TailAnalyticsEngineDataPoint {
  blobs?: string[]
  doubles?: number[]
  indexes?: string[]
}

export interface TailAnalyticsEngineDataset {
  writeDataPoint: (event?: TailAnalyticsEngineDataPoint) => void
}

export interface TailTraceLog {
  readonly message: unknown
  readonly level?: string
  readonly timestamp?: number
}

export interface TailTraceException {
  readonly name: string
  readonly message: string
  readonly timestamp?: number
}

/** Structural subset of Cloudflare Workers `TraceItem`. */
export interface TailTraceItem {
  readonly scriptName?: string | null
  readonly outcome: string
  readonly entrypoint?: string | null
  readonly scriptVersion?: { readonly id?: string | null } | null
  readonly event?: unknown
  readonly logs?: readonly TailTraceLog[]
  readonly exceptions?: readonly TailTraceException[]
  readonly cpuTime?: number
  readonly wallTime?: number
  readonly eventTimestamp?: number | null
}

/** Closed trigger vocabulary aligned with `workers_trace_events`. */
export type TailTrigger
  = | 'alarm'
    | 'fetch'
    | 'queue'
    | 'rpc'
    | 'scheduled'
    | 'unknown'
    | 'websocket'

export interface TailAttribution {
  readonly trigger: TailTrigger
  /** Normalized request path, queue name (plus `#job`), cron expression, or RPC method. */
  readonly target: string
  /** Messages in the batch for queue triggers, `0` elsewhere. */
  readonly batchSize: number
}

export interface DefaultTailWorkerEnv extends Record<string, unknown> {
  WORKER_INVOCATIONS?: TailAnalyticsEngineDataset
}

export interface CreateTailWorkerOptions<Env extends Record<string, unknown> = DefaultTailWorkerEnv> {
  /** Analytics Engine dataset binding name on `env`. Defaults to `'WORKER_INVOCATIONS'`. */
  binding?: keyof Env & string
  /** Worker name written in the `scheduled` canary row. Defaults to `'tail-worker'`. */
  workerName?: string
  /** Dataset name written in the `scheduled` canary row. Defaults to `'worker_invocations'`. */
  datasetName?: string
  /** Analytics Engine index for the `scheduled` canary row. Defaults to `'tail-health'`. */
  healthIndex?: string
  /** Prefix written by queue consumers before each job runs. Defaults to `'cfjob:'`. */
  jobMarkerPrefix?: string
  /** Prefix written by slice jobs before their first await. Defaults to `'cfslice:'`. */
  sliceMarkerPrefix?: string
  /** Validation regex applied to extracted slice identifiers. Defaults to `/^\d{1,12}$/`. */
  sliceIdPattern?: RegExp
  /**
   * Queue job names whose `outcome === 'ok'` invocations are still recorded
   * (for per-job CPU attribution). Pass a list to use the `'ok-job'` index, or
   * a map from job name to Analytics Engine index (e.g. `{ 'pro:crawl-slice': 'ok-crawl-slice' }`).
   */
  recordOkJobs?: readonly string[] | Readonly<Record<string, string>>
  /**
   * Optional mapper for recording selected `outcome === 'ok'` invocations with
   * a custom data point (such as surface fetch timings). Return a data point to
   * write it and skip default processing, or `undefined` to continue.
   */
  mapOkEvent?: (event: TailTraceItem, attribution: TailAttribution) => TailAnalyticsEngineDataPoint | undefined
  /** Called when writing a data point throws. Defaults to `console.error`. */
  onWriteError?: (error: unknown, event: TailTraceItem) => void
}

export interface TailWorkerHandler<Env extends Record<string, unknown> = DefaultTailWorkerEnv> {
  scheduled: (controller: unknown, env: Env) => void
  tail: (events: readonly TailTraceItem[], env: Env) => void
}

export const DEFAULT_JOB_TRACE_MARKER_PREFIX = 'cfjob:'
export const DEFAULT_SLICE_TRACE_MARKER_PREFIX = 'cfslice:'
export const DEFAULT_SLICE_ID_PATTERN = /^\d{1,12}$/

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const NUMERIC_RE = /^\d+$/
const HEX_ID_RE = /^[0-9a-f]{16,}$/i
const PREFIXED_ID_RE = /^[a-z]{1,5}_[A-Za-z0-9]{6,}$/
const OPAQUE_ID_RE = /^(?=.*\d)[A-Z0-9]{16,}$/i

const SECRET_RE = /\b(?:key|token|secret|password|authorization|api[-_]?key|(?:set-)?cookie)(?:\\?["'])?\s*[=:]\s*(?:\\"[^"]*\\"|"[^"]*"|'[^']*'|[^\s"',}\\]+)/gi
const QUERY_STRING_RE = /\?\S*/g
const EMAIL_RE = /\b[\w.%+-]+@[\w.-]+\.[a-z]{2,}\b/gi
const BEARER_RE = /\b(?:bearer|basic)\s+[^\s"',}\\]+/gi

function normalisePathSegment(segment: string): string {
  if (
    UUID_RE.test(segment)
    || NUMERIC_RE.test(segment)
    || HEX_ID_RE.test(segment)
    || PREFIXED_ID_RE.test(segment)
    || OPAQUE_ID_RE.test(segment)
  ) {
    return ':id'
  }
  return segment
}

/**
 * Strips the query string and collapses dynamic identifier segments to `:id`
 * while keeping kebab-case route words intact.
 */
export function normaliseTailPath(url: string, options: { maxLength?: number } = {}): string {
  const maxLength = options.maxLength ?? 128
  let pathname: string
  try {
    pathname = new URL(url).pathname
  }
  catch {
    // Strip any query string before keeping the raw prefix so secrets never leak.
    return (url.split('?')[0] ?? '').slice(0, maxLength)
  }
  return pathname
    .split('/')
    .map(normalisePathSegment)
    .join('/')
    .slice(0, maxLength)
}

/**
 * Redacts credentials, bearer/basic headers, emails, and query strings from
 * untrusted log or exception text before persistence.
 */
export function redactTailText(text: string): string {
  return text
    // Bearer/Basic first so `Authorization: Bearer sk_...` cannot leave the token behind.
    .replace(BEARER_RE, '[redacted]')
    .replace(SECRET_RE, '[redacted]')
    .replace(EMAIL_RE, '[email]')
    .replace(QUERY_STRING_RE, '?[redacted]')
}

/**
 * Extracts the last queue job marker (`cfjob:<name>`) emitted during an
 * invocation. Scans backward because a batch may run several jobs before failing.
 */
export function extractTailJobName(
  logs: readonly TailTraceLog[] | undefined,
  prefix = DEFAULT_JOB_TRACE_MARKER_PREFIX,
): string | null {
  if (!logs?.length)
    return null
  for (let index = logs.length - 1; index >= 0; index--) {
    const parts = logs[index]?.message
    if (!Array.isArray(parts))
      continue
    for (const part of parts) {
      if (typeof part === 'string' && part.startsWith(prefix)) {
        const name = part.slice(prefix.length).trim()
        if (name)
          return name.slice(0, 96)
      }
    }
  }
  return null
}

/**
 * Extracts the last validated slice identifier (`cfslice:<id>`) emitted during
 * an invocation, or `''` when absent or invalid.
 */
export function extractTailSliceId(
  logs: readonly TailTraceLog[] | undefined,
  options: { prefix?: string, pattern?: RegExp } = {},
): string {
  if (!logs?.length)
    return ''
  const prefix = options.prefix ?? DEFAULT_SLICE_TRACE_MARKER_PREFIX
  const rawPattern = options.pattern ?? DEFAULT_SLICE_ID_PATTERN
  const pattern = rawPattern.global || rawPattern.sticky
    ? new RegExp(rawPattern.source, rawPattern.flags.replace(/[gy]/g, ''))
    : rawPattern
  for (let index = logs.length - 1; index >= 0; index--) {
    const parts = logs[index]?.message
    if (!Array.isArray(parts))
      continue
    for (const part of parts) {
      if (typeof part === 'string' && part.startsWith(prefix)) {
        const id = part.slice(prefix.length).trim()
        return pattern.test(id)
          ? id
          : ''
      }
    }
  }
  return ''
}

/**
 * Extracts the last log message emitted before the invocation stopped,
 * redacted and bounded for Analytics Engine storage.
 */
export function extractLastTailLogMessage(
  logs: readonly TailTraceLog[] | undefined,
  maxLength = 512,
): string {
  const last = logs?.at(-1)
  if (!last)
    return ''
  try {
    return redactTailText(JSON.stringify(last.message)).slice(0, maxLength)
  }
  catch {
    // Circular log payloads must not drop the surrounding trace row.
    return ''
  }
}

/**
 * Attributes a Cloudflare trace event to a closed trigger and handler target.
 */
export function attributeTailEvent(
  event: unknown,
  entrypoint: string,
  logs?: readonly TailTraceLog[],
  options: { jobMarkerPrefix?: string } = {},
): TailAttribution {
  const none: TailAttribution = { trigger: 'unknown', target: entrypoint, batchSize: 0 }
  if (!event || typeof event !== 'object')
    return none
  const record = event as Record<string, unknown>

  if (typeof record.queue === 'string') {
    const job = extractTailJobName(logs, options.jobMarkerPrefix)
    return {
      trigger: 'queue',
      target: job
        ? `${record.queue}#${job}`
        : record.queue,
      batchSize: typeof record.batchSize === 'number'
        ? record.batchSize
        : 0,
    }
  }
  if (typeof record.cron === 'string')
    return { trigger: 'scheduled', target: record.cron, batchSize: 0 }
  if (typeof record.rpcMethod === 'string')
    return { trigger: 'rpc', target: `${entrypoint}#${record.rpcMethod}`, batchSize: 0 }
  if (record.getWebSocketEvent)
    return { trigger: 'websocket', target: entrypoint, batchSize: 0 }
  if (record.scheduledTime !== undefined && record.cron === undefined)
    return { trigger: 'alarm', target: entrypoint, batchSize: 0 }

  const request = record.request as { url?: unknown } | undefined
  if (request && typeof request.url === 'string') {
    return {
      trigger: 'fetch',
      target: normaliseTailPath(request.url),
      batchSize: 0,
    }
  }

  return none
}

function resolveOkJobIndexes(
  input: readonly string[] | Readonly<Record<string, string>> | undefined,
): Map<string, string> {
  const map = new Map<string, string>()
  if (!input)
    return map
  if (Array.isArray(input)) {
    for (const job of input)
      map.set(job, 'ok-job')
    return map
  }
  for (const [job, index] of Object.entries(input))
    map.set(job, index)
  return map
}

function findMatchingOkJobIndex(target: string, okJobs: Map<string, string>): string | undefined {
  for (const [job, index] of okJobs) {
    if (target.endsWith(`#${job}`))
      return index
  }
  return undefined
}

function readDataset<Env extends Record<string, unknown>>(
  env: Env,
  binding: string,
): TailAnalyticsEngineDataset | undefined {
  const candidate = env?.[binding]
  if (candidate && typeof candidate === 'object' && 'writeDataPoint' in candidate && typeof candidate.writeDataPoint === 'function')
    return candidate as TailAnalyticsEngineDataset
  return undefined
}

/**
 * Creates a Cloudflare Tail Worker export (`{ scheduled, tail }`) that records
 * failed invocations, optional selected successful invocations, and a scheduled
 * canary point to Workers Analytics Engine.
 */
export function createTailWorker<Env extends Record<string, unknown> = DefaultTailWorkerEnv>(
  options: CreateTailWorkerOptions<Env> = {},
): TailWorkerHandler<Env> {
  const binding = options.binding ?? 'WORKER_INVOCATIONS'
  const workerName = options.workerName ?? 'tail-worker'
  const datasetName = options.datasetName ?? 'worker_invocations'
  const healthIndex = options.healthIndex ?? 'tail-health'
  const jobMarkerPrefix = options.jobMarkerPrefix ?? DEFAULT_JOB_TRACE_MARKER_PREFIX
  const sliceMarkerPrefix = options.sliceMarkerPrefix ?? DEFAULT_SLICE_TRACE_MARKER_PREFIX
  const sliceIdPattern = options.sliceIdPattern ?? DEFAULT_SLICE_ID_PATTERN
  const okJobIndexes = resolveOkJobIndexes(options.recordOkJobs)
  const onWriteError = options.onWriteError ?? ((error: unknown) => {
    console.error('tail.write_failed', error instanceof Error
      ? error.message
      : String(error))
  })

  return {
    scheduled(_controller, env) {
      const dataset = readDataset(env, binding)
      if (!dataset)
        throw new Error(`${binding} binding is missing`)
      dataset.writeDataPoint({
        blobs: [
          workerName,
          'health',
          'scheduled',
          datasetName,
        ],
        doubles: [1],
        indexes: [healthIndex],
      })
    },

    tail(events, env) {
      const dataset = readDataset(env, binding)
      if (!dataset)
        return

      for (const event of events) {
        try {
          const entrypoint = event.entrypoint ?? ''
          const attribution = attributeTailEvent(event.event, entrypoint, event.logs, { jobMarkerPrefix })

          if (event.outcome === 'ok' && options.mapOkEvent) {
            const customPoint = options.mapOkEvent(event, attribution)
            if (customPoint) {
              dataset.writeDataPoint(customPoint)
              continue
            }
          }

          const okJobIndex = event.outcome === 'ok' && attribution.trigger === 'queue'
            ? findMatchingOkJobIndex(attribution.target, okJobIndexes)
            : undefined
          if (event.outcome === 'ok' && !okJobIndex)
            continue

          const exception = event.exceptions?.[0]

          dataset.writeDataPoint({
            blobs: [
              event.scriptName ?? '',
              event.outcome,
              attribution.trigger,
              attribution.target,
              entrypoint,
              event.scriptVersion?.id ?? '',
              (exception?.name ?? '').slice(0, 128),
              redactTailText(exception?.message ?? '').slice(0, 512),
              extractLastTailLogMessage(event.logs),
              extractTailSliceId(event.logs, { prefix: sliceMarkerPrefix, pattern: sliceIdPattern }),
            ],
            doubles: [
              event.cpuTime ?? 0,
              event.wallTime ?? 0,
              attribution.batchSize,
              event.logs?.length ?? 0,
            ],
            indexes: [okJobIndex ?? event.outcome],
          })
        }
        catch (error) {
          onWriteError(error, event)
        }
      }
    },
  }
}
