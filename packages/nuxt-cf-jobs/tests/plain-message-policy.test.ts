import type { CfJobsLogEvent, JobContext, JobControlResult, LazyJobEntry } from '#cf-jobs/server'
import { describe, expect, it, vi } from 'vitest'
import { consumeQueueBatch, defineJob, defineJobRegistry, runLightweightMessage } from '#cf-jobs/server'
import { processRegisteredQueueBatch } from '../src/runtime/server/queue'

// A message sent with `getQueue(job).send()` has no D1 row. These tests hold the
// policy its `defineJob` declares to the same meaning it has for a durable job.

interface ScanPayload { scanId: string }

/** What the generated registry emits: `backoff` and `failed` stay in the job module. */
function lazyRegistry(job: ReturnType<typeof defineScan>) {
  const { name, queue, tries } = job
  const entry: LazyJobEntry = {
    name,
    queue,
    tries,
    load: async () => job,
  }
  return defineJobRegistry([entry as never])
}

function defineScan(opts: {
  handle: (payload: ScanPayload, ctx: JobContext<unknown, unknown, unknown>) => Promise<void>
  failed?: (payload: ScanPayload, ctx: JobContext<unknown, unknown, unknown>, error: unknown) => Promise<void>
  tries?: number
  backoff?: number[] | ((attempt: number) => number)
}) {
  return defineJob({ name: 'perf/scan', queue: 'scans', ...opts })
}

function createJobContext({ control, job }: { control: JobControlResult, job: { id: string, attempts: number } }): JobContext<unknown, unknown, unknown> {
  return {
    env: {},
    db: {},
    log: undefined,
    jobId: job.id,
    batchId: null,
    attempt: job.attempts,
    async release(delaySeconds) {
      control.handled = true
      control.action = 'released'
      control.delaySeconds = delaySeconds
    },
    async fail(error) {
      control.handled = true
      control.action = 'failed'
      control.error = error
    },
  }
}

function delivery(attempts: number) {
  return {
    id: 'm1',
    body: { _task: 'perf/scan', scanId: 's1' },
    attempts,
    ack: vi.fn(),
    retry: vi.fn(),
  }
}

/** Redeliver until the consumer acks, the way Cloudflare does with a high `max_retries`. */
async function deliverUntilAcked(run: (message: ReturnType<typeof delivery>) => Promise<unknown>, maxDeliveries = 12) {
  const delays: unknown[] = []
  for (let attempts = 1; attempts <= maxDeliveries; attempts++) {
    const message = delivery(attempts)
    await run(message)
    if (message.ack.mock.calls.length > 0)
      return { deliveries: attempts, delays }
    delays.push(message.retry.mock.calls[0]?.[0]?.delaySeconds)
  }
  return { deliveries: maxDeliveries, delays, neverAcked: true }
}

describe('a plain queue message honours its job definition', () => {
  it('waits the declared backoff, then ends at `tries` with `failed` and a log entry', async () => {
    const thrown = new Error('psi 500')
    const failed = vi.fn(async () => {})
    const registry = lazyRegistry(defineScan({
      tries: 3,
      backoff: [60, 600, 2700],
      handle: async () => { throw thrown },
      failed,
    }))
    const logs: CfJobsLogEvent[] = []

    const outcome = await deliverUntilAcked(message => runLightweightMessage({
      message,
      registry,
      createJobContext,
      onLog: event => logs.push(event),
    }))

    expect(outcome).toEqual({
      deliveries: 3,
      delays: [60, 600],
    })
    expect(failed).toHaveBeenCalledOnce()
    expect(failed).toHaveBeenCalledWith({ scanId: 's1' }, expect.objectContaining({ attempt: 3 }), thrown)
    expect(logs.map(event => event.stage)).toEqual(['unexpected', 'unexpected', 'failed'])
    expect(logs.at(-1)).toMatchObject({ taskName: 'perf/scan', error: 'psi 500', cause: thrown })
  })

  it('runs `failed` when the handler calls ctx.fail()', async () => {
    const failed = vi.fn(async () => {})
    const registry = lazyRegistry(defineScan({
      tries: 3,
      handle: async (_payload, ctx) => ctx.fail('site is gone'),
      failed,
    }))
    const message = delivery(1)

    const result = await runLightweightMessage({ message, registry, createJobContext })

    expect(result.status).toBe('failed')
    expect(message.ack).toHaveBeenCalledOnce()
    expect(failed).toHaveBeenCalledWith({ scanId: 's1' }, expect.anything(), expect.objectContaining({ message: 'site is gone' }))
  })

  it('leaves the limit to the queue when the job declares no `tries`', async () => {
    const failed = vi.fn(async () => {})
    const registry = lazyRegistry(defineScan({
      handle: async () => { throw new Error('boom') },
      failed,
    }))

    const outcome = await deliverUntilAcked(message => runLightweightMessage({ message, registry, createJobContext }), 6)

    expect(outcome).toMatchObject({
      neverAcked: true,
      delays: [10, 20, 40, 80, 160, 300],
    })
    expect(failed).not.toHaveBeenCalled()
  })

  it('acks and reports when `failed` itself throws', async () => {
    const defect = new Error('settle query failed')
    const registry = lazyRegistry(defineScan({
      tries: 1,
      handle: async () => { throw new Error('boom') },
      failed: async () => { throw defect },
    }))
    const logs: CfJobsLogEvent[] = []
    const observed: unknown[] = []
    const message = delivery(1)

    await runLightweightMessage({
      message,
      registry,
      createJobContext,
      onLog: event => logs.push(event),
      onObserverError: ({ cause }) => { observed.push(cause) },
    })

    expect(message.ack).toHaveBeenCalledOnce()
    expect(message.retry).not.toHaveBeenCalled()
    expect(observed).toEqual([defect])
    expect(logs).toContainEqual(expect.objectContaining({ stage: 'unexpected', cause: defect }))
  })
})

describe('a plain queue message uses the retry hooks of the durable path', () => {
  const batch = (message: ReturnType<typeof delivery>, queue = 'scans') => ({
    queue,
    messages: [message],
  })
  const repository = {} as never
  const store = {} as never

  it('classifies through createJobScope, so a transient failure does not spend a try', async () => {
    class Transient extends Error {}
    const failed = vi.fn(async () => {})
    let runs = 0
    const registry = lazyRegistry(defineScan({
      tries: 1,
      backoff: [60],
      handle: async () => {
        runs++
        throw new Error(runs < 3
          ? 'D1 DB is overloaded'
          : 'bad row')
      },
      failed,
    }))

    const outcome = await deliverUntilAcked(message => consumeQueueBatch({
      batch: batch(message),
      repository,
      store,
      registry,
      createJobContext,
      createJobScope: () => ({
        wrapDispatch: run => run().catch((error: unknown) => {
          throw error instanceof Error && error.message.includes('overloaded')
            ? new Transient(error.message, { cause: error })
            : error
        }),
      }),
      isPermanentFailure: ({ error, attempts, maxAttempts }) => !(error instanceof Transient) && attempts >= (maxAttempts ?? Infinity),
      retryDelaySeconds: ({ error }) => error instanceof Transient
        ? 30
        : 0,
    }))

    expect(outcome).toEqual({
      deliveries: 3,
      delays: [30, 30],
    })
    expect(failed).toHaveBeenCalledOnce()
    expect(failed).toHaveBeenCalledWith({ scanId: 's1' }, expect.anything(), expect.objectContaining({ message: 'bad row' }))
  })

  it('gives the hooks a row view that carries the payload, the attempts and the effective backoff', async () => {
    const registry = lazyRegistry(defineScan({
      tries: 3,
      handle: async () => { throw new Error('boom') },
    }))
    const seen: unknown[] = []

    await consumeQueueBatch({
      batch: batch(delivery(2)),
      repository,
      store,
      registry,
      createJobContext,
      isPermanentFailure: ({ storedJob, attempts, maxAttempts }) => {
        seen.push({
          payload: JSON.parse(storedJob.payload),
          backoff: JSON.parse(storedJob.backoff!),
          jobType: storedJob.job_type,
          retryReasons: storedJob.retry_reasons,
          attempts,
          maxAttempts,
        })
        return false
      },
    })

    expect(seen).toEqual([
      {
        payload: { _task: 'perf/scan', scanId: 's1' },
        backoff: [10, 20, 40],
        jobType: 'perf/scan',
        retryReasons: null,
        attempts: 2,
        maxAttempts: 3,
      },
    ])
  })

  it('runs `failed` when the queue gives up before the job does', async () => {
    const failed = vi.fn(async () => {})
    const registry = lazyRegistry(defineScan({
      tries: 9,
      handle: async () => {},
      failed,
    }))
    const logs: CfJobsLogEvent[] = []
    const message = delivery(1)

    await consumeQueueBatch({
      batch: batch(message, 'scans-dlq'),
      repository,
      store,
      registry,
      createJobContext,
      onLog: event => logs.push(event),
    })

    expect(failed).toHaveBeenCalledWith({ scanId: 's1' }, expect.anything(), expect.objectContaining({ message: 'Exhausted retries (dead-letter queue)' }))
    expect(message.ack).toHaveBeenCalledOnce()
    expect(logs).toEqual([
      expect.objectContaining({ stage: 'dlq', taskName: 'perf/scan' }),
    ])
  })
})

describe('a plain queue message keeps its defects to itself', () => {
  const registryFor = (handle: () => Promise<void>, failed = vi.fn(async () => {})) => lazyRegistry(defineScan({ tries: 2, handle, failed }))

  it('takes the plain route in both consumers when its payload has a `jobId`', async () => {
    const failed = vi.fn(async () => {})
    const handle = vi.fn(async () => {})
    const registry = registryFor(handle, failed)
    const claimJob = vi.fn(async () => null)
    const noteDlqArrival = vi.fn(async () => ({ _tag: 'obsolete' }))
    const deliver = async (queue: string) => {
      const message = {
        ...delivery(1),
        body: { _task: 'perf/scan', scanId: 's1', jobId: 'order-7' },
      }
      await consumeQueueBatch({
        batch: {
          queue,
          messages: [message],
        },
        repository: { claimJob, noteDlqArrival } as never,
        store: {} as never,
        registry,
        createJobContext,
      })
      expect(message.ack).toHaveBeenCalledOnce()
    }

    await deliver('scans')
    expect(handle).toHaveBeenCalledOnce()
    await deliver('scans-dlq')

    expect(failed).toHaveBeenCalledOnce()
    expect(failed).toHaveBeenCalledWith({ scanId: 's1', jobId: 'order-7' }, expect.anything(), expect.anything())
    expect(claimJob).not.toHaveBeenCalled()
    expect(noteDlqArrival).not.toHaveBeenCalled()
  })

  it('does not read `backoff` for a run that succeeds, and survives one that throws', async () => {
    const defect = new Error('no delay for this attempt')
    const backoff = vi.fn((): number => {
      throw defect
    })
    const outcomes = [
      () => Promise.resolve(),
      () => Promise.reject(new Error('boom')),
    ]
    const handle = vi.fn(() => outcomes.shift()!())
    const registry = lazyRegistry(defineScan({ tries: 5, backoff, handle }))
    const logs: CfJobsLogEvent[] = []
    const run = async (attempts: number) => {
      const message = delivery(attempts)
      await runLightweightMessage({
        message,
        registry,
        createJobContext,
        onLog: event => logs.push(event),
      })
      return message
    }

    expect((await run(1)).ack).toHaveBeenCalledOnce()
    expect(backoff).not.toHaveBeenCalled()

    expect((await run(2)).retry).toHaveBeenCalledWith({ delaySeconds: 20 })
    expect(logs).toContainEqual(expect.objectContaining({ stage: 'unexpected', cause: defect }))
  })

  it.each([
    {
      hook: 'createJobScope',
      options: {
        createJobScope: () => { throw new Error('scope defect') },
      },
    },
    {
      hook: 'isPermanentFailure',
      options: {
        isPermanentFailure: () => { throw new Error('policy defect') },
      },
    },
    {
      hook: 'retryDelaySeconds',
      options: {
        retryDelaySeconds: () => { throw new Error('delay defect') },
      },
    },
  ])('retries its message and runs the next one when $hook throws', async ({ options }) => {
    const handle = vi.fn(() => Promise.reject(new Error('boom')))
    const registry = registryFor(handle)
    const messages = [
      delivery(1),
      {
        ...delivery(1),
        id: 'm2',
      },
    ]

    await consumeQueueBatch({
      batch: { queue: 'scans', messages },
      repository: {} as never,
      store: {} as never,
      registry,
      createJobContext,
      onObserverError: () => {},
      ...options,
    })

    for (const message of messages) {
      expect(message.retry).toHaveBeenCalledOnce()
      expect(message.ack).not.toHaveBeenCalled()
    }
  })

  it('ends at `tries` with `failed` when createJobScope always throws', async () => {
    const failed = vi.fn(async () => {})
    const registry = registryFor(async () => {}, failed)

    const outcome = await deliverUntilAcked(message => runLightweightMessage({
      message,
      registry,
      createJobContext,
      createJobScope: () => { throw new Error('scope defect') },
    }))

    expect(outcome.deliveries).toBe(2)
    expect(failed).toHaveBeenCalledWith({ scanId: 's1' }, expect.anything(), expect.objectContaining({ message: 'scope defect' }))
  })
})

describe('registerQueueConsumer honours the job definition', () => {
  it('retries on the default delay when `backoff` throws', async () => {
    const defect = new Error('no delay for this attempt')
    const reported: unknown[] = []
    const message = delivery(2)
    await processRegisteredQueueBatch({
      batch: {
        queue: 'scans',
        messages: [message],
      },
      env: {},
    }, {
      registry: lazyRegistry(defineScan({
        tries: 5,
        backoff: () => { throw defect },
        handle: async () => { throw new Error('boom') },
      })),
      queues: { scans: 'QUEUE_SCANS' },
      onDispatchError: ({ error }) => { reported.push(error) },
      createContext: createJobContext,
    })

    expect(message.retry).toHaveBeenCalledWith({ delaySeconds: 20 })
    expect(reported).toContain(defect)
  })

  it('uses the declared backoff and ends at `tries` without a DLQ producer', async () => {
    const failed = vi.fn(async () => {})
    const registry = lazyRegistry(defineScan({
      tries: 3,
      backoff: [60, 600, 2700],
      handle: async () => { throw new Error('psi 500') },
      failed,
    }))

    const outcome = await deliverUntilAcked(message => processRegisteredQueueBatch({
      batch: {
        queue: 'scans',
        messages: [message],
      },
      env: {},
    }, {
      registry,
      queues: { scans: 'QUEUE_SCANS' },
      dedupCacheSize: 0,
      onDispatchError: () => {},
      createContext: createJobContext,
    }))

    expect(outcome).toEqual({
      deliveries: 3,
      delays: [60, 600],
    })
    expect(failed).toHaveBeenCalledOnce()
  })
})
