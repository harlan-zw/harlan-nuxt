import type { D1HopStats, D1ProbeResult, D1SessionProbe } from '../src/d1'
import { describe, expect, it, vi } from 'vitest'
import {
  bookmarkPosition,
  createD1StallWatchdog,
  decideD1HopTelemetry,
  decideD1Stall,
  readD1BookmarkOrigin,
  setD1BookmarkOrigin,
} from '../src/d1'
import {
  resolveD1HopTelemetryPolicy,
  resolveD1StallWatchdogPolicy,
  resolveInfraTransient503Policy,
} from '../src/module'

function makeProbe(overrides: Partial<D1SessionProbe> = {}): D1SessionProbe {
  return {
    constraint: 'first-primary',
    bookmark: '000000f2-00000002-00004c5b-abc123',
    inFlight: 1,
    waveStartedAt: 5_000,
    waves: 2,
    queries: 3,
    batches: 1,
    d1Ms: 42,
    primaryReads: 2,
    replicaReads: 1,
    recoveries: 0,
    unrecovered: 0,
    ...overrides,
  }
}

describe('bookmarkPosition', () => {
  it('keeps only the leading two sequence segments of a D1 bookmark', () => {
    expect(bookmarkPosition('000000f2-00000002-00004c5b-opaque')).toBe('000000f2-00000002')
    expect(bookmarkPosition('opaque-token')).toBeNull()
    expect(bookmarkPosition('single')).toBeNull()
    expect(bookmarkPosition('')).toBeNull()
  })
})

describe('bookmark origin context helpers', () => {
  it('stores and reads bookmark origin as a non-enumerable context entry', () => {
    const context: Record<PropertyKey, unknown> = {}
    expect(readD1BookmarkOrigin(context)).toEqual({ _tag: 'absent' })

    setD1BookmarkOrigin(context, { _tag: 'cookie', issuedAt: 1000 })
    expect(readD1BookmarkOrigin(context)).toEqual({ _tag: 'cookie', issuedAt: 1000 })
    expect(Object.keys(context)).toEqual([])
  })
})

describe('decideD1Stall', () => {
  it('skips when disabled, or on early stage when idle or wave is younger than minWaveMs', () => {
    expect(decideD1Stall({
      stage: 'early',
      waitedMs: 20_000,
      clockMs: 20_000,
      path: '/api/report',
      probe: { _tag: 'disabled' },
      bookmark: { _tag: 'absent' },
      now: 20_000,
      minWaveMs: 10_000,
    })).toEqual({ _tag: 'skip', reason: 'disabled' })

    expect(decideD1Stall({
      stage: 'early',
      waitedMs: 20_000,
      clockMs: 20_000,
      path: '/api/report',
      probe: {
        _tag: 'probe',
        probe: makeProbe({ inFlight: 0, waveStartedAt: null }),
      },
      bookmark: { _tag: 'absent' },
      now: 20_000,
      minWaveMs: 10_000,
    })).toEqual({ _tag: 'skip', reason: 'no-d1-wait' })

    expect(decideD1Stall({
      stage: 'early',
      waitedMs: 20_000,
      clockMs: 20_000,
      path: '/api/report',
      probe: {
        _tag: 'probe',
        probe: makeProbe({ inFlight: 1, waveStartedAt: 15_000 }),
      },
      bookmark: { _tag: 'absent' },
      now: 20_000,
      minWaveMs: 10_000,
    })).toEqual({ _tag: 'skip', reason: 'wave-too-young' })
  })

  it('emits early on mature D1 wait with discriminators first and bounded path', () => {
    const longPath = `/api/teams/${'a'.repeat(100)}`
    const decision = decideD1Stall({
      stage: 'early',
      waitedMs: 20_000,
      clockMs: 20_000,
      path: longPath,
      probe: {
        _tag: 'probe',
        probe: makeProbe({ waveStartedAt: 5_000 }),
      },
      bookmark: { _tag: 'cookie', issuedAt: 1_000 },
      now: 20_000,
      minWaveMs: 10_000,
    })

    expect(decision._tag).toBe('emit')
    if (decision._tag !== 'emit')
      return
    expect(decision.verdict).toBe('d1-wait')
    expect(decision.ctx).toMatchObject({
      waited: 20_000,
      verdict: 'd1-wait',
      inFlight: 1,
      waveMs: 15_000,
      bm: 'cookie',
      bmAgeMs: 19_000,
      bmPos: '000000f2-00000002',
    })
    expect((decision.ctx.path as string).length).toBe(64)
    expect(Object.keys(decision.ctx).slice(0, 4)).toEqual([
      'waited',
      'verdict',
      'inFlight',
      'waveMs',
    ])
  })

  it('emits probe-error on early stage and idle/no-session on pre-cap stage', () => {
    const probeError = decideD1Stall({
      stage: 'early',
      waitedMs: 20_000,
      clockMs: 20_000,
      path: '/api/x',
      probe: { _tag: 'unreadable', message: 'boom' },
      bookmark: { _tag: 'absent' },
      now: 20_000,
      minWaveMs: 10_000,
    })
    expect(probeError).toMatchObject({
      _tag: 'emit',
      verdict: 'probe-error',
      ctx: { probeErr: 'boom' },
    })

    const preCapIdle = decideD1Stall({
      stage: 'pre-cap',
      waitedMs: 85_000,
      clockMs: 85_000,
      path: '/api/x',
      probe: {
        _tag: 'probe',
        probe: makeProbe({ inFlight: 0, waveStartedAt: null }),
      },
      bookmark: { _tag: 'absent' },
      now: 85_000,
      minWaveMs: 10_000,
    })
    expect(preCapIdle).toMatchObject({ _tag: 'emit', verdict: 'idle' })

    const preCapNoSession = decideD1Stall({
      stage: 'pre-cap',
      waitedMs: 85_000,
      clockMs: 85_000,
      path: '/api/x',
      probe: { _tag: 'no-session' },
      bookmark: { _tag: 'absent' },
      now: 85_000,
      minWaveMs: 10_000,
    })
    expect(preCapNoSession).toMatchObject({ _tag: 'emit', verdict: 'no-session' })
  })
})

describe('createD1StallWatchdog', () => {
  it('arms early and pre-cap timers, emits on fire, and suppresses late probe resolution after stop', async () => {
    let clock = 1_000
    const scheduled: Array<{ delayMs: number, run: () => void, cancelled: boolean }> = []
    const emit = vi.fn()
    const onInternalError = vi.fn()
    let resolveProbe: ((value: D1ProbeResult) => void) | undefined

    const watchdog = createD1StallWatchdog({
      now: () => clock,
      schedule: (delayMs, run) => {
        const entry = { delayMs, run, cancelled: false }
        scheduled.push(entry)
        return entry
      },
      cancel: (handle) => {
        ;(handle as { cancelled: boolean }).cancelled = true
      },
      readProbe: () => new Promise<D1ProbeResult>((resolve) => {
        resolveProbe = resolve
      }),
      readBookmark: () => ({ _tag: 'absent' }),
      emit,
      onInternalError,
      path: '/api/sites',
      earlyMs: 20_000,
      preCapMs: 85_000,
      minWaveMs: 10_000,
    })

    watchdog.start()
    expect(scheduled.map(entry => entry.delayMs)).toEqual([20_000, 85_000])

    clock = 21_000
    scheduled[0]!.run()
    resolveProbe!({
      _tag: 'probe',
      probe: makeProbe({ waveStartedAt: 2_000 }),
    })
    await Promise.resolve()
    await Promise.resolve()
    expect(emit).toHaveBeenCalledOnce()
    expect(emit).toHaveBeenCalledWith('d1-wait', expect.objectContaining({ waited: 20_000, verdict: 'd1-wait' }))

    // Trigger pre-cap, then stop while readProbe is still pending.
    clock = 86_000
    scheduled[1]!.run()
    watchdog.stop()
    expect(scheduled.every(entry => entry.cancelled)).toBe(true)
    resolveProbe!({ _tag: 'no-session' })
    await Promise.resolve()
    await Promise.resolve()
    expect(emit).toHaveBeenCalledOnce()
    expect(onInternalError).not.toHaveBeenCalled()
  })
})

describe('decideD1HopTelemetry', () => {
  const baseStats = (overrides: Partial<D1HopStats> = {}): D1HopStats => ({
    queries: 4,
    batches: 1,
    waves: 3,
    d1Ms: 25,
    primaryReads: 1,
    replicaReads: 3,
    regions: { OC: 3, WNAM: 1 },
    recoveries: 0,
    unrecovered: 0,
    slowest: null,
    ...overrides,
  })

  it('stays quiet for healthy requests under the wave ceiling', () => {
    expect(decideD1HopTelemetry(baseStats())).toEqual({
      slowQuery: null,
      requestHops: null,
    })
  })

  it('emits slowQuery independently of wave count', () => {
    const decision = decideD1HopTelemetry(baseStats({
      waves: 2,
      slowest: { stmt: 'SELECT * FROM sites WHERE id = ?', ms: 420 },
    }))
    expect(decision.slowQuery).toEqual({
      stmt: 'SELECT * FROM sites WHERE id = ?',
      ms: 420,
      queries: 4,
      waves: 2,
    })
    expect(decision.requestHops).toBeNull()
  })

  it('emits requestHops when waves exceed the threshold or any recovery occurred', () => {
    expect(decideD1HopTelemetry(baseStats({ waves: 9 })).requestHops).toMatchObject({ waves: 9 })
    expect(decideD1HopTelemetry(baseStats({ waves: 2, recoveries: 1 })).requestHops).toMatchObject({
      waves: 2,
      recoveries: 1,
    })
    expect(decideD1HopTelemetry(baseStats({ waves: 5 }), { maxExpectedWaves: 4 }).requestHops).toMatchObject({
      waves: 5,
    })
  })
})

describe('module policy resolvers for D1 observability', () => {
  it('default to disabled and validate option bounds', () => {
    expect(resolveD1StallWatchdogPolicy(undefined)).toEqual({ _tag: 'disabled' })
    expect(resolveD1StallWatchdogPolicy(true)).toEqual({
      _tag: 'enabled',
      earlyMs: 20_000,
      preCapMs: 85_000,
      minWaveMs: 10_000,
    })
    expect(() => resolveD1StallWatchdogPolicy({ earlyMs: 0 })).toThrow('earlyMs')
    expect(() => resolveD1StallWatchdogPolicy({ earlyMs: 85_000, preCapMs: 85_000 })).toThrow('earlyMs')

    expect(resolveD1HopTelemetryPolicy(false)).toEqual({ _tag: 'disabled' })
    expect(resolveD1HopTelemetryPolicy({ maxExpectedWaves: 5 })).toEqual({ _tag: 'enabled', maxExpectedWaves: 5 })
    expect(() => resolveD1HopTelemetryPolicy({ maxExpectedWaves: -1 })).toThrow('maxExpectedWaves')

    expect(resolveInfraTransient503Policy(undefined)).toEqual({ _tag: 'disabled' })
    expect(resolveInfraTransient503Policy({ retryAfterSeconds: 10 })).toEqual({ _tag: 'enabled', retryAfterSeconds: 10 })
    expect(() => resolveInfraTransient503Policy({ retryAfterSeconds: 1.5 })).toThrow('retryAfterSeconds')
  })
})

describe('multi-database probe selection', () => {
  it('prefers an in-flight probe (oldest wave) over an earlier idle probe', async () => {
    const { selectActiveD1Probe } = await import('../src/runtime/server/utils/d1-observability')
    const idle = makeProbe({ inFlight: 0, waveStartedAt: null, queries: 2 })
    const newerWait = makeProbe({ inFlight: 1, waveStartedAt: 8_000, queries: 1 })
    const olderWait = makeProbe({ inFlight: 1, waveStartedAt: 3_000, queries: 5 })

    const selected = selectActiveD1Probe([
      () => idle,
      () => newerWait,
      () => olderWait,
    ], {} as never)

    expect(selected).toEqual({ _tag: 'probe', probe: olderWait })
  })
})
