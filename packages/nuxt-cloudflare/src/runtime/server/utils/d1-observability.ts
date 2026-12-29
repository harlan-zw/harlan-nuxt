import type { H3Event } from 'h3'
import type { D1ProbeResult, D1SessionProbe, D1StallProbePayload, InfraTransientExtraSignals, InfraTransientReason } from '../../../d1.ts'
import {
  classifyInfraFailure,
  D1_DEFAULT_MAX_EXPECTED_WAVES,
  D1_STALL_EARLY_MS,
  D1_STALL_MIN_WAVE_MS,
  D1_STALL_PRE_CAP_MS,
  INFRA_TRANSIENT_RETRY_AFTER_SECONDS,
} from '../../../d1.ts'

export interface D1StallWatchdogOptions {
  /** Delay before the early diagnostic snapshot fires. Defaults to `20_000` ms. */
  earlyMs?: number
  /** Delay before the pre-cap attribution snapshot fires. Defaults to `85_000` ms. */
  preCapMs?: number
  /** Minimum unsettled D1 wave age before `early` emits. Defaults to `10_000` ms. */
  minWaveMs?: number
}

export type D1StallWatchdogPolicy
  = | { readonly _tag: 'disabled' }
    | {
      readonly _tag: 'enabled'
      readonly earlyMs: number
      readonly preCapMs: number
      readonly minWaveMs: number
    }

export interface D1HopTelemetryOptions {
  /** Sequential round-trip threshold above which `d1.request_hops` logs. Defaults to `8`. */
  maxExpectedWaves?: number
}

export type D1HopTelemetryPolicy
  = | { readonly _tag: 'disabled' }
    | {
      readonly _tag: 'enabled'
      readonly maxExpectedWaves: number
    }

export interface InfraTransient503Options {
  /** Value written to `Retry-After` in seconds. Defaults to `5`. */
  retryAfterSeconds?: number
  /**
   * More failure texts that clear on retry, by reason. For example
   * `{ 'r2-commit-ceiling': ['per-table R2 commit ceiling'] }`.
   */
  extraSignals?: InfraTransientExtraSignals
}

export type InfraTransient503Policy
  = | { readonly _tag: 'disabled' }
    | {
      readonly _tag: 'enabled'
      readonly retryAfterSeconds: number
      readonly extraSignals?: InfraTransientExtraSignals
    }

function parsePositiveMs(name: string, value: number | undefined, fallback: number): number {
  const resolved = value ?? fallback
  if (typeof resolved !== 'number' || !Number.isFinite(resolved) || resolved <= 0)
    throw new Error(`[nuxt-cloudflare] ${name} must be a positive number, received ${String(resolved)}.`)
  return Math.floor(resolved)
}

function parseNonNegativeInteger(name: string, value: number | undefined, fallback: number): number {
  const resolved = value ?? fallback
  if (typeof resolved !== 'number' || !Number.isSafeInteger(resolved) || resolved < 0)
    throw new Error(`[nuxt-cloudflare] ${name} must be a non-negative integer, received ${String(resolved)}.`)
  return resolved
}

/**
 * Evaluates all registered probes and prefers any session currently blocked on
 * an in-flight D1 wave (picking the oldest `waveStartedAt` when multiple are
 * in flight), falling back to the first idle probe only when none are waiting.
 */
export function selectActiveD1Probe(
  probes: D1StallProbePayload['probes'],
  event: H3Event,
): D1ProbeResult {
  if (!probes.length)
    return { _tag: 'disabled' }

  let firstIdle: D1SessionProbe | null = null
  let blocking: D1SessionProbe | null = null

  for (const probe of probes) {
    let read: D1SessionProbe | null
    try {
      read = probe(event)
    }
    catch (err) {
      return {
        _tag: 'unreadable',
        message: err instanceof Error
          ? err.message
          : String(err),
      }
    }
    if (!read)
      continue
    if (read.inFlight > 0) {
      if (
        !blocking
        || (read.waveStartedAt !== null
          && (blocking.waveStartedAt === null || read.waveStartedAt < blocking.waveStartedAt))
      ) {
        blocking = read
      }
    }
    else if (!firstIdle) {
      firstIdle = read
    }
  }

  if (blocking)
    return { _tag: 'probe', probe: blocking }
  if (firstIdle)
    return { _tag: 'probe', probe: firstIdle }
  return { _tag: 'no-session' }
}

export function resolveD1StallWatchdogPolicy(
  input: boolean | D1StallWatchdogOptions | undefined,
): D1StallWatchdogPolicy {
  if (!input)
    return { _tag: 'disabled' }
  const opts = input === true
    ? {}
    : input
  const earlyMs = parsePositiveMs('d1StallWatchdog.earlyMs', opts.earlyMs, D1_STALL_EARLY_MS)
  const preCapMs = parsePositiveMs('d1StallWatchdog.preCapMs', opts.preCapMs, D1_STALL_PRE_CAP_MS)
  if (earlyMs >= preCapMs)
    throw new Error(`[nuxt-cloudflare] d1StallWatchdog.earlyMs (${earlyMs}) must be less than preCapMs (${preCapMs}).`)
  return {
    _tag: 'enabled',
    earlyMs,
    preCapMs,
    minWaveMs: parseNonNegativeInteger('d1StallWatchdog.minWaveMs', opts.minWaveMs, D1_STALL_MIN_WAVE_MS),
  }
}

export function resolveD1HopTelemetryPolicy(
  input: boolean | D1HopTelemetryOptions | undefined,
): D1HopTelemetryPolicy {
  if (!input)
    return { _tag: 'disabled' }
  const opts = input === true
    ? {}
    : input
  return {
    _tag: 'enabled',
    maxExpectedWaves: parseNonNegativeInteger(
      'd1HopTelemetry.maxExpectedWaves',
      opts.maxExpectedWaves,
      D1_DEFAULT_MAX_EXPECTED_WAVES,
    ),
  }
}

export function resolveInfraTransient503Policy(
  input: boolean | InfraTransient503Options | undefined,
): InfraTransient503Policy {
  if (!input)
    return { _tag: 'disabled' }
  const opts = input === true
    ? {}
    : input
  for (const [reason, signals] of Object.entries(opts.extraSignals ?? {})) {
    if (signals?.some(signal => signal.trim() === ''))
      throw new Error(`[nuxt-cloudflare] infraTransient503.extraSignals.${reason} has a blank signal, which would match every error.`)
  }
  return {
    _tag: 'enabled',
    retryAfterSeconds: parseNonNegativeInteger(
      'infraTransient503.retryAfterSeconds',
      opts.retryAfterSeconds,
      INFRA_TRANSIENT_RETRY_AFTER_SECONDS,
    ),
    extraSignals: opts.extraSignals,
  }
}

export interface RequestEventLike {
  context?: Record<PropertyKey, unknown>
  path?: string
  method?: string
  url?: { pathname?: string }
  req?: { url?: string, method?: string }
  node?: { res?: { headersSent?: boolean, setHeader?: (name: string, value: string) => void } }
  res?: { headers?: Headers }
}

/** Reads the request path without any query string across H3 v1 and H3 v2 events. */
export function readEventPath(event: RequestEventLike | undefined): string {
  if (!event)
    return ''
  if (typeof event.url?.pathname === 'string')
    return event.url.pathname
  if (typeof event.path === 'string')
    return event.path.split('?')[0] ?? ''
  if (typeof event.req?.url === 'string') {
    try {
      return new URL(event.req.url, 'http://localhost').pathname
    }
    catch {
      return event.req.url.split('?')[0] ?? ''
    }
  }
  return ''
}

/** Reads the HTTP method across H3 v1 and H3 v2 events. */
export function readEventMethod(event: RequestEventLike | undefined): string {
  if (!event)
    return ''
  if (typeof event.method === 'string')
    return event.method
  if (typeof event.req?.method === 'string')
    return event.req.method
  return ''
}

export interface InfraTransientEventPayload {
  readonly event: RequestEventLike
  /** A built-in reason, or a key of `extraSignals`. */
  readonly reason: InfraTransientReason | (string & {})
  readonly retryAfterSeconds: number
}

export interface InfraTransient503RuntimeDeps {
  retryAfterSeconds?: number
  extraSignals?: InfraTransientExtraSignals
  warn?: (message: string, details: Record<string, unknown>) => void
  onTransient?: (payload: InfraTransientEventPayload) => void
}

interface Nitro3ErrorLike extends Error {
  status?: number
  statusCode?: number
  unhandled?: boolean
  headers?: HeadersInit
  body?: unknown
  data?: unknown
  constructor: (new (...args: never[]) => Nitro3ErrorLike) & {
    status?: (status: number, statusText: string, init: Record<string, unknown>) => Nitro3ErrorLike
  }
}

interface Nitro3AppLike {
  h3?: {
    config?: {
      onError?: (error: Nitro3ErrorLike, event: RequestEventLike) => unknown
    }
  }
}

interface LegacyHookCall {
  name: string
  args: unknown[]
}

interface LegacyNitroAppLike {
  hooks?: {
    beforeEach?: (callback: (call: LegacyHookCall) => void) => unknown
  }
}

function setRetryAfterHeader(event: RequestEventLike, seconds: number): void {
  const value = String(seconds)
  if (event.res?.headers && typeof event.res.headers.set === 'function')
    event.res.headers.set('retry-after', value)
  if (!event.node?.res?.headersSent && typeof event.node?.res?.setHeader === 'function')
    event.node.res.setHeader('retry-after', value)
}

function create503Error(error: Nitro3ErrorLike, headers: Headers): Nitro3ErrorLike {
  const statusFactory = error.constructor?.status
  if (typeof statusFactory === 'function') {
    return statusFactory(503, 'Service Unavailable', {
      cause: error,
      message: 'Service Unavailable',
      unhandled: false,
      headers,
      body: error.unhandled ? undefined : error.body,
      data: error.unhandled ? undefined : error.data,
    })
  }
  const fallback = Object.assign(new Error('Service Unavailable', { cause: error }), {
    status: 503,
    statusCode: 503,
    statusText: 'Service Unavailable',
    statusMessage: 'Service Unavailable',
    unhandled: false,
    headers,
    body: error.unhandled ? undefined : error.body,
    data: error.unhandled ? undefined : error.data,
  })
  return fallback as unknown as Nitro3ErrorLike
}

/**
 * Reclassifies unhandled transient D1 and KV infrastructure 500 errors to retryable
 * 503 responses on Nitro 2 (`hooks.beforeEach('error')`).
 */
export function answerLegacyInfraTransient(
  error: unknown,
  event: RequestEventLike,
  deps: InfraTransient503RuntimeDeps = {},
): boolean {
  if (!error || typeof error !== 'object')
    return false
  const response = error as { statusCode?: number, statusMessage?: string }
  if (response.statusCode !== 500)
    return false
  const failure = classifyInfraFailure(error, deps.extraSignals)
  if (failure._tag !== 'Transient')
    return false

  const retryAfterSeconds = deps.retryAfterSeconds ?? INFRA_TRANSIENT_RETRY_AFTER_SECONDS
  const warn = deps.warn ?? console.warn
  response.statusCode = 503
  response.statusMessage = 'Service Unavailable'
  setRetryAfterHeader(event, retryAfterSeconds)
  warn('[nuxt-cloudflare] answered transient infra failure with 503', {
    method: readEventMethod(event),
    path: readEventPath(event),
    reason: failure.reason,
  })
  deps.onTransient?.({ event, reason: failure.reason, retryAfterSeconds })
  return true
}

/**
 * Installs the transient 503 interceptor on a Nitro 3 or Nitro 2 app instance.
 * Returns `true` when an interceptor hook was attached.
 */
export function installInfraTransient503(
  nitroApp: Nitro3AppLike | LegacyNitroAppLike,
  deps: InfraTransient503RuntimeDeps = {},
): boolean {
  const retryAfterSeconds = deps.retryAfterSeconds ?? INFRA_TRANSIENT_RETRY_AFTER_SECONDS
  const warn = deps.warn ?? console.warn

  if ('h3' in nitroApp && nitroApp.h3?.config?.onError) {
    const { config } = nitroApp.h3
    const onError = config.onError
    if (!onError)
      return false
    config.onError = (error, event) => {
      const status = error.status ?? error.statusCode
      if (status !== 500)
        return onError(error, event)
      const failure = classifyInfraFailure(error, deps.extraSignals)
      if (failure._tag !== 'Transient')
        return onError(error, event)

      const headers = new Headers(error.unhandled ? undefined : error.headers)
      headers.set('retry-after', String(retryAfterSeconds))
      warn('[nuxt-cloudflare] answered transient infra failure with 503', {
        method: readEventMethod(event),
        path: readEventPath(event),
        reason: failure.reason,
      })
      deps.onTransient?.({ event, reason: failure.reason, retryAfterSeconds })
      return onError(create503Error(error, headers), event)
    }
    return true
  }

  if ('hooks' in nitroApp && typeof nitroApp.hooks?.beforeEach === 'function') {
    nitroApp.hooks.beforeEach((call: LegacyHookCall) => {
      if (call.name !== 'error')
        return
      const [error, context] = call.args as [unknown, { event?: RequestEventLike } | undefined]
      if (context?.event)
        answerLegacyInfraTransient(error, context.event, deps)
    })
    return true
  }

  return false
}
