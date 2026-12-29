import type { H3Event } from 'h3'

/**
 * Pure stall watchdog and hop telemetry primitives for Cloudflare D1.
 *
 * The watchdog fires from inside a request that has not settled yet, so an
 * invocation cut off by Cloudflare's ~100s edge cap still leaves a diagnostic
 * line naming whether it was blocked on an unsettled D1 wave or idle on
 * something else.
 */

export type D1SessionConstraint = 'bookmark' | 'first-primary' | 'first-unconstrained' | 'primary'

/**
 * Live state of one request's D1 session, read while the request is still
 * running.
 */
export interface D1SessionProbe {
  constraint: D1SessionConstraint | null
  bookmark: string | null
  /** D1 calls started and not yet settled. Zero means D1 is not what the request awaits. */
  inFlight: number
  /** Epoch ms when the current in-flight burst began. `null` when nothing is in flight. */
  waveStartedAt: number | null
  /** Sequential round trips so far. A parallel fan-out counts once. */
  waves: number
  /** Individual statements executed, batch members counted separately. */
  queries: number
  /** `batch()` calls issued. */
  batches: number
  /** Wall time inside D1 calls that have settled. Excludes any stalled call. */
  d1Ms: number
  /** Reads served by the primary instance. */
  primaryReads: number
  /** Reads served by a read replica. */
  replicaReads: number
  /** D1 session resets seen during this request, recovered or not. */
  recoveries: number
  /** Resets that could not be replayed. */
  unrecovered: number
}

/**
 * Per-request D1 round-trip accounting read after a request finishes.
 */
export interface D1HopStats {
  /** Individual statements executed, batch members counted separately. */
  queries: number
  /** `batch()` calls; each is one round trip regardless of size. */
  batches: number
  /** Sequential round trips. A parallel fan-out counts once. */
  waves: number
  /** Wall time inside D1 calls in milliseconds. */
  d1Ms: number
  /** Reads served by the primary instance (`meta.served_by_primary === true`). */
  primaryReads: number
  /** Reads served by a read replica (`meta.served_by_primary === false`). */
  replicaReads: number
  /** Count per serving region, e.g. `{ OC: 1, WNAM: 11 }`. */
  regions: Record<string, number>
  /** D1 session resets seen during this request, recovered or not. */
  recoveries: number
  /** Resets that could not be replayed. */
  unrecovered: number
  /**
   * The single slowest statement that settled past the slow-query threshold.
   * Only the worst statement is kept per request.
   */
  slowest: { stmt: string, ms: number } | null
}

/** Payload passed to the `d1:stall-probe` Nitro hook. */
export interface D1StallProbePayload {
  /** Mutable. Consumers push a live probe reader for each D1 database they own. */
  probes: Array<(event: H3Event) => D1SessionProbe | null>
  /** Mutable. Consumers push a pin callback invoked when a request is waiting on D1. */
  pins: Array<(event: H3Event) => void>
}

/** Payload passed to the `d1:hop-stats` Nitro hook. */
export interface D1HopStatsPayload {
  /** Mutable. Consumers push a hop-stats reader for each D1 database they own. */
  readers: Array<(event: H3Event) => D1HopStats | null>
}

export type D1BookmarkOrigin
  = | { readonly _tag: 'absent' }
    | { readonly _tag: 'cookie', readonly issuedAt: number | null }

export type D1StallVerdict = 'd1-wait' | 'idle' | 'no-session' | 'probe-error'

export type D1StallStage = 'early' | 'pre-cap'

export type D1ProbeResult
  = | { readonly _tag: 'probe', readonly probe: D1SessionProbe }
    | { readonly _tag: 'no-session' }
    | { readonly _tag: 'unreadable', readonly message: string }
    | { readonly _tag: 'disabled' }

export interface D1StallObservation {
  stage: D1StallStage
  /** Threshold that armed this check. True by construction even when the Workers clock is frozen. */
  waitedMs: number
  /** Elapsed time reported by `now()`. Far below `waitedMs` indicates a frozen clock. */
  clockMs: number
  path: string
  probe: D1ProbeResult
  bookmark: D1BookmarkOrigin
  now: number
  /** Minimum unsettled-wave age before `early` emits a stall record. */
  minWaveMs: number
}

export type D1StallDecision
  = | { readonly _tag: 'emit', readonly verdict: D1StallVerdict, readonly ctx: Record<string, unknown> }
    | { readonly _tag: 'skip', readonly reason: 'disabled' | 'no-d1-wait' | 'wave-too-young' }

export interface D1HopTelemetryDecision {
  readonly slowQuery: {
    readonly stmt: string
    readonly ms: number
    readonly queries: number
    readonly waves: number
  } | null
  readonly requestHops: Omit<D1HopStats, 'slowest'> | null
}

/** Diagnostic snapshot delay while the request is still alive and might recover. */
export const D1_STALL_EARLY_MS = 20_000
/** Attribution snapshot delay before Cloudflare's ~100s edge cap cuts off the invocation. */
export const D1_STALL_PRE_CAP_MS = 85_000
/** Minimum unsettled-wave age before `early` classifies a D1 wait as a stall. */
export const D1_STALL_MIN_WAVE_MS = 10_000
/** Default sequential wave threshold for emitting `d1.request_hops`. */
export const D1_DEFAULT_MAX_EXPECTED_WAVES = 8

const MAX_STALL_PATH_CHARS = 64
const D1_BOOKMARK_ORIGIN = Symbol.for('@harlan-zw/nuxt-cloudflare:d1-bookmark-origin')

/**
 * Extracts the leading sequence segments of a D1 bookmark (for example
 * `000000f2-00000002`), returning `null` for values that do not match the
 * hyphen-delimited bookmark format so opaque tokens are never logged whole.
 */
export function bookmarkPosition(bookmark: string): string | null {
  const parts = bookmark.split('-')
  if (parts.length < 3)
    return null
  return `${parts[0]}-${parts[1]}`.slice(0, 32)
}

/** Record where this request's inbound bookmark came from. Observability only. */
export function setD1BookmarkOrigin(
  requestContext: Record<PropertyKey, unknown>,
  origin: D1BookmarkOrigin,
): void {
  Object.defineProperty(requestContext, D1_BOOKMARK_ORIGIN, {
    value: origin,
    writable: true,
    configurable: true,
  })
}

/** Read the inbound bookmark origin for a request context, defaulting to `{ _tag: 'absent' }`. */
export function readD1BookmarkOrigin(
  requestContext: Record<PropertyKey, unknown> | undefined,
): D1BookmarkOrigin {
  const origin = requestContext?.[D1_BOOKMARK_ORIGIN]
  if (origin && typeof origin === 'object' && '_tag' in origin) {
    const tag = (origin as { _tag?: unknown })._tag
    if (tag === 'absent' || tag === 'cookie')
      return origin as D1BookmarkOrigin
  }
  return { _tag: 'absent' }
}

function verdictOf(result: D1ProbeResult): D1StallVerdict {
  if (result._tag === 'unreadable')
    return 'probe-error'
  if (result._tag !== 'probe')
    return 'no-session'
  return result.probe.inFlight > 0
    ? 'd1-wait'
    : 'idle'
}

function bookmarkAgeMs(origin: D1BookmarkOrigin, now: number): number | null {
  if (origin._tag !== 'cookie' || origin.issuedAt == null)
    return null
  return Math.max(0, now - origin.issuedAt)
}

/**
 * Field order is deliberate: a tail Worker keeps only the first 512 characters
 * of the last log line, so discriminators come first and `path` comes last.
 */
function formatStallContext(
  obs: D1StallObservation,
  verdict: D1StallVerdict,
  waveMs: number | null,
): Record<string, unknown> {
  const probe = obs.probe._tag === 'probe'
    ? obs.probe.probe
    : null
  return {
    waited: obs.waitedMs,
    verdict,
    inFlight: probe?.inFlight ?? 0,
    waveMs,
    bm: obs.bookmark._tag === 'cookie'
      ? 'cookie'
      : 'absent',
    bmAgeMs: bookmarkAgeMs(obs.bookmark, obs.now),
    bmPos: probe?.bookmark
      ? bookmarkPosition(probe.bookmark)
      : null,
    constraint: probe?.constraint ?? null,
    waves: probe?.waves ?? 0,
    queries: probe?.queries ?? 0,
    batches: probe?.batches ?? 0,
    d1Ms: probe?.d1Ms ?? 0,
    primaryReads: probe?.primaryReads ?? 0,
    replicaReads: probe?.replicaReads ?? 0,
    recoveries: probe?.recoveries ?? 0,
    unrecovered: probe?.unrecovered ?? 0,
    clockMs: obs.clockMs,
    path: obs.path.slice(0, MAX_STALL_PATH_CHARS),
    ...(obs.probe._tag === 'unreadable'
      ? {
          probeErr: obs.probe.message.slice(0, 120),
        }
      : {}),
  }
}

/**
 * Decides whether a stall observation should emit a diagnostic line.
 *
 * `early` emits only for an unsettled D1 wave older than `minWaveMs` (or a
 * broken probe), avoiding noise from slow non-D1 upstream fetches. `pre-cap`
 * emits whatever it sees so an idle verdict rules D1 out.
 */
export function decideD1Stall(obs: D1StallObservation): D1StallDecision {
  if (obs.probe._tag === 'disabled')
    return { _tag: 'skip', reason: 'disabled' }

  const verdict = verdictOf(obs.probe)
  const startedAt = obs.probe._tag === 'probe'
    ? obs.probe.probe.waveStartedAt
    : null
  const waveMs = startedAt == null
    ? null
    : Math.max(0, obs.now - startedAt)

  if (obs.stage === 'early' && verdict !== 'probe-error') {
    if (verdict !== 'd1-wait')
      return { _tag: 'skip', reason: 'no-d1-wait' }
    if (waveMs == null || waveMs < obs.minWaveMs)
      return { _tag: 'skip', reason: 'wave-too-young' }
  }

  return {
    _tag: 'emit',
    verdict,
    ctx: formatStallContext(obs, verdict, waveMs),
  }
}

/**
 * Decides which hop-telemetry log lines a settled request should emit.
 *
 * Emits `slowQuery` independently of wave count whenever a slow statement was
 * recorded. Emits `requestHops` when sequential waves exceed `maxExpectedWaves`
 * or when any session recovery occurred (so reset rates stay visible even on
 * cheap requests).
 */
export function decideD1HopTelemetry(
  stats: D1HopStats,
  options: { maxExpectedWaves?: number } = {},
): D1HopTelemetryDecision {
  const maxExpectedWaves = options.maxExpectedWaves ?? D1_DEFAULT_MAX_EXPECTED_WAVES
  const slowQuery = stats.slowest
    ? {
        stmt: stats.slowest.stmt,
        ms: stats.slowest.ms,
        queries: stats.queries,
        waves: stats.waves,
      }
    : null

  const requestHops = stats.waves > maxExpectedWaves || stats.recoveries > 0
    ? {
        waves: stats.waves,
        queries: stats.queries,
        batches: stats.batches,
        d1Ms: stats.d1Ms,
        primaryReads: stats.primaryReads,
        replicaReads: stats.replicaReads,
        regions: stats.regions,
        recoveries: stats.recoveries,
        unrecovered: stats.unrecovered,
      }
    : null

  return { slowQuery, requestHops }
}

export interface D1StallWatchdogDeps {
  /** Clock. Passed explicitly so callers can drive time deterministically in tests. */
  now: () => number
  schedule: (delayMs: number, run: () => void) => unknown
  cancel: (handle: unknown) => void
  /** Live read of the request's D1 session. Returns a value rather than throwing. */
  readProbe: () => Promise<D1ProbeResult>
  readBookmark: () => D1BookmarkOrigin
  emit: (verdict: D1StallVerdict, ctx: Record<string, unknown>) => void
  /** Reported when the watchdog itself throws, keeping a broken instrument visible. */
  onInternalError: (err: unknown) => void
  path: string
  earlyMs?: number
  preCapMs?: number
  minWaveMs?: number
}

export interface D1StallWatchdog {
  start: () => void
  stop: () => void
}

/**
 * Arms at most two timers (`early` and `pre-cap`) for the life of one request.
 */
export function createD1StallWatchdog(deps: D1StallWatchdogDeps): D1StallWatchdog {
  const earlyMs = deps.earlyMs ?? D1_STALL_EARLY_MS
  const preCapMs = deps.preCapMs ?? D1_STALL_PRE_CAP_MS
  const minWaveMs = deps.minWaveMs ?? D1_STALL_MIN_WAVE_MS
  const openedAt = deps.now()
  const handles: unknown[] = []
  let stopped = false

  const fire = async (stage: D1StallStage, waitedMs: number): Promise<void> => {
    if (stopped)
      return
    const probe = await deps.readProbe()
    if (stopped)
      return
    const now = deps.now()
    const decision = decideD1Stall({
      stage,
      waitedMs,
      clockMs: Math.max(0, now - openedAt),
      path: deps.path,
      probe,
      bookmark: deps.readBookmark(),
      now,
      minWaveMs,
    })
    if (decision._tag === 'emit')
      deps.emit(decision.verdict, decision.ctx)
  }

  const arm = (stage: D1StallStage, atMs: number): void => {
    handles.push(deps.schedule(atMs, () => {
      fire(stage, atMs).catch(deps.onInternalError)
    }))
  }

  return {
    start() {
      if (stopped || handles.length > 0)
        return
      arm('early', earlyMs)
      arm('pre-cap', preCapMs)
    },
    stop() {
      stopped = true
      for (const handle of handles)
        deps.cancel(handle)
      handles.length = 0
    },
  }
}
