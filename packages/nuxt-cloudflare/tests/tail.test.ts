import type { TailAnalyticsEngineDataPoint, TailTraceItem } from '../src/tail'
import { describe, expect, it, vi } from 'vitest'
import {
  attributeTailEvent,
  createTailWorker,
  extractLastTailLogMessage,
  extractTailJobName,
  extractTailSliceId,
  normaliseTailPath,
  redactTailText,
} from '../src/tail'

describe('normaliseTailPath', () => {
  it('strips query strings and collapses dynamic IDs while preserving kebab-case route segments', () => {
    expect(normaliseTailPath('https://pro.example.com/api/__gsc/site-daily-timeseries/s_9dnsyZ8vVZNlH8?key=secret'))
      .toBe('/api/__gsc/site-daily-timeseries/:id')
    expect(normaliseTailPath('https://pro.example.com/api/sites/550e8400-e29b-41d4-a716-446655440000/runs/42'))
      .toBe('/api/sites/:id/runs/:id')
    expect(normaliseTailPath('https://pro.example.com/api/jobs/f6f2b832e9d8c4fa/analysis-sources'))
      .toBe('/api/jobs/:id/analysis-sources')
    expect(normaliseTailPath('https://pro.example.com/api/tokens/AbCdEfGh12345678'))
      .toBe('/api/tokens/:id')
  })

  it('falls back to truncated raw input without query strings for unparseable URLs', () => {
    expect(normaliseTailPath('/callback?token=secret')).toBe('/callback')
    expect(normaliseTailPath('not a url', { maxLength: 5 })).toBe('not a')
  })
})

describe('redactTailText', () => {
  it('redacts bearer tokens, secrets, JSON credentials, emails, and query strings without touching ordinary words', () => {
    expect(redactTailText('Authorization: Bearer sk_live_12345 failed')).toBe('[redacted] failed')
    expect(redactTailText('{"token":"abc123","api_key":"xyz"}')).toBe('{"[redacted],"[redacted]}')
    expect(redactTailText('\\"secret\\":\\"topsecret\\"')).toBe('\\"[redacted]')
    expect(redactTailText('user alice@example.com called https://api.test/v1?key=123&foo=bar'))
      .toBe('user [email] called https://api.test/v1?[redacted]')
    expect(redactTailText('monkey=1 ok')).toBe('monkey=1 ok')
  })
})

describe('tail log extraction & attribution', () => {
  it('extracts the last cfjob: and validated cfslice: markers from logs', () => {
    const logs = [
      {
        message: ['cfjob:first-job'],
      },
      {
        message: ['cfslice:12345'],
      },
      {
        message: ['cfjob:pro:crawl-slice'],
      },
      {
        message: ['cfslice:98765'],
      },
    ]
    expect(extractTailJobName(logs)).toBe('pro:crawl-slice')
    expect(extractTailSliceId(logs)).toBe('98765')
    expect(extractTailSliceId([
      {
        message: ['cfslice:not-digits'],
      },
    ])).toBe('')
  })

  it('handles circular log payloads safely', () => {
    const circular: Record<string, unknown> = {}
    circular.self = circular
    expect(extractLastTailLogMessage([
      { message: circular },
    ])).toBe('')
  })

  it('attributes queue, scheduled, rpc, websocket, alarm, fetch, and unknown events', () => {
    expect(attributeTailEvent(
      { queue: 'crawl', batchSize: 4 },
      'default',
      [
        {
          message: ['cfjob:pro:crawl-slice'],
        },
      ],
    )).toEqual({ trigger: 'queue', target: 'crawl#pro:crawl-slice', batchSize: 4 })

    expect(attributeTailEvent({ cron: '*/5 * * * *' }, 'default'))
      .toEqual({ trigger: 'scheduled', target: '*/5 * * * *', batchSize: 0 })

    expect(attributeTailEvent({ rpcMethod: 'sync' }, 'SyncDO'))
      .toEqual({ trigger: 'rpc', target: 'SyncDO#sync', batchSize: 0 })

    expect(attributeTailEvent({ getWebSocketEvent: true }, 'RoomDO'))
      .toEqual({ trigger: 'websocket', target: 'RoomDO', batchSize: 0 })

    expect(attributeTailEvent({ scheduledTime: 12345 }, 'AlarmDO'))
      .toEqual({ trigger: 'alarm', target: 'AlarmDO', batchSize: 0 })

    expect(attributeTailEvent({
      request: { url: 'https://app.test/api/sites/42?a=1' },
    }, 'default'))
      .toEqual({ trigger: 'fetch', target: '/api/sites/:id', batchSize: 0 })

    expect(attributeTailEvent(null, 'default'))
      .toEqual({ trigger: 'unknown', target: 'default', batchSize: 0 })
  })
})

describe('createTailWorker', () => {
  it('writes a scheduled health canary and throws if the binding is absent', () => {
    const points: TailAnalyticsEngineDataPoint[] = []
    const worker = createTailWorker({ workerName: 'gscdump-tail' })

    expect(() => worker.scheduled({}, {})).toThrow('WORKER_INVOCATIONS binding is missing')

    worker.scheduled({}, {
      WORKER_INVOCATIONS: {
        writeDataPoint: point => points.push(point!),
      },
    })
    expect(points).toEqual([
      {
        blobs: [
          'gscdump-tail',
          'health',
          'scheduled',
          'worker_invocations',
        ],
        doubles: [1],
        indexes: ['tail-health'],
      },
    ])
  })

  it('records failed invocations, opted-in ok jobs, and custom ok points while skipping ordinary ok traces', () => {
    const points: TailAnalyticsEngineDataPoint[] = []
    const worker = createTailWorker({
      recordOkJobs: { 'pro:crawl-slice': 'ok-crawl-slice' },
      mapOkEvent(event, attribution) {
        if (attribution.target === '/api/__gsc/query') {
          return {
            blobs: [
              event.scriptName ?? '',
              'ok',
              'fetch',
              attribution.target,
            ],
            doubles: [event.cpuTime ?? 0],
            indexes: ['ok-gsc-fetch'],
          }
        }
        return undefined
      },
    })

    const events: TailTraceItem[] = [
      // Ordinary ok fetch -> skipped
      {
        scriptName: 'app',
        outcome: 'ok',
        event: {
          request: { url: 'https://app.test/dashboard' },
        },
      },
      // Custom ok fetch -> recorded via mapOkEvent
      {
        scriptName: 'app',
        outcome: 'ok',
        cpuTime: 14,
        event: {
          request: { url: 'https://app.test/api/__gsc/query?site=1' },
        },
      },
      // Opted-in ok queue job -> recorded under ok-crawl-slice
      {
        scriptName: 'jobs',
        outcome: 'ok',
        cpuTime: 85,
        wallTime: 240,
        event: { queue: 'crawl', batchSize: 1 },
        logs: [
          {
            message: ['cfjob:pro:crawl-slice'],
          },
          {
            message: ['cfslice:55'],
          },
        ],
      },
      // OOM kill -> recorded under exceededMemory with redacted exception/log
      {
        scriptName: 'app',
        outcome: 'exceededMemory',
        scriptVersion: { id: 'ver-1' },
        cpuTime: 120,
        wallTime: 900,
        event: {
          request: { url: 'https://app.test/api/sites/42?token=secret' },
        },
        exceptions: [
          { name: 'Error', message: 'Fetch failed for https://up.test?api_key=abc' },
        ],
        logs: [
          {
            message: ['Authorization: Bearer sk_12345'],
          },
        ],
      },
    ]

    worker.tail(events, {
      WORKER_INVOCATIONS: {
        writeDataPoint: point => points.push(point!),
      },
    })

    expect(points).toHaveLength(3)
    expect(points[0]).toEqual({
      blobs: [
        'app',
        'ok',
        'fetch',
        '/api/__gsc/query',
      ],
      doubles: [14],
      indexes: ['ok-gsc-fetch'],
    })
    expect(points[1]).toMatchObject({
      blobs: [
        'jobs',
        'ok',
        'queue',
        'crawl#pro:crawl-slice',
        '',
        '',
        '',
        '',
        '["cfslice:55"]',
        '55',
      ],
      doubles: [85, 240, 1, 2],
      indexes: ['ok-crawl-slice'],
    })
    expect(points[2]).toMatchObject({
      blobs: [
        'app',
        'exceededMemory',
        'fetch',
        '/api/sites/:id',
        '',
        'ver-1',
        'Error',
        'Fetch failed for https://up.test?[redacted]',
        '["[redacted]"]',
        '',
      ],
      doubles: [120, 900, 0, 1],
      indexes: ['exceededMemory'],
    })
  })

  it('isolates per-event write failures so later traces in the batch still record', () => {
    const onWriteError = vi.fn()
    const recorded: TailAnalyticsEngineDataPoint[] = []
    let count = 0
    const worker = createTailWorker({ onWriteError })

    worker.tail(
      [
        {
          scriptName: 'a',
          outcome: 'exception',
          event: {
            request: { url: 'https://a.test/1' },
          },
        },
        {
          scriptName: 'b',
          outcome: 'canceled',
          event: {
            request: { url: 'https://a.test/2' },
          },
        },
      ],
      {
        WORKER_INVOCATIONS: {
          writeDataPoint(point) {
            count++
            if (count === 1)
              throw new Error('bad point')
            recorded.push(point!)
          },
        },
      },
    )

    expect(onWriteError).toHaveBeenCalledOnce()
    expect(recorded).toHaveLength(1)
    expect(recorded[0]!.indexes).toEqual(['canceled'])
  })
})
