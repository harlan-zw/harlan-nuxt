import { describe, expect, it, vi } from 'vitest'
import {
  causeMessages,
  classifyInfraFailure,
  D1ReadUnavailableError,
  infraTransientSentryPatterns,
  isInfraTransientReason,
} from '../src/d1'
import { installInfraTransient503, resolveInfraTransient503Policy } from '../src/runtime/server/utils/d1-observability'

const EXTRA_SIGNALS = {
  'd1-overloaded': ['Too many API requests'],
  'r2-commit-ceiling': ['per-table R2 commit ceiling'],
} as const

describe('classifyInfraFailure', () => {
  it.each([
    [
      new Error('D1_ERROR: Your account is generating too much load'),
      'd1-overloaded',
    ],
    [
      new Error('D1_ERROR: D1 DB is overloaded. Requests queued for too long.'),
      'd1-overloaded',
    ],
    [
      new Error('D1_ERROR: database is overloaded; too many queued requests'),
      'd1-overloaded',
    ],
    [
      new Error('D1_ERROR: Requests queued for too long.'),
      'd1-overloaded',
    ],
    [
      new Error('D1_ERROR: {"D1_RESET_DO":true}'),
      'd1-reset',
    ],
    [
      new Error('D1_ERROR: Connection closed: this Durable Object instance is no longer active.'),
      'd1-reset',
    ],
    [
      new Error('D1_ERROR: Replica disconnected from primary.'),
      'd1-connection',
    ],
    [
      new Error('D1_ERROR: Network connection lost.'),
      'd1-connection',
    ],
    [
      new D1ReadUnavailableError(),
      'd1-unavailable',
    ],
    [
      new Error('D1_ERROR: internal error; reference = 9f81c2b3'),
      'd1-storage-fault',
    ],
    [
      new Error('KV GET failed: 503 Service Unavailable'),
      'kv-unavailable',
    ],
    [
      new Error('Session read failed: KV GET_BULK failed: 429 Too Many Requests'),
      'kv-unavailable',
    ],
  ] as const)('classifies %s as %s', (error, expectedReason) => {
    expect(classifyInfraFailure(error)).toEqual({ _tag: 'Transient', reason: expectedReason })
    expect(isInfraTransientReason(expectedReason)).toBe(true)
  })

  it('walks nested cause/raw/error/data chains and chooses highest-priority reason', () => {
    const wrapped = new Error('DrizzleQueryError', {
      cause: {
        raw: new Error('D1_ERROR: Network connection lost'),
        data: new Error('D1_ERROR: D1 DB is overloaded'),
      },
    })
    expect(classifyInfraFailure(wrapped)).toEqual({ _tag: 'Transient', reason: 'd1-overloaded' })
    expect(causeMessages(wrapped)).toEqual([
      'DrizzleQueryError',
      'D1_ERROR: Network connection lost',
      'D1_ERROR: D1 DB is overloaded',
    ])
  })

  it('keeps a compound failure Ordinary', () => {
    const compound = new AggregateError([
      new Error('D1_ERROR: D1 DB is overloaded'),
    ], 'rollback failed')
    expect(classifyInfraFailure(compound)).toEqual({ _tag: 'Ordinary' })
  })

  it.each([
    // The same request meets the same limit again.
    'D1_ERROR: D1 DB exceeded its CPU time limit and was reset.',
    'D1_ERROR: D1 DB exceeded its memory limit and was reset.',
    'Too many API requests by single worker invocation.',
    // A 4xx from KV is a fault in our own call.
    'KV PUT failed: 413 Payload Too Large',
    'KV GET failed: 400 Bad Request',
    'Connection closed before response received',
    'internal error; reference = abc',
  ])('keeps %s Ordinary', (message) => {
    expect(classifyInfraFailure(new Error(message))).toEqual({ _tag: 'Ordinary' })
  })

  it('adds the signals of an app, under its own reason or a built-in one', () => {
    expect(classifyInfraFailure(new Error('refused: per-table R2 commit ceiling'), EXTRA_SIGNALS))
      .toEqual({ _tag: 'Transient', reason: 'r2-commit-ceiling' })
    expect(classifyInfraFailure(new Error('Too many API requests by single worker invocation.'), EXTRA_SIGNALS))
      .toEqual({ _tag: 'Transient', reason: 'd1-overloaded' })
    expect(classifyInfraFailure(new Error('KV GET failed: 503 Service Unavailable'), EXTRA_SIGNALS))
      .toEqual({ _tag: 'Transient', reason: 'kv-unavailable' })
    expect(classifyInfraFailure(new Error('no such table: users'), EXTRA_SIGNALS)).toEqual({ _tag: 'Ordinary' })
  })

  it('prefers a built-in reason over the reason of an app in one chain', () => {
    const error = new Error('per-table R2 commit ceiling', {
      cause: new Error('D1_ERROR: Network connection lost'),
    })
    expect(classifyInfraFailure(error, EXTRA_SIGNALS)).toEqual({ _tag: 'Transient', reason: 'd1-connection' })
  })

  it('never matches every failure through a blank signal', () => {
    expect(classifyInfraFailure(new Error('no such table: users'), {
      mine: ['', '  '],
    })).toEqual({ _tag: 'Ordinary' })
    expect(infraTransientSentryPatterns({
      mine: [''],
    }).some(pattern => pattern.test('no such table: users'))).toBe(false)
  })

  it('handles circular cause chains without looping', () => {
    const a: Record<string, unknown> = { message: 'outer' }
    a.cause = a
    expect(classifyInfraFailure(a)).toEqual({ _tag: 'Ordinary' })
  })

  it.each([
    'D1_ERROR: D1 DB is overloaded',
    'D1ReadUnavailableError: timeout',
    'KV PUT failed: 500 Internal Error',
    'refused: per-table R2 commit ceiling',
  ])('drops %s from Sentry with the same list', (text) => {
    expect(infraTransientSentryPatterns(EXTRA_SIGNALS).some(pattern => pattern.test(text))).toBe(true)
  })

  it.each(['UNIQUE constraint failed', 'KV PUT failed: 413 Payload Too Large'])('keeps %s in Sentry', (text) => {
    expect(infraTransientSentryPatterns(EXTRA_SIGNALS).some(pattern => pattern.test(text))).toBe(false)
  })
})

describe('resolveInfraTransient503Policy', () => {
  it('carries the signals of an app to the runtime', () => {
    expect(resolveInfraTransient503Policy({ extraSignals: EXTRA_SIGNALS }))
      .toMatchObject({ _tag: 'enabled', extraSignals: EXTRA_SIGNALS })
  })

  it('fails the build on a blank signal, which would match every failure', () => {
    expect(() => resolveInfraTransient503Policy({
      extraSignals: {
        mine: [' '],
      },
    })).toThrow('infraTransient503.extraSignals.mine')
  })
})

describe('installInfraTransient503', () => {
  it('reclassifies unhandled transient 500s to 503 with Retry-After on Nitro 3', () => {
    const forwarded: Array<{ status?: number, retryAfter?: string | null }> = []
    const onTransient = vi.fn()
    const warn = vi.fn()

    class FakeHttpError extends Error {
      status: number
      unhandled: boolean
      headers?: Headers

      constructor(status: number, message: string, init: { unhandled?: boolean, headers?: Headers, cause?: unknown } = {}) {
        super(message, { cause: init.cause })
        this.status = status
        this.unhandled = init.unhandled ?? true
        this.headers = init.headers
      }

      static status(status: number, statusText: string, init: { unhandled?: boolean, headers?: Headers, cause?: unknown }) {
        return new FakeHttpError(status, statusText, init)
      }
    }

    const nitroApp = {
      h3: {
        config: {
          onError(error: FakeHttpError, _event?: unknown) {
            forwarded.push({
              status: error.status,
              retryAfter: error.headers?.get('retry-after') ?? null,
            })
          },
        },
      },
    }

    expect(installInfraTransient503(nitroApp as never, { retryAfterSeconds: 7, warn, onTransient })).toBe(true)

    const event = {
      url: { pathname: '/api/sites' },
      req: { method: 'GET' },
    }
    const transient500 = new FakeHttpError(500, 'Internal Server Error', {
      cause: new Error('D1_ERROR: D1 DB is overloaded'),
    })
    nitroApp.h3.config.onError(transient500, event as never)

    expect(forwarded).toEqual([
      { status: 503, retryAfter: '7' },
    ])
    expect(onTransient).toHaveBeenCalledWith({
      event,
      reason: 'd1-overloaded',
      retryAfterSeconds: 7,
    })
    expect(warn).toHaveBeenCalledWith(expect.any(String), {
      method: 'GET',
      path: '/api/sites',
      reason: 'd1-overloaded',
    })

    // Ordinary 500 and explicit 400 stay untouched.
    nitroApp.h3.config.onError(new FakeHttpError(500, 'syntax error'), event as never)
    nitroApp.h3.config.onError(new FakeHttpError(400, 'D1 DB is overloaded'), event as never)
    expect(forwarded.slice(1)).toEqual([
      { status: 500, retryAfter: null },
      { status: 400, retryAfter: null },
    ])
  })

  it('answers a signal of the app as a 503', () => {
    const onError = vi.fn()
    const nitroApp = {
      h3: {
        config: { onError },
      },
    }
    installInfraTransient503(nitroApp as never, {
      extraSignals: EXTRA_SIGNALS,
      warn: vi.fn(),
    })
    const event = {
      url: { pathname: '/api/sync' },
      req: { method: 'POST' },
    }

    nitroApp.h3.config.onError(Object.assign(new Error('per-table R2 commit ceiling'), { status: 500, unhandled: true }), event)
    nitroApp.h3.config.onError(Object.assign(new Error('no such table: users'), { status: 500, unhandled: true }), event)

    expect(onError.mock.calls.map(([error]) => error.status)).toEqual([503, 500])
  })

  it('reclassifies transient 500s on Nitro 2 via hooks.beforeEach and strips query strings from logs', () => {
    let beforeEachCallback: ((call: { name: string, args: unknown[] }) => void) | undefined
    const nitroApp = {
      hooks: {
        beforeEach(callback: (call: { name: string, args: unknown[] }) => void) {
          beforeEachCallback = callback
        },
      },
    }
    const warn = vi.fn()
    const setHeader = vi.fn()
    expect(installInfraTransient503(nitroApp, { retryAfterSeconds: 5, warn })).toBe(true)

    const error = Object.assign(new Error('D1_ERROR: Replica disconnected from primary.'), {
      statusCode: 500,
      statusMessage: 'Internal Server Error',
    })
    const event = {
      method: 'POST',
      path: '/api/sync?token=secret',
      node: {
        res: { setHeader },
      },
    }

    beforeEachCallback!({
      name: 'error',
      args: [
        error,
        { event },
      ],
    })

    expect(error.statusCode).toBe(503)
    expect(error.statusMessage).toBe('Service Unavailable')
    expect(setHeader).toHaveBeenCalledWith('retry-after', '5')
    expect(warn).toHaveBeenCalledWith(expect.any(String), {
      method: 'POST',
      path: '/api/sync',
      reason: 'd1-connection',
    })
  })
})
