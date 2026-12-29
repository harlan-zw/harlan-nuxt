import type {
  D1Consistency,
  D1RecoveryEvent,
  D1ResetRecoveryOptions,
  D1SessionLike,
  D1SessionSource,
  D1StatementLike,
} from './d1-recovery'
import type { D1HopStats, D1SessionConstraint, D1SessionProbe } from './d1-stall'
import { isReplayableD1Sql, isTransientD1Error, withD1ResetRecovery } from './d1-recovery.ts'
import { D1ReadUnavailableError } from './d1-transient.ts'

/**
 * Sticky primary session routing, child-request session adoption, bookmark
 * carry-over, and per-request wave/probe instrumentation for Cloudflare D1.
 *
 * Keeps zero ORM coupling: works with any `D1Database` or `D1SessionSource`.
 */

export const D1_DEFAULT_SLOW_QUERY_MS = 300
export const D1_DEFAULT_READ_RACE_TIMEOUT_MS = 2_000
export const D1_DEFAULT_READ_HARD_TIMEOUT_MS = 6_000

const D1_PRIMARY_STATEMENT = Symbol('@harlan-zw/nuxt-cloudflare:d1-primary-statement')
const D1_ROUTE_RAW = Symbol('@harlan-zw/nuxt-cloudflare:d1-route-raw')
const D1_ROUTE_META = Symbol('@harlan-zw/nuxt-cloudflare:d1-route-meta')
const D1_TERMINAL_METHODS = new Set(['first', 'run', 'all', 'raw'])

const REQUEST_D1_ROUTES = Symbol.for('@harlan-zw/nuxt-cloudflare:d1-routes')
const REQUEST_D1_BOOKMARKS = Symbol.for('@harlan-zw/nuxt-cloudflare:d1-bookmarks-in')
const REQUEST_D1_ADOPTIONS = Symbol.for('@harlan-zw/nuxt-cloudflare:d1-adoptions')
const ANY_BINDING = '*'

export interface D1ReadGuardEvent {
  readonly kind: 'statement' | 'batch'
  readonly stmt?: string | null
  readonly size?: number
  readonly timeoutMs: number
  readonly constraint: D1SessionConstraint | null
}

export interface D1ReadGuardOptions {
  /** Delay before racing a stalled read against a fresh primary-pinned retry. Defaults to `2000` ms. */
  raceTimeoutMs?: number
  /** Hard bound before rejecting with `D1ReadUnavailableError`. Defaults to `6000` ms. */
  hardTimeoutMs?: number
  onStall?: (event: D1ReadGuardEvent) => void
  onUnavailable?: (event: D1ReadGuardEvent) => void
}

export interface D1RequestRouteOptions extends Omit<D1ResetRecoveryOptions, 'stats'> {
  /** Inbound bookmark carried from a previous request. Overrides `consistency` when non-empty. */
  inboundBookmark?: string | null
  /** Wall-time threshold in milliseconds for recording `slowest`. Defaults to `300`. */
  slowQueryMs?: number
  /** Clock override for deterministic tests. */
  now?: () => number
  /**
   * Optional race + hard-timeout guard for read-only statements and read-only
   * batches. When enabled, a stalled or transient-failing read pins the route
   * to the primary and races a fresh primary-pinned attempt.
   */
  readGuard?: boolean | D1ReadGuardOptions
}

interface InternalStats {
  queries: number
  batches: number
  waves: number
  d1Ms: number
  primaryReads: number
  replicaReads: number
  regions: Record<string, number>
  recoveries: number
  unrecovered: number
  inFlight: number
  waveStartedAt: number | null
  constraint: D1SessionConstraint | null
  bookmarkIn: string | null
  slowest: { stmt: string, ms: number } | null
}

interface SharedRouteState<Session extends D1SessionLike> {
  readonly database: D1SessionSource<Session>
  readonly session: Session
  readonly isPinned: () => boolean
  readonly pin: () => void
  readonly noteStatements: (count: number) => void
  readonly notePrimaryBookmark: (bookmark: string | null) => void
  readonly primary: () => Session
  readonly current: () => Session
  readonly bookmark: () => string | null
  readonly constraint: () => D1SessionConstraint | null
  readonly bookmarkIn: () => string | null
}

export interface D1RequestRoute<Session extends D1SessionLike> {
  /** Proxied D1 session whose calls automatically follow `pin()`. */
  readonly session: Session
  /** Permanently pins the rest of this route to the primary instance. */
  readonly pin: () => void
  readonly isPinned: () => boolean
  /** Latest bookmark reached by the session or post-pin primary statements, or `null`. */
  readonly bookmark: () => string | null
  /** Settled per-request hop stats for `d1:hop-stats` telemetry. */
  readonly readStats: () => D1HopStats
  /** Live session probe for `d1:stall-probe` watchdogs. */
  readonly readProbe: () => D1SessionProbe
  /** Creates a child view sharing this route's session and pin state with separate per-request stats. */
  readonly adopt: (options?: Pick<D1RequestRouteOptions, 'now' | 'readGuard' | 'slowQueryMs'>) => D1RequestRoute<Session>
}

interface PrimaryStatementMeta {
  sql: string
  params: unknown[] | undefined
}

interface RouteStatementMeta {
  sql: string
  boundArgs: unknown[] | undefined
}

function setRequestLocal(context: Record<PropertyKey, unknown>, key: symbol, value: unknown): void {
  // Non-enumerable so Nitro child-request shallow context copies never leak D1 handles.
  Object.defineProperty(context, key, {
    value,
    writable: true,
    configurable: true,
    enumerable: false,
  })
}

function readSessionBookmark(session: D1SessionLike): string | null {
  try {
    return session.getBookmark()
  }
  catch {
    // A bookmark is an optimisation, never a correctness dependency of the query.
    return null
  }
}

/**
 * Returns the later of two D1 bookmarks using lexicographical ordering, or
 * `null` when neither is a non-empty string.
 */
export function laterD1Bookmark(
  a: string | null | undefined,
  b: string | null | undefined,
): string | null {
  const first = typeof a === 'string' && a.length > 0
    ? a
    : null
  const second = typeof b === 'string' && b.length > 0
    ? b
    : null
  if (!first)
    return second
  if (!second)
    return first
  return first < second
    ? second
    : first
}

function normalizeStatementSql(sql: string): string {
  const trimmed = sql.replace(/\s+/g, ' ').trim()
  return trimmed.length > 180
    ? `${trimmed.slice(0, 180)}…`
    : trimmed
}

function createInternalStats(
  constraint: D1SessionConstraint | null,
  bookmarkIn: string | null,
): InternalStats {
  return {
    queries: 0,
    batches: 0,
    waves: 0,
    d1Ms: 0,
    primaryReads: 0,
    replicaReads: 0,
    regions: {},
    recoveries: 0,
    unrecovered: 0,
    inFlight: 0,
    waveStartedAt: null,
    constraint,
    bookmarkIn,
    slowest: null,
  }
}

function recordMeta(stats: InternalStats, result: unknown): void {
  if (!result)
    return
  if (Array.isArray(result)) {
    for (const entry of result)
      recordMeta(stats, entry)
    return
  }
  const meta = (result as { meta?: { served_by_primary?: unknown, served_by_region?: unknown } }).meta
  if (!meta)
    return
  if (meta.served_by_primary === true)
    stats.primaryReads++
  else if (meta.served_by_primary === false)
    stats.replicaReads++
  if (typeof meta.served_by_region === 'string' && meta.served_by_region)
    stats.regions[meta.served_by_region] = (stats.regions[meta.served_by_region] ?? 0) + 1
}

function primaryD1Statement<Session extends D1SessionLike>(
  database: D1SessionSource<Session>,
  onBookmark: ((bookmark: string | null) => void) | undefined,
  sql: string,
  params: unknown[] | undefined,
): D1StatementLike {
  const execute = (method: 'first' | 'run' | 'all' | 'raw') => (...args: unknown[]) => {
    const session = database.withSession('first-primary')
    let statement = session.prepare(sql)
    if (params !== undefined) {
      const bind = statement.bind as unknown as (...values: unknown[]) => D1StatementLike
      statement = bind.apply(statement, params)
    }
    const fn = Reflect.get(statement, method, statement) as (...values: unknown[]) => unknown
    return Promise.resolve(fn.apply(statement, args)).then((result) => {
      onBookmark?.(readSessionBookmark(session))
      return result
    })
  }

  return {
    [D1_PRIMARY_STATEMENT]: { sql, params } satisfies PrimaryStatementMeta,
    bind: (...values: never[]) => primaryD1Statement(database, onBookmark, sql, values),
    first: execute('first') as D1StatementLike['first'],
    run: execute('run') as D1StatementLike['run'],
    all: execute('all') as D1StatementLike['all'],
    raw: execute('raw') as D1StatementLike['raw'],
  } as D1StatementLike
}

/**
 * Creates a `D1SessionSource` whose every statement and batch opens a fresh
 * `first-primary` session, ensuring no query waits on a read replica while
 * still capturing each committed bookmark via `onBookmark`.
 */
export function createPrimaryD1SessionSource<Session extends D1SessionLike>(
  database: D1SessionSource<Session>,
  options: { onBookmark?: (bookmark: string | null) => void } = {},
): D1SessionSource<Session> {
  const onBookmark = options.onBookmark
  const session: D1SessionLike = {
    prepare: (sql: string) => primaryD1Statement(database, onBookmark, sql, undefined),
    batch: (statements: never[]) => {
      const primary = database.withSession('first-primary')
      const list = (statements as unknown as D1StatementLike[]).map((statement) => {
        const own = (statement as unknown as Record<symbol, PrimaryStatementMeta | undefined> | undefined)?.[D1_PRIMARY_STATEMENT]
        if (!own)
          return statement
        const prepared = primary.prepare(own.sql)
        if (own.params === undefined)
          return prepared
        const bind = prepared.bind as unknown as (...values: unknown[]) => D1StatementLike
        return bind.apply(prepared, own.params)
      })
      const batch = primary.batch as unknown as (items: D1StatementLike[]) => unknown
      return Promise.resolve(batch.call(primary, list)).then((results) => {
        onBookmark?.(readSessionBookmark(primary))
        return results
      })
    },
    getBookmark: () => null,
  }
  return {
    withSession: () => session as unknown as Session,
  }
}

function unwrapRawStatement(statement: unknown): unknown {
  return (statement as Record<symbol, unknown> | null | undefined)?.[D1_ROUTE_RAW] ?? statement
}

function readStatementMeta(statement: unknown): RouteStatementMeta | undefined {
  return (statement as Record<symbol, RouteStatementMeta | undefined> | null | undefined)?.[D1_ROUTE_META]
}

function retryStatementOnPrimary<Session extends D1SessionLike>(
  database: D1SessionSource<Session>,
  onBookmark: (bookmark: string | null) => void,
  sql: string,
  boundArgs: unknown[] | undefined,
  method: string,
  args: unknown[],
): Promise<unknown> {
  const session = database.withSession('first-primary')
  let statement = session.prepare(sql)
  if (boundArgs !== undefined) {
    const bind = statement.bind as unknown as (...values: unknown[]) => D1StatementLike
    statement = bind.apply(statement, boundArgs)
  }
  const fn = Reflect.get(statement, method, statement) as (...values: unknown[]) => unknown
  return Promise.resolve(fn.apply(statement, args)).then((result) => {
    onBookmark(readSessionBookmark(session))
    return result
  })
}

function retryBatchOnPrimary<Session extends D1SessionLike>(
  database: D1SessionSource<Session>,
  onBookmark: (bookmark: string | null) => void,
  metas: readonly RouteStatementMeta[],
): Promise<unknown> {
  const primary = database.withSession('first-primary')
  const list = metas.map(({ sql, boundArgs }) => {
    const prepared = primary.prepare(sql)
    if (boundArgs === undefined)
      return prepared
    const bind = prepared.bind as unknown as (...values: unknown[]) => D1StatementLike
    return bind.apply(prepared, boundArgs)
  })
  const batch = primary.batch as unknown as (items: D1StatementLike[]) => unknown
  return Promise.resolve(batch.call(primary, list)).then((results) => {
    onBookmark(readSessionBookmark(primary))
    return results
  })
}

function resolveReadGuard(input: boolean | D1ReadGuardOptions | undefined): Required<Pick<D1ReadGuardOptions, 'raceTimeoutMs' | 'hardTimeoutMs'>> & Pick<D1ReadGuardOptions, 'onStall' | 'onUnavailable'> | null {
  if (!input)
    return null
  const opts = input === true
    ? {}
    : input
  const raceTimeoutMs = opts.raceTimeoutMs ?? D1_DEFAULT_READ_RACE_TIMEOUT_MS
  const hardTimeoutMs = opts.hardTimeoutMs ?? D1_DEFAULT_READ_HARD_TIMEOUT_MS
  if (!Number.isFinite(raceTimeoutMs) || raceTimeoutMs <= 0)
    throw new TypeError('D1 readGuard.raceTimeoutMs must be a positive finite number')
  if (!Number.isFinite(hardTimeoutMs) || hardTimeoutMs <= 0)
    throw new TypeError('D1 readGuard.hardTimeoutMs must be a positive finite number')
  if (raceTimeoutMs >= hardTimeoutMs)
    throw new TypeError('D1 readGuard.raceTimeoutMs must be less than hardTimeoutMs')
  return {
    raceTimeoutMs,
    hardTimeoutMs,
    onStall: opts.onStall,
    onUnavailable: opts.onUnavailable,
  }
}

function unwrapRaceError(error: unknown): unknown {
  if (error && typeof error === 'object' && 'errors' in error && Array.isArray((error as { errors?: unknown[] }).errors)) {
    const errors = (error as { errors: unknown[] }).errors
    // Prefer the primary-pinned retry error (`errors[1]`) over the stalled replica error (`errors[0]`).
    return errors[1] ?? errors[0] ?? error
  }
  return error
}

function raceReadCall(
  attempt: () => unknown,
  retry: (() => Promise<unknown>) | null,
  raceMs: number,
  hardMs: number,
  onStall: (() => void) | undefined,
  onUnavailable: (() => void) | undefined,
): unknown {
  const first = attempt()
  if (!first || typeof (first as PromiseLike<unknown>).then !== 'function')
    return first

  const firstPromise = first as Promise<unknown>
  let raceSettled = false
  let retryStarted = false
  let raceTimer: ReturnType<typeof setTimeout> | undefined
  const startRetry = (): Promise<unknown> | null => {
    if (retryStarted || !retry)
      return null
    retryStarted = true
    try {
      return retry()
    }
    catch (err) {
      return Promise.reject(err)
    }
  }

  const raced = new Promise<unknown>((resolve, reject) => {
    raceTimer = setTimeout(() => {
      if (raceSettled)
        return
      try {
        onStall?.()
      }
      catch {
        // Telemetry callbacks must never break read recovery.
      }
      const second = startRetry()
      if (second) {
        Promise.any([firstPromise, second]).then(
          (value) => {
            if (!raceSettled) {
              raceSettled = true
              resolve(value)
            }
          },
          (aggregateError) => {
            if (!raceSettled) {
              raceSettled = true
              reject(unwrapRaceError(aggregateError))
            }
          },
        )
      }
    }, raceMs)

    firstPromise.then(
      (value) => {
        if (!raceSettled) {
          raceSettled = true
          clearTimeout(raceTimer)
          resolve(value)
        }
      },
      (err) => {
        // If a primary retry is already racing `firstPromise`, let `Promise.any` settle from it.
        if (raceSettled || retryStarted)
          return
        if (retry && isTransientD1Error(err)) {
          clearTimeout(raceTimer)
          const second = startRetry()
          if (second) {
            // `firstPromise` already rejected; settle directly from the primary retry so its real error propagates.
            second.then(
              (value) => {
                if (!raceSettled) {
                  raceSettled = true
                  resolve(value)
                }
              },
              (retryError) => {
                if (!raceSettled) {
                  raceSettled = true
                  reject(retryError)
                }
              },
            )
            return
          }
        }
        raceSettled = true
        clearTimeout(raceTimer)
        reject(err)
      },
    )
  })

  let hardSettled = false
  return new Promise<unknown>((resolve, reject) => {
    const hardTimer = setTimeout(() => {
      if (hardSettled)
        return
      hardSettled = true
      raceSettled = true
      clearTimeout(raceTimer)
      try {
        onUnavailable?.()
      }
      catch {
        // Telemetry callbacks must never suppress the hard bound rejection.
      }
      reject(new D1ReadUnavailableError())
    }, hardMs)

    raced.then(
      (value) => {
        if (hardSettled)
          return
        hardSettled = true
        clearTimeout(hardTimer)
        resolve(value)
      },
      (err) => {
        if (hardSettled)
          return
        hardSettled = true
        clearTimeout(hardTimer)
        reject(err)
      },
    )
  })
}

function buildRouteView<Session extends D1SessionLike>(
  shared: SharedRouteState<Session>,
  stats: InternalStats,
  viewOptions: {
    now: () => number
    slowQueryMs: number
    readGuard: ReturnType<typeof resolveReadGuard>
  },
): D1RequestRoute<Session> {
  const { now, slowQueryMs, readGuard } = viewOptions

  const track = (run: () => unknown, label?: string): unknown => {
    const startedAt = now()
    if (stats.inFlight === 0) {
      stats.waves++
      stats.waveStartedAt = startedAt
    }
    stats.inFlight++
    const settle = (result: unknown) => {
      stats.inFlight--
      if (stats.inFlight === 0)
        stats.waveStartedAt = null
      try {
        const elapsedMs = Math.max(0, now() - startedAt)
        stats.d1Ms += elapsedMs
        recordMeta(stats, result)
        if (typeof label === 'string' && elapsedMs >= slowQueryMs && (!stats.slowest || elapsedMs > stats.slowest.ms)) {
          stats.slowest = {
            stmt: normalizeStatementSql(label),
            ms: elapsedMs,
          }
        }
      }
      catch {
        // Instrumentation is fail-open and must never turn a resolved query into an error.
      }
    }

    let result: unknown
    try {
      result = run()
    }
    catch (err) {
      settle(null)
      throw err
    }
    if (!result || typeof (result as PromiseLike<unknown>).then !== 'function') {
      settle(result)
      return result
    }
    return (result as Promise<unknown>).then(
      (value) => {
        settle(value)
        return value
      },
      (err) => {
        settle(null)
        throw err
      },
    )
  }

  const wrapStatement = (
    statement: D1StatementLike,
    sql: string,
    onPrimary: boolean,
    boundArgs: unknown[] | undefined,
  ): D1StatementLike => {
    return new Proxy(statement, {
      get(target, property, receiver) {
        if (property === D1_ROUTE_RAW)
          return target
        if (property === D1_ROUTE_META)
          return { sql, boundArgs } satisfies RouteStatementMeta
        const value = Reflect.get(target, property, receiver)
        if (typeof value !== 'function')
          return value
        if (property === 'bind') {
          return (...args: unknown[]) => wrapStatement(
            (value as (...values: unknown[]) => D1StatementLike).apply(target, args),
            sql,
            onPrimary,
            args,
          )
        }
        if (typeof property === 'string' && D1_TERMINAL_METHODS.has(property)) {
          return (...args: unknown[]) => {
            stats.queries++
            shared.noteStatements(1)
            const pinned = onPrimary || shared.isPinned()
            const attempt = () => {
              if (!onPrimary && pinned) {
                let primaryStatement = shared.primary().prepare(sql)
                if (boundArgs !== undefined) {
                  const bind = primaryStatement.bind as unknown as (...values: unknown[]) => D1StatementLike
                  primaryStatement = bind.apply(primaryStatement, boundArgs)
                }
                const fn = Reflect.get(primaryStatement, property, primaryStatement) as (...values: unknown[]) => unknown
                return fn.apply(primaryStatement, args)
              }
              return (value as (...values: unknown[]) => unknown).apply(target, args)
            }

            if (readGuard && isReplayableD1Sql(sql)) {
              const constraint = shared.constraint()
              return track(() => raceReadCall(
                attempt,
                pinned
                  ? null
                  : () => {
                      shared.pin()
                      return retryStatementOnPrimary(shared.database, shared.notePrimaryBookmark, sql, boundArgs, property, args)
                    },
                readGuard.raceTimeoutMs,
                readGuard.hardTimeoutMs,
                readGuard.onStall
                  ? () => readGuard.onStall!({
                      kind: 'statement',
                      stmt: normalizeStatementSql(sql),
                      timeoutMs: readGuard.raceTimeoutMs,
                      constraint,
                    })
                  : undefined,
                readGuard.onUnavailable
                  ? () => readGuard.onUnavailable!({
                      kind: 'statement',
                      stmt: normalizeStatementSql(sql),
                      timeoutMs: readGuard.hardTimeoutMs,
                      constraint,
                    })
                  : undefined,
              ), sql)
            }
            return track(attempt, sql)
          }
        }
        return (value as (...values: unknown[]) => unknown).bind(target)
      },
    })
  }

  const session = new Proxy(shared.session, {
    get(_target, property) {
      if (property === 'prepare') {
        return (sql: string) => {
          const onPrimary = shared.isPinned()
          return wrapStatement(shared.current().prepare(sql), sql, onPrimary, undefined)
        }
      }
      if (property === 'batch') {
        return (statements: unknown[]) => {
          const rawList = Array.isArray(statements)
            ? statements.map(unwrapRawStatement)
            : statements
          stats.batches++
          const count = Array.isArray(rawList)
            ? rawList.length
            : 1
          stats.queries += count
          shared.noteStatements(count)
          const pinned = shared.isPinned()
          const attempt = () => {
            const backend = shared.current()
            const batch = backend.batch as unknown as (items: unknown[]) => unknown
            return batch.call(backend, rawList)
          }
          const metas = Array.isArray(statements)
            ? statements.map(readStatementMeta)
            : null
          const readOnlyBatch = Boolean(
            readGuard
            && metas
            && metas.length > 0
            && metas.every((meta): meta is RouteStatementMeta => Boolean(meta) && isReplayableD1Sql(meta!.sql)),
          )
          if (readOnlyBatch && readGuard && metas) {
            const safeMetas = metas as RouteStatementMeta[]
            const constraint = shared.constraint()
            return track(() => raceReadCall(
              attempt,
              pinned
                ? null
                : () => {
                    shared.pin()
                    return retryBatchOnPrimary(shared.database, shared.notePrimaryBookmark, safeMetas)
                  },
              readGuard.raceTimeoutMs,
              readGuard.hardTimeoutMs,
              readGuard.onStall
                ? () => readGuard.onStall!({
                    kind: 'batch',
                    size: safeMetas.length,
                    timeoutMs: readGuard.raceTimeoutMs,
                    constraint,
                  })
                : undefined,
              readGuard.onUnavailable
                ? () => readGuard.onUnavailable!({
                    kind: 'batch',
                    size: safeMetas.length,
                    timeoutMs: readGuard.hardTimeoutMs,
                    constraint,
                  })
                : undefined,
            ))
          }
          return track(attempt)
        }
      }
      if (property === 'getBookmark')
        return () => shared.bookmark()
      const backend = shared.current() as unknown as Record<PropertyKey, unknown>
      const value = backend[property]
      return typeof value === 'function'
        ? (value as (...args: unknown[]) => unknown).bind(backend)
        : value
    },
  }) as Session

  return {
    session,
    pin: shared.pin,
    isPinned: shared.isPinned,
    bookmark: shared.bookmark,
    readStats(): D1HopStats {
      return {
        queries: stats.queries,
        batches: stats.batches,
        waves: stats.waves,
        d1Ms: stats.d1Ms,
        primaryReads: stats.primaryReads,
        replicaReads: stats.replicaReads,
        regions: { ...stats.regions },
        recoveries: stats.recoveries,
        unrecovered: stats.unrecovered,
        slowest: stats.slowest
          ? { ...stats.slowest }
          : null,
      }
    },
    readProbe(): D1SessionProbe {
      return {
        constraint: shared.constraint(),
        bookmark: shared.bookmarkIn(),
        inFlight: stats.inFlight,
        waveStartedAt: stats.waveStartedAt,
        waves: stats.waves,
        queries: stats.queries,
        batches: stats.batches,
        d1Ms: stats.d1Ms,
        primaryReads: stats.primaryReads,
        replicaReads: stats.replicaReads,
        recoveries: stats.recoveries,
        unrecovered: stats.unrecovered,
      }
    },
    adopt(adoptOptions = {}) {
      const childStats = createInternalStats(shared.constraint(), shared.bookmarkIn())
      return buildRouteView(shared, childStats, {
        now: adoptOptions.now ?? now,
        slowQueryMs: adoptOptions.slowQueryMs ?? slowQueryMs,
        readGuard: adoptOptions.readGuard !== undefined
          ? resolveReadGuard(adoptOptions.readGuard)
          : readGuard,
      })
    },
  }
}

/**
 * Creates one sticky-primary D1 request route.
 *
 * Statements run on the configured D1 session until `pin()` is called (or the
 * read guard trips); after pinning, every holder of `route.session` routes
 * through fresh `first-primary` sessions and bookmarks stay monotonic across
 * both halves.
 */
export function createD1RequestRoute<Session extends D1SessionLike>(
  database: D1SessionSource<Session>,
  options: D1RequestRouteOptions = {},
): D1RequestRoute<Session> {
  const inboundBookmark = typeof options.inboundBookmark === 'string' && options.inboundBookmark.length > 0
    ? options.inboundBookmark
    : null
  const consistency: D1Consistency = inboundBookmark
    ? { _tag: 'bookmark', bookmark: inboundBookmark }
    : (options.consistency ?? { _tag: 'first-primary' })
  const now = options.now ?? (() => Date.now())
  const slowQueryMs = options.slowQueryMs ?? D1_DEFAULT_SLOW_QUERY_MS
  const readGuard = resolveReadGuard(options.readGuard)

  let constraint: D1SessionConstraint = consistency._tag
  let bookmarkIn: string | null = inboundBookmark
  const stats = createInternalStats(constraint, bookmarkIn)

  const handleRecovery = (event: D1RecoveryEvent) => {
    stats.recoveries++
    if (event._tag === 'stopped')
      stats.unrecovered++
    options.onRecovery?.(event)
  }

  const session = withD1ResetRecovery(database, {
    consistency,
    maxAttempts: options.maxAttempts,
    random: options.random,
    sleep: options.sleep,
    onRecovery: handleRecovery,
  })

  let pinned = false
  let statements = 0
  let sessionUnused = false
  let primary: Session | null = null
  let primaryBookmark: string | null = null

  const notePrimaryBookmark = (bookmark: string | null) => {
    primaryBookmark = laterD1Bookmark(primaryBookmark, bookmark)
  }

  const getPrimary = (): Session => {
    primary ??= withD1ResetRecovery(
      createPrimaryD1SessionSource(database, { onBookmark: notePrimaryBookmark }),
      {
        maxAttempts: options.maxAttempts,
        random: options.random,
        sleep: options.sleep,
        onRecovery: handleRecovery,
      },
    )
    return primary
  }

  const shared: SharedRouteState<Session> = {
    database,
    session,
    isPinned: () => pinned,
    noteStatements: (count: number) => {
      statements += count
    },
    notePrimaryBookmark,
    pin() {
      if (pinned)
        return
      pinned = true
      if (statements === 0) {
        sessionUnused = true
        constraint = 'primary'
        bookmarkIn = null
        stats.constraint = 'primary'
        stats.bookmarkIn = null
      }
    },
    primary: getPrimary,
    current: () => pinned
      ? getPrimary()
      : session,
    bookmark: () => laterD1Bookmark(sessionUnused
      ? null
      : readSessionBookmark(session), primaryBookmark),
    constraint: () => constraint,
    bookmarkIn: () => bookmarkIn,
  }

  return buildRouteView(shared, stats, { now, slowQueryMs, readGuard })
}

function getRequestMap<V>(
  requestContext: Record<PropertyKey, unknown>,
  key: symbol,
): Map<string, V> {
  const existing = requestContext[key]
  if (existing instanceof Map)
    return existing as Map<string, V>
  const created = new Map<string, V>()
  setRequestLocal(requestContext, key, created)
  return created
}

function readRequestMap<V>(
  requestContext: Record<PropertyKey, unknown> | undefined,
  key: symbol,
): Map<string, V> | undefined {
  const existing = requestContext?.[key]
  return existing instanceof Map
    ? existing as Map<string, V>
    : undefined
}

/**
 * Seeds a request context with an inbound D1 bookmark for `binding`.
 * Call before `getStickyD1RequestRoute()` so the session opens at that bookmark.
 */
export function setD1RequestBookmark(
  requestContext: Record<PropertyKey, unknown>,
  binding: string,
  bookmark: string | null | undefined,
): void {
  const bookmarks = getRequestMap<string>(requestContext, REQUEST_D1_BOOKMARKS)
  if (typeof bookmark === 'string' && bookmark.length > 0)
    bookmarks.set(binding, bookmark)
  else
    bookmarks.delete(binding)
}

/**
 * Marks `childContext` to share `parentContext`'s D1 route (for `binding`, or
 * all bindings when omitted) so internal SSR sub-requests share one session,
 * bookmark chain, and primary pin while retaining separate per-request stats.
 *
 * Must run before `getStickyD1RequestRoute()` on `childContext`.
 */
export function adoptD1RequestSession(
  childContext: Record<PropertyKey, unknown>,
  parentContext: Record<PropertyKey, unknown>,
  binding?: string,
): void {
  if (!childContext || !parentContext || childContext === parentContext)
    return
  const key = binding ?? ANY_BINDING
  const existingRoutes = readRequestMap<D1RequestRoute<D1SessionLike>>(childContext, REQUEST_D1_ROUTES)
  if (binding && existingRoutes?.has(binding))
    return
  if (!binding && existingRoutes && existingRoutes.size > 0)
    return
  const adoptions = getRequestMap<Record<PropertyKey, unknown>>(childContext, REQUEST_D1_ADOPTIONS)
  adoptions.set(key, parentContext)
}

/**
 * Gets or creates the cached sticky-primary `D1RequestRoute` for `binding` on
 * `requestContext`. Honours any prior `adoptD1RequestSession()` or
 * `setD1RequestBookmark()` call.
 */
function resolveStickyD1RequestRoute<Session extends D1SessionLike>(
  requestContext: Record<PropertyKey, unknown>,
  binding: string,
  database: D1SessionSource<Session>,
  options: D1RequestRouteOptions,
  visited: Set<Record<PropertyKey, unknown>>,
): D1RequestRoute<Session> {
  const routes = getRequestMap<D1RequestRoute<Session>>(requestContext, REQUEST_D1_ROUTES)
  const existing = routes.get(binding)
  if (existing)
    return existing

  visited.add(requestContext)
  const adoptions = readRequestMap<Record<PropertyKey, unknown>>(requestContext, REQUEST_D1_ADOPTIONS)
  const parentContext = adoptions?.get(binding) ?? adoptions?.get(ANY_BINDING)
  if (parentContext && !visited.has(parentContext)) {
    const parentRoute = resolveStickyD1RequestRoute(parentContext, binding, database, options, visited)
    const adopted = parentRoute.adopt({
      now: options.now,
      slowQueryMs: options.slowQueryMs,
      readGuard: options.readGuard,
    })
    routes.set(binding, adopted)
    return adopted
  }

  const inboundBookmark = options.inboundBookmark
    ?? readRequestMap<string>(requestContext, REQUEST_D1_BOOKMARKS)?.get(binding)
    ?? null
  const route = createD1RequestRoute(database, {
    ...options,
    inboundBookmark,
  })
  routes.set(binding, route)
  return route
}

export function getStickyD1RequestRoute<Session extends D1SessionLike>(
  requestContext: Record<PropertyKey, unknown>,
  binding: string,
  database: D1SessionSource<Session>,
  options: D1RequestRouteOptions = {},
): D1RequestRoute<Session> {
  return resolveStickyD1RequestRoute(requestContext, binding, database, options, new Set())
}

/**
 * Pins the request's D1 route (for `binding`, or every active route on
 * `requestContext` when omitted) to the primary instance. No-op when no route
 * has been opened.
 */
export function pinD1RequestToPrimary(
  requestContext: Record<PropertyKey, unknown> | undefined,
  binding?: string,
): void {
  const routes = readRequestMap<D1RequestRoute<D1SessionLike>>(requestContext, REQUEST_D1_ROUTES)
  if (!routes)
    return
  if (binding !== undefined) {
    routes.get(binding)?.pin()
    return
  }
  for (const route of routes.values())
    route.pin()
}

/**
 * Returns a primary-pinned D1 session.
 *
 * When `requestContext` is provided, pins that request's sticky route for
 * `binding` to the primary and returns its session so every holder of the
 * request handle moves to the primary together. When `requestContext` is
 * `undefined`, returns a standalone primary-pinned recovering session that pins
 * nothing (suited to background tasks or fire-and-forget writes).
 */
export function getPrimaryD1Session<Session extends D1SessionLike>(
  requestContext: Record<PropertyKey, unknown> | undefined,
  binding: string,
  database: D1SessionSource<Session>,
  options: D1RequestRouteOptions = {},
): Session {
  if (!requestContext) {
    return withD1ResetRecovery(createPrimaryD1SessionSource(database), {
      maxAttempts: options.maxAttempts,
      random: options.random,
      sleep: options.sleep,
      onRecovery: options.onRecovery,
    })
  }
  const route = getStickyD1RequestRoute(requestContext, binding, database, options)
  route.pin()
  return route.session
}

/** Reads the latest D1 bookmark reached by `binding` on `requestContext`, or `null`. */
export function readD1RequestBookmark(
  requestContext: Record<PropertyKey, unknown> | undefined,
  binding: string,
): string | null {
  return readRequestMap<D1RequestRoute<D1SessionLike>>(requestContext, REQUEST_D1_ROUTES)?.get(binding)?.bookmark() ?? null
}

/** Reads settled `D1HopStats` for `binding` on `requestContext`, or `null` if unused. */
export function readD1RequestHopStats(
  requestContext: Record<PropertyKey, unknown> | undefined,
  binding: string,
): D1HopStats | null {
  return readRequestMap<D1RequestRoute<D1SessionLike>>(requestContext, REQUEST_D1_ROUTES)?.get(binding)?.readStats() ?? null
}

/** Reads the live `D1SessionProbe` for `binding` on `requestContext`, or `null` if unused. */
export function readD1RequestProbe(
  requestContext: Record<PropertyKey, unknown> | undefined,
  binding: string,
): D1SessionProbe | null {
  return readRequestMap<D1RequestRoute<D1SessionLike>>(requestContext, REQUEST_D1_ROUTES)?.get(binding)?.readProbe() ?? null
}
