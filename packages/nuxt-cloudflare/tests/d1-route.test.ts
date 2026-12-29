import { describe, expect, it, vi } from 'vitest'
import {
  adoptD1RequestSession,
  createD1RequestRoute,
  D1ReadUnavailableError,
  getPrimaryD1Session,
  getStickyD1RequestRoute,
  laterD1Bookmark,
  pinD1RequestToPrimary,
  readD1RequestBookmark,
  readD1RequestHopStats,
  readD1RequestProbe,
  setD1RequestBookmark,
} from '../src/d1'

interface CallRecord {
  sessionId: number
  constraint: string
  sql: string
  params: unknown[]
  method: string
}

function createMockD1(options: {
  onExecute?: (call: CallRecord) => Promise<unknown>
} = {}) {
  const calls: CallRecord[] = []
  const constraints: string[] = []
  let sessionCount = 0

  function withSession(constraint: string) {
    const sessionId = ++sessionCount
    constraints.push(constraint)
    const bookmark = `0000000${sessionId}-00000001-00000001-bm`

    function runCall(sql: string, params: unknown[], method: string) {
      const record: CallRecord = {
        sessionId,
        constraint,
        sql,
        params,
        method,
      }
      calls.push(record)
      if (options.onExecute)
        return options.onExecute(record)
      return Promise.resolve({
        results: [
          { sql, params, sessionId, constraint },
        ],
        meta: {
          served_by_primary: constraint === 'first-primary',
          served_by_region: constraint === 'first-primary'
            ? 'WNAM'
            : 'OC',
        },
      })
    }

    function prepare(sql: string, params: unknown[] = []) {
      return {
        bind: (...values: unknown[]) => prepare(sql, values),
        first: () => runCall(sql, params, 'first'),
        run: () => runCall(sql, params, 'run'),
        all: () => runCall(sql, params, 'all'),
        raw: () => runCall(sql, params, 'raw'),
      }
    }

    return {
      prepare,
      batch: (statements: Array<{ all: () => Promise<unknown> }>) => Promise.all(statements.map(s => s.all())),
      getBookmark: () => bookmark,
    }
  }

  return {
    calls,
    constraints,
    database: { withSession },
    sessionCount: () => sessionCount,
  }
}

describe('laterD1Bookmark', () => {
  it('picks the lexicographically newer non-empty bookmark', () => {
    expect(laterD1Bookmark(null, null)).toBeNull()
    expect(laterD1Bookmark('', '00000001-00000001-a')).toBe('00000001-00000001-a')
    expect(laterD1Bookmark('00000002-00000001-a', '00000001-00000009-b')).toBe('00000002-00000001-a')
    expect(laterD1Bookmark('00000001-00000001-a', '00000002-00000001-b')).toBe('00000002-00000001-b')
  })
})

describe('createD1RequestRoute', () => {
  it('pins before the first statement without opening the initial replica session', async () => {
    const d1 = createMockD1()
    const route = createD1RequestRoute(d1.database, {
      consistency: { _tag: 'first-unconstrained' },
    })

    route.pin()
    expect(route.isPinned()).toBe(true)
    expect(d1.sessionCount()).toBe(0)
    expect(route.readProbe().constraint).toBe('primary')

    await route.session.prepare('SELECT 1').all()
    expect(d1.constraints).toEqual(['first-primary'])
    expect(route.bookmark()).toBe('00000001-00000001-00000001-bm')
  })

  it('moves an already-prepared statement onto fresh first-primary sessions after pin()', async () => {
    const d1 = createMockD1()
    const route = createD1RequestRoute(d1.database, {
      consistency: { _tag: 'first-unconstrained' },
    })

    await route.session.prepare('SELECT 1').all()
    const preparedBeforePin = route.session.prepare('SELECT * FROM teams WHERE id = ?').bind('t_1')

    route.pin()
    await preparedBeforePin.first()

    expect(d1.constraints).toEqual(['first-unconstrained', 'first-primary'])
    expect(d1.calls[1]).toMatchObject({
      constraint: 'first-primary',
      sql: 'SELECT * FROM teams WHERE id = ?',
      params: ['t_1'],
      method: 'first',
    })
    expect(route.bookmark()).toBe('00000002-00000001-00000001-bm')
  })

  it('counts parallel fan-out as one wave, sequential awaits as multiple waves, and exposes live inFlight probe', async () => {
    let clock = 1_000
    const resolvers: Array<(value: unknown) => void> = []
    const d1 = createMockD1({
      onExecute: () => new Promise(resolve => resolvers.push(resolve)),
    })

    const route = createD1RequestRoute(d1.database, {
      now: () => clock,
      slowQueryMs: 300,
    })

    const p1 = route.session.prepare('SELECT 1').all()
    const p2 = route.session.prepare('SELECT 2').all()
    expect(route.readProbe()).toMatchObject({
      inFlight: 2,
      waves: 1,
      waveStartedAt: 1_000,
    })

    await Promise.resolve()
    clock = 1_450
    resolvers.shift()!({
      meta: { served_by_primary: false, served_by_region: 'OC' },
    })
    resolvers.shift()!({
      meta: { served_by_primary: true, served_by_region: 'WNAM' },
    })
    await Promise.all([p1, p2])

    expect(route.readProbe().inFlight).toBe(0)
    expect(route.readProbe().waveStartedAt).toBeNull()

    clock = 2_000
    const p3 = route.session.prepare('SELECT 3').all()
    await Promise.resolve()
    clock = 2_050
    resolvers.shift()!({
      meta: { served_by_primary: false, served_by_region: 'OC' },
    })
    await p3

    expect(route.readStats()).toEqual({
      queries: 3,
      batches: 0,
      waves: 2,
      d1Ms: 950,
      primaryReads: 1,
      replicaReads: 2,
      regions: { OC: 2, WNAM: 1 },
      recoveries: 0,
      unrecovered: 0,
      slowest: { stmt: 'SELECT 1', ms: 450 },
    })
  })
})

describe('request context sticky routing and adoption', () => {
  it('adopts parent route across SSR sub-requests while isolating per-request stats', async () => {
    const d1 = createMockD1()
    const parentContext: Record<PropertyKey, unknown> = {}
    const childContext: Record<PropertyKey, unknown> = {}

    setD1RequestBookmark(parentContext, 'DB', '00000005-00000001-00000001-in')
    adoptD1RequestSession(childContext, parentContext, 'DB')

    const childRoute = getStickyD1RequestRoute(childContext, 'DB', d1.database)
    const parentRoute = getStickyD1RequestRoute(parentContext, 'DB', d1.database)

    await childRoute.session.prepare('SELECT 1').all()
    await parentRoute.session.prepare('SELECT 2').all()

    // Both ran on the same underlying session opened with the parent's bookmark.
    expect(d1.constraints).toEqual(['00000005-00000001-00000001-in'])
    expect(readD1RequestHopStats(childContext, 'DB')?.queries).toBe(1)
    expect(readD1RequestHopStats(parentContext, 'DB')?.queries).toBe(1)
    expect(readD1RequestProbe(parentContext, 'DB')?.bookmark).toBe('00000005-00000001-00000001-in')
    expect(readD1RequestBookmark(childContext, 'DB')).toBe('00000001-00000001-00000001-bm')

    // Pinning parent pins child too.
    pinD1RequestToPrimary(parentContext, 'DB')
    expect(childRoute.isPinned()).toBe(true)
    await childRoute.session.prepare('SELECT 3').all()
    expect(d1.constraints).toEqual(['00000005-00000001-00000001-in', 'first-primary'])
  })

  it('supports getPrimaryD1Session both on a request context and eventlessly', async () => {
    const d1 = createMockD1()
    const reqContext: Record<PropertyKey, unknown> = {}
    const route = getStickyD1RequestRoute(reqContext, 'DB', d1.database, {
      consistency: { _tag: 'first-unconstrained' },
    })

    const pinnedSession = getPrimaryD1Session(reqContext, 'DB', d1.database)
    expect(pinnedSession).toBe(route.session)
    expect(route.isPinned()).toBe(true)

    const standalone = getPrimaryD1Session(undefined, 'DB', d1.database)
    await standalone.prepare('INSERT INTO logs (id) VALUES (?)').bind(1).run()
    expect(d1.constraints).toEqual(['first-primary'])
  })
})

describe('readGuard race and hard timeout', () => {
  it('races a stalled read onto the primary, pins the route, and never duplicates a write', async () => {
    vi.useFakeTimers()
    try {
      const onStall = vi.fn()
      const d1 = createMockD1({
        onExecute: (call) => {
          if (call.constraint === 'first-unconstrained')
            return new Promise(() => {}) // hangs forever on replica
          return Promise.resolve({
            results: ['from-primary'],
            meta: { served_by_primary: true },
          })
        },
      })

      const route = createD1RequestRoute(d1.database, {
        consistency: { _tag: 'first-unconstrained' },
        readGuard: { raceTimeoutMs: 100, hardTimeoutMs: 500, onStall },
      })

      const readPromise = route.session.prepare('SELECT * FROM items').all()
      await vi.advanceTimersByTimeAsync(100)
      await expect(readPromise).resolves.toMatchObject({
        results: ['from-primary'],
      })
      expect(route.isPinned()).toBe(true)
      expect(onStall).toHaveBeenCalledWith(expect.objectContaining({
        kind: 'statement',
        timeoutMs: 100,
      }))
    }
    finally {
      vi.useRealTimers()
    }
  })

  it('rejects with D1ReadUnavailableError when both original and primary retry hang past hardTimeoutMs', async () => {
    vi.useFakeTimers()
    try {
      const onUnavailable = vi.fn()
      const d1 = createMockD1({
        onExecute: () => new Promise(() => {}),
      })
      const route = createD1RequestRoute(d1.database, {
        consistency: { _tag: 'first-unconstrained' },
        readGuard: { raceTimeoutMs: 50, hardTimeoutMs: 150, onUnavailable },
      })

      const readPromise = route.session.prepare('SELECT 1').all()
      const assertion = expect(readPromise).rejects.toBeInstanceOf(D1ReadUnavailableError)
      await vi.advanceTimersByTimeAsync(150)
      await assertion
      expect(onUnavailable).toHaveBeenCalledOnce()
    }
    finally {
      vi.useRealTimers()
    }
  })

  it('immediately fails over a transient-failing read onto the primary without waiting for raceTimeoutMs', async () => {
    const d1 = createMockD1({
      onExecute: (call) => {
        if (call.constraint === 'first-unconstrained')
          return Promise.reject(new Error('D1_ERROR: Replica disconnected from primary.'))
        return Promise.resolve({
          results: ['recovered'],
          meta: { served_by_primary: true },
        })
      },
    })
    const route = createD1RequestRoute(d1.database, {
      consistency: { _tag: 'first-unconstrained' },
      maxAttempts: 1,
      readGuard: { raceTimeoutMs: 5_000, hardTimeoutMs: 10_000 },
    })

    await expect(route.session.prepare('SELECT 1').all()).resolves.toMatchObject({
      results: ['recovered'],
    })
    expect(route.isPinned()).toBe(true)
  })

  it('lets an active primary retry win even when the stalled replica later rejects', async () => {
    vi.useFakeTimers()
    try {
      let rejectReplica: ((err: unknown) => void) | undefined
      let resolvePrimary: ((value: unknown) => void) | undefined
      const d1 = createMockD1({
        onExecute: (call) => {
          if (call.constraint === 'first-unconstrained') {
            return new Promise((_resolve, reject) => {
              rejectReplica = reject
            })
          }
          return new Promise((resolve) => {
            resolvePrimary = resolve
          })
        },
      })
      const route = createD1RequestRoute(d1.database, {
        consistency: { _tag: 'first-unconstrained' },
        maxAttempts: 1,
        readGuard: { raceTimeoutMs: 100, hardTimeoutMs: 500 },
      })

      const readPromise = route.session.prepare('SELECT 1').all()
      await vi.advanceTimersByTimeAsync(100)
      rejectReplica!(new Error('D1_ERROR: Replica disconnected from primary.'))
      await Promise.resolve()
      resolvePrimary!({
        results: ['primary-won'],
        meta: { served_by_primary: true },
      })
      await expect(readPromise).resolves.toMatchObject({
        results: ['primary-won'],
      })
    }
    finally {
      vi.useRealTimers()
    }
  })

  it('propagates the primary error instead of AggregateError when both replica and primary fail', async () => {
    const { classifyInfraFailure } = await import('../src/d1')
    const primaryError = new Error('D1_ERROR: D1 DB is overloaded.')
    const d1 = createMockD1({
      onExecute: (call) => {
        if (call.constraint === 'first-unconstrained')
          return Promise.reject(new Error('D1_ERROR: Replica disconnected from primary.'))
        return Promise.reject(primaryError)
      },
    })
    const route = createD1RequestRoute(d1.database, {
      consistency: { _tag: 'first-unconstrained' },
      maxAttempts: 1,
      readGuard: { raceTimeoutMs: 5_000, hardTimeoutMs: 10_000 },
    })

    const err = await route.session.prepare('SELECT 1').all().catch(error => error)
    expect(err).toBe(primaryError)
    expect(classifyInfraFailure(err)).toEqual({ _tag: 'Transient', reason: 'd1-overloaded' })
  })

  it('rejects readGuard options where raceTimeoutMs >= hardTimeoutMs and guards mutual adoption cycles', () => {
    const d1 = createMockD1()
    expect(() => createD1RequestRoute(d1.database, {
      readGuard: { raceTimeoutMs: 500, hardTimeoutMs: 500 },
    })).toThrow(TypeError)

    const a: Record<PropertyKey, unknown> = {}
    const b: Record<PropertyKey, unknown> = {}
    adoptD1RequestSession(a, b, 'DB')
    adoptD1RequestSession(b, a, 'DB')
    expect(() => getStickyD1RequestRoute(a, 'DB', d1.database)).not.toThrow()
  })
})
