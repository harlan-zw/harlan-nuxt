import type { D1DatabaseLike, DurableJobContinuations, QueueJobMessage } from '#cf-jobs/server'
import type { createSqliteD1 } from './stubs/sqlite-d1'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createD1DurableBatchStore, createD1DurableJobRepository, createDurableJobsRuntime, createJobBatch, defineJob, defineJobRegistry, prepareDurableJob } from '#cf-jobs/server'
import reconcile from '../src/runtime/server/tasks/reconcile'

// The scheduled sweep ends a job whose isolate died on its last attempt. It has
// no queue message, so the task itself, or a consumer, must run `failed`.

const state = vi.hoisted(() => ({
  d1: undefined as unknown,
  registry: undefined as unknown,
  hasContext: true,
  sent: [] as Array<{ jobId: string, queue: string }>,
}))

vi.mock('@harlan-zw/nuxt-cloudflare/bindings', () => ({
  resolveCloudflareBindings: () => ({
    DB: state.d1,
    QUEUE_DEFAULT: {
      send: async (message: { jobId: string, queue: string }) => { state.sent.push(message) },
      sendBatch: async (messages: Array<{ body: { jobId: string, queue: string } }>) => { state.sent.push(...messages.map(message => message.body)) },
    },
  }),
}))
vi.mock('#cf-jobs/app', () => ({
  get jobRegistry() { return state.registry },
}))
vi.mock('#cf-jobs/reconcile-context', () => ({
  get createReconcileJobContext() {
    return state.hasContext
      ? () => ({})
      : undefined
  },
}))
vi.mock('#nuxt-cf-jobs/nitro', () => ({
  useRuntimeConfig: () => ({
    cfJobs: {
      queues: { default: 'QUEUE_DEFAULT' },
    },
  }),
}))

const failed = vi.fn(async () => {})
const finish = vi.fn(async () => {})
let d1: ReturnType<typeof createSqliteD1>

async function reapOneJob(continuations?: DurableJobContinuations) {
  const registry = defineJobRegistry([
    defineJob({
      name: 'work',
      queue: 'default',
      handle: async (_payload: { siteId: string }) => {},
      failed,
    }),
    defineJob({ name: 'finish', queue: 'default', handle: finish }),
  ])
  state.registry = registry
  const repository = createD1DurableJobRepository(d1)
  await repository.migrate()
  const job = await prepareDurableJob({
    name: 'work',
    payload: { siteId: 's1' },
    registry,
    continuations,
  })
  const publisher = {
    send: async () => true,
    sendBatch: async () => true,
  }
  await createJobBatch({
    store: createD1DurableBatchStore(d1),
    publisher,
    jobs: [job],
    onFinish: { name: 'finish', payload: {} },
  })
  await repository.claimJob(job.id)
  d1.db.prepare('UPDATE jobs SET max_attempts = 1 WHERE id = ?').run(job.id)
  vi.setSystemTime(Date.now() + 901_000)
  await reconcile.run({ payload: {}, context: {} })

  const stages: string[] = []
  const runtime = createDurableJobsRuntime({
    db: d1 as D1DatabaseLike,
    env: {},
    registry: registry as never,
    resolveQueueBinding: () => undefined,
    createJobContext: () => ({}) as never,
    dispatchContinuations: ({ stage }) => { stages.push(stage) },
  })
  /** One later sweep, then the consumer takes whatever it sent for this job. */
  const sweepAndConsume = async () => {
    state.sent.length = 0
    vi.setSystemTime(Date.now() + 901_000)
    await reconcile.run({ payload: {}, context: {} })
    const deliveries = state.sent.filter(message => message.jobId === job.id)
    for (const body of deliveries) {
      await runtime.consumeMessage({
        body: body as QueueJobMessage,
        ack: vi.fn(),
        retry: vi.fn(),
      })
    }
    return deliveries.length
  }
  const batch = () => d1.db.prepare('SELECT pending_jobs, failed_jobs FROM job_batches').get()
  const finishRows = () => d1.db.prepare(`SELECT id FROM jobs WHERE job_type = 'finish'`).all().length
  return {
    sweepAndConsume,
    batch,
    finishRows,
    stages,
  }
}

describe('follow-up for a job the sweep ends', () => {
  beforeEach(async () => {
    vi.useFakeTimers({
      toFake: ['Date'],
    })
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    failed.mockClear()
    state.sent.length = 0
    d1 = (await import('./stubs/sqlite-d1')).createSqliteD1()
    state.d1 = d1
    return () => {
      vi.useRealTimers()
      vi.restoreAllMocks()
    }
  })

  it('runs `failed` in the task when the app gives it a context, and a consumer does not repeat it', async () => {
    state.hasContext = true
    const { sweepAndConsume, batch, finishRows } = await reapOneJob()

    expect(failed).toHaveBeenCalledOnce()
    expect(batch()).toEqual({ pending_jobs: 0, failed_jobs: 1 })
    expect(await sweepAndConsume()).toBe(0)
    expect(failed).toHaveBeenCalledOnce()
    expect(finishRows()).toBe(1)
  })

  it('leaves the whole follow-up to a consumer when the job has `catch` or `finally` work', async () => {
    state.hasContext = true
    const { sweepAndConsume, batch, stages } = await reapOneJob({
      catch: [
        { name: 'finish', payload: {} },
      ],
    })

    expect(batch()).toEqual({ pending_jobs: 0, failed_jobs: 1 })
    expect(await sweepAndConsume()).toBe(1)
    expect(stages).toEqual(['catch', 'finally'])
    expect(failed).toHaveBeenCalledOnce()
    expect(await sweepAndConsume()).toBe(0)
    expect(failed).toHaveBeenCalledOnce()
  })

  it('settles the batch at once and leaves `failed` to a consumer when the app gives it no context', async () => {
    state.hasContext = false
    const { sweepAndConsume, batch, finishRows } = await reapOneJob()

    expect(failed).not.toHaveBeenCalled()
    expect(batch()).toEqual({ pending_jobs: 0, failed_jobs: 1 })

    expect(await sweepAndConsume()).toBe(1)
    expect(failed).toHaveBeenCalledOnce()
    expect(failed).toHaveBeenCalledWith({ siteId: 's1' }, expect.anything(), expect.objectContaining({
      message: expect.stringContaining('stale-reservation'),
    }))
    expect(batch()).toEqual({ pending_jobs: 0, failed_jobs: 1 })
    expect(finishRows()).toBe(1)
    expect(await sweepAndConsume()).toBe(0)
  })
})
