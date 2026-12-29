import type { D1DatabaseLike, D1PreparedStatementLike, JobContext, JobControlResult, JobDefinition, JobMetricsEvent } from '#cf-jobs/server'
import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it, vi } from 'vitest'
import { consumeQueueBatch, createDurableJobsRuntime, createParentJobBatch, defineJob, defineJobRegistry, parseDurableJobFailureEvidence, prepareDurableJob, recoverDurableJobs, runDurableJobBatchMessage, runLightweightMessage } from '#cf-jobs/server'

function prepare(name: string, payload: Record<string, unknown>) {
  return prepareDurableJob({
    name,
    payload,
    route: { queue: 'q', jobType: name },
  })
}

function createSqliteD1(): D1DatabaseLike & { _db: DatabaseSync } {
  const db = new DatabaseSync(':memory:')
  return {
    _db: db,
    async exec(query) { db.exec(query) },
    async batch(statements) {
      db.exec('BEGIN')
      const results: Array<{ success?: boolean, meta?: { changes?: number } }> = []
      try {
        for (const statement of statements)
          results.push(await statement.run())
        db.exec('COMMIT')
        return results
      }
      catch (error) {
        db.exec('ROLLBACK')
        throw error
      }
    },
    prepare<T = unknown>(query: string): D1PreparedStatementLike<T> {
      const stmt = db.prepare(query)
      let bound: unknown[] = []
      const api: D1PreparedStatementLike<T> = {
        bind(...values) {
          bound = values
          return api
        },
        async run() {
          // D1 returns RETURNING rows from `run()` and from `batch()`.
          if (stmt.columns().length > 0) {
            const rows = stmt.all(...(bound as never[])) as T[]
            return {
              success: true,
              meta: { changes: rows.length },
              results: rows,
            }
          }
          return {
            success: true,
            meta: {
              changes: Number(stmt.run(...(bound as never[])).changes),
            },
          }
        },
        async first<R = T>() { return (stmt.get(...(bound as never[])) ?? null) as R | null },
        async all<R = T>() {
          return {
            results: stmt.all(...(bound as never[])) as R[],
          }
        },
      }
      return api
    },
  }
}

// In-memory queue binding capturing send/sendBatch.
function createQueueBinding() {
  const messages: Array<{ jobId: string, queue: string }> = []
  return {
    messages,
    binding: {
      send: (m: { jobId: string, queue: string }) => { messages.push(m) },
      sendBatch: (batch: Array<{ body: { jobId: string, queue: string } } | { jobId: string, queue: string }>) => {
        messages.push(...batch.map(entry => 'body' in entry
          ? entry.body
          : entry))
      },
    },
  }
}

interface Handlers { [name: string]: (payload: Record<string, unknown>, ctx: JobContext<unknown, unknown, unknown>) => Promise<void> }

function createRegistry(handlers: Handlers) {
  // Only known names are defined/handled — an unknown name fails to dispatch
  // (handler + definition both undefined), which is the terminal-failure path
  // that actually writes a failed_jobs row + fires the onJobFailed hook.
  const def = (name: string): JobDefinition<string, unknown, string, unknown, unknown, unknown> | undefined =>
    name in handlers
      ? {
          name,
          queue: 'q',
          jobType: name,
          handle: handlers[name]!,
        }
      : undefined
  return {
    getHandler: (name: string) => handlers[name],
    getJobDefinition: (name: string) => def(name),
    // Only known tasks route — an unknown onFinish continuation then fails to
    // prepare, exercising the dispatchOnFinish error path.
    getJobRoute: (name: string) => (name in handlers
      ? { queue: 'q', jobType: name }
      : undefined),
  }
}

function ctxFactory(control: JobControlResult): JobContext<unknown, unknown, unknown> {
  return {
    env: {},
    db: {},
    log: undefined,
    jobId: 'x',
    batchId: null,
    attempt: 1,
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

async function setup(handlers: Handlers, extra: Record<string, unknown> = {}) {
  const d1 = createSqliteD1()
  const { messages, binding } = createQueueBinding()
  const runtime = createDurableJobsRuntime({
    db: d1,
    env: { Q: binding },
    registry: createRegistry(handlers),
    resolveQueueBinding: () => 'Q',
    createJobContext: ({ control }) => ctxFactory(control),
    ...extra,
  })
  await runtime.repository.migrate()
  return { d1, runtime, messages }
}

function rows(d1: ReturnType<typeof createSqliteD1>, table: string): number {
  return Number((d1._db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n)
}

function msg(jobId: string) {
  return {
    body: { jobId, queue: 'q' },
    attempts: 1,
    ack: vi.fn(),
    retry: vi.fn(),
  }
}

describe('createDurableJobsRuntime — batch happy path', () => {
  it.each([
    { persisted: 'interactive', expected: 'interactive', definitionOnly: false },
    { persisted: undefined, expected: 'q', definitionOnly: false },
    { persisted: 'interactive', expected: 'interactive', definitionOnly: true },
    { persisted: undefined, expected: 'q', definitionOnly: true },
  ])('sends a completed batch continuation to $expected, definitionOnly=$definitionOnly', async ({ persisted, expected, definitionOnly }) => {
    const interactive = createQueueBinding()
    const defaultQueue = createQueueBinding()
    const handlers = {
      work: async () => {},
      finish: async () => {},
    }
    const registry = createRegistry(handlers)
    const { d1, runtime } = await setup(handlers, {
      env: { Q: defaultQueue.binding, INTERACTIVE: interactive.binding },
      resolveQueueBinding: (queue: string) => queue === 'interactive'
        ? 'INTERACTIVE'
        : 'Q',
      registry: {
        ...registry,
        getJobDefinition: (name: string) => {
          const definition = registry.getJobDefinition(name)
          return name === 'finish' && definition
            ? { ...definition, jobType: 'finish-definition' }
            : definition
        },
        getJobRoute: definitionOnly
          ? undefined
          : (name: string) => name === 'finish'
              ? { queue: 'q', jobType: 'finish-handler' }
              : registry.getJobRoute(name),
      },
    })
    const { jobIds } = await runtime.createBatch({
      jobs: [await prepare('work', {})],
      onFinish: { name: 'finish', payload: {}, queue: persisted },
    })
    defaultQueue.messages.length = 0

    await runtime.consumeMessage(msg(jobIds[0]!))

    const selected = expected === 'interactive'
      ? interactive
      : defaultQueue
    const other = expected === 'interactive'
      ? defaultQueue
      : interactive
    expect(selected.messages).toEqual([
      expect.objectContaining({ queue: expected }),
    ])
    expect(other.messages).toEqual([])
    expect(d1._db.prepare('SELECT queue, job_type FROM jobs WHERE id = ?').get(selected.messages[0]!.jobId))
      .toEqual(expect.objectContaining({
        queue: expected,
        job_type: definitionOnly ? 'finish-definition' : 'finish-handler',
      }))
    d1._db.close()
  })

  it('consumes members, settles the batch, fires onFinish once, emits progress + metrics', async () => {
    const events: JobMetricsEvent[] = []
    const progress: Array<{ completed: number, total: number }> = []
    const { d1, runtime, messages } = await setup(
      {
        work: async () => {},
        finish: async () => {},
      },
      {
        metricsSink: {
          record: e => void events.push(e),
        },
        onBatchProgress: p => void progress.push(p as never),
      },
    )

    const { jobIds } = await runtime.createBatch({
      jobs: [await prepare('work', { n: 1 }), await prepare('work', { n: 2 })],
      onFinish: { name: 'finish', payload: {} },
    })
    expect(rows(d1, 'jobs')).toBe(2)
    expect(messages).toHaveLength(2) // both members dispatched

    const r1 = await runtime.consumeMessage(msg(jobIds[0]!))
    expect(r1.run.status).toBe('completed')
    expect(r1.settled?.batchComplete).toBe(false)

    const r2 = await runtime.consumeMessage(msg(jobIds[1]!))
    expect(r2.run.status).toBe('completed')
    expect(r2.settled?.batchComplete).toBe(true)
    expect(r2.settled?.onFinishDispatched).toBe(true)

    // onFinish enqueued the continuation durably: a new 'finish' row + a send
    expect(rows(d1, 'jobs')).toBe(3)
    expect(messages.some(m => m.queue === 'q' && jobIds.includes(m.jobId) === false)).toBe(true)

    expect(progress.map(p => p.completed)).toEqual([1, 2])
    expect(events).toHaveLength(2)
    expect(events.every(e => e.status === 'completed' && e.queue === 'q' && e.jobType === 'work')).toBe(true)
  })

  it('reports an isolated lifecycle observer defect', async () => {
    const sinkError = new Error('metrics unavailable')
    const observerErrors: Array<{ stage: string, cause: unknown }> = []
    const { runtime } = await setup(
      {
        work: async () => {},
      },
      {
        metricsSink: {
          record: () => { throw sinkError },
        },
        onObserverError: (input: { stage: string, cause: unknown }) => void observerErrors.push(input),
      },
    )
    const { jobIds } = await runtime.createBatch({
      jobs: [await prepare('work', {})],
    })

    const result = await runtime.consumeMessage(msg(jobIds[0]!))

    expect(result.run.status).toBe('completed')
    expect(observerErrors).toEqual([
      expect.objectContaining({ stage: 'completed', cause: sinkError }),
    ])
  })
})

describe('ctx.reportStats → metrics + job row (JOB_ANALYTICS parity)', () => {
  it('forwards reported execution stats to the metrics event and persists them', async () => {
    const events: JobMetricsEvent[] = []
    const { d1, runtime } = await setup(
      {
        crawl: async (_p, ctx) => {
          ctx.reportStats?.({ rowsFetched: 30, d1RowsRead: 12 })
          ctx.reportStats?.({ rowsFetched: 12, rowsInserted: 5, d1RowsWritten: 4 }) // accumulates
        },
        finish: async () => {},
      },
      {
        metricsSink: {
          record: e => void events.push(e),
        },
      },
    )
    const { jobIds } = await runtime.createBatch({
      jobs: [await prepare('crawl', {})],
      onFinish: { name: 'finish', payload: {} },
    })

    await runtime.consumeMessage(msg(jobIds[0]!))

    const e = events.find(x => x.status === 'completed')!
    expect(e).toMatchObject({
      stats: {
        rowsFetched: 42,
        rowsInserted: 5,
        d1RowsRead: 12,
        d1RowsWritten: 4,
      },
    })
    expect(typeof e.durationMs).toBe('number') // derived from the reservation
    const row = d1._db.prepare('SELECT rows_fetched, rows_inserted, d1_rows_read, d1_rows_written FROM jobs WHERE id = ?').get(jobIds[0]!) as Record<string, number>
    expect(row).toMatchObject({
      rows_fetched: 42,
      rows_inserted: 5,
      d1_rows_read: 12,
      d1_rows_written: 4,
    })
  })
})

describe('createDurableJobsRuntime — failed member', () => {
  it('settles a terminally-failed member, persists it, and records a failed metric', async () => {
    const events: JobMetricsEvent[] = []
    // 'ghost' has no handler/definition → dispatch-failed (terminal) → failJob.
    const { d1, runtime } = await setup(
      {
        work: async () => {},
        finish: async () => {},
      },
      {
        metricsSink: {
          record: e => void events.push(e),
        },
      },
    )

    const { jobIds } = await runtime.createBatch({
      jobs: [await prepare('work', {}), await prepare('ghost', {})],
      onFinish: { name: 'finish', payload: {} },
    })

    await runtime.consumeMessage(msg(jobIds[0]!))
    const r2 = await runtime.consumeMessage(msg(jobIds[1]!))

    expect(r2.run.status).toBe('dispatch-failed')
    expect(r2.settled?.batchComplete).toBe(true)
    expect(r2.settled?.progress?.failed).toBe(1)
    expect(rows(d1, 'failed_jobs')).toBe(1) // ghost moved to failed_jobs
    expect(events.map(e => e.status).sort()).toEqual(['completed', 'failed'])
  })
})

describe('runDurableJobMessage control handling (lifecycle fix)', () => {
  it('ctx.fail() persists to failed_jobs, settles, and records a failed metric', async () => {
    const events: JobMetricsEvent[] = []
    const { d1, runtime } = await setup(
      {
        stop: async (_p, ctx) => { await ctx.fail('deliberate') },
        finish: async () => {},
      },
      {
        metricsSink: {
          record: e => void events.push(e),
        },
      },
    )
    const { jobIds } = await runtime.createBatch({
      jobs: [await prepare('stop', {})],
      onFinish: { name: 'finish', payload: {} },
    })

    const r = await runtime.consumeMessage(msg(jobIds[0]!))
    expect(r.run.status).toBe('failed')
    expect(r.settled?.batchComplete).toBe(true)
    expect(rows(d1, 'failed_jobs')).toBe(1)
    expect(rows(d1, 'jobs')).toBe(1) // only the durably-enqueued onFinish 'finish' remains
    expect(events.map(e => e.status)).toEqual(['failed'])
  })

  it('ctx.release() redelivers the message (retry) instead of dropping it', async () => {
    const m = msg('will-be-set')
    const { d1, runtime } = await setup({
      flaky: async (_p, ctx) => {
        await ctx.release(7)
      },
    })
    const { jobIds } = await runtime.createBatch({
      jobs: [await prepare('flaky', {})],
      onFinish: { name: 'flaky', payload: {} },
    })
    m.body.jobId = jobIds[0]!

    const r = await runtime.consumeMessage(m)
    expect(r.run.status).toBe('released')
    expect(r.settled).toBeNull() // not terminal → batch not settled
    expect(m.retry).toHaveBeenCalledWith({ delaySeconds: 7 })
    expect(m.ack).not.toHaveBeenCalled()
    // released, not dropped: row survives with its reservation cleared
    const row = d1._db.prepare('SELECT reserved_at, completed_at, failed_at FROM jobs WHERE id = ?').get(jobIds[0]!) as { reserved_at: number | null, completed_at: number | null, failed_at: number | null }
    expect(row).toMatchObject({ reserved_at: null, completed_at: null, failed_at: null })
  })
})

describe('claim-error (backing store throws during claim)', () => {
  it('retries the message with backoff, leaves the row untouched, does not settle the batch', async () => {
    const { d1, runtime } = await setup({
      work: async () => {},
    }, { claimRetryDelaySeconds: 25 })
    const { jobIds } = await runtime.createBatch({
      jobs: [await prepare('work', {})],
    })
    // Backing store overloaded → the claim UPDATE throws before any handler runs.
    const overloaded = new Error('D1 DB is overloaded. Requests queued for too long.')
    runtime.repository.claimJob = async () => {
      throw overloaded
    }

    const m = msg(jobIds[0]!)
    const r = await runtime.consumeMessage(m)

    expect(r.run.status).toBe('claim-error')
    expect(r.settled).toBeNull() // non-terminal → batch not settled
    expect(m.retry).toHaveBeenCalledWith({ delaySeconds: 25 }) // shed load, don't fail the batch
    expect(m.ack).not.toHaveBeenCalled()
    // Row untouched: still claimable for the redelivery (the throw escaped before commit).
    const row = d1._db.prepare('SELECT reserved_at, completed_at, failed_at FROM jobs WHERE id = ?').get(jobIds[0]!) as { reserved_at: number | null, completed_at: number | null, failed_at: number | null }
    expect(row).toMatchObject({ reserved_at: null, completed_at: null, failed_at: null })
  })

  it('defaults the claim-retry backoff to 10s when unset', async () => {
    const { runtime } = await setup({
      work: async () => {},
    })
    const { jobIds } = await runtime.createBatch({
      jobs: [await prepare('work', {})],
    })
    runtime.repository.claimJob = async () => {
      throw new Error('D1 DB is overloaded')
    }

    const m = msg(jobIds[0]!)
    const r = await runtime.consumeMessage(m)

    expect(r.run.status).toBe('claim-error')
    expect(m.retry).toHaveBeenCalledWith({ delaySeconds: 10 })
  })
})

describe('reservation ownership', () => {
  it('does not complete or settle a job after another attempt has reclaimed it', async () => {
    let d1Ref: ReturnType<typeof createSqliteD1>
    const { d1, runtime } = await setup({
      race: async () => {
        d1Ref._db.prepare('UPDATE jobs SET reserved_at = reserved_at + 1, attempts = attempts + 1 WHERE completed_at IS NULL AND failed_at IS NULL').run()
      },
      finish: async () => {},
    })
    d1Ref = d1
    const { jobIds } = await runtime.createBatch({
      jobs: [await prepare('race', {})],
      onFinish: { name: 'finish', payload: {} },
    })
    const m = msg(jobIds[0]!)

    const result = await runtime.consumeMessage(m)

    expect(result.run.status).toBe('in-flight')
    expect(result.settled).toBeNull()
    expect(m.ack).toHaveBeenCalled()
    expect(m.retry).not.toHaveBeenCalled()
    const job = d1._db.prepare('SELECT completed_at, failed_at, attempts FROM jobs WHERE id = ?').get(jobIds[0]!) as { completed_at: number | null, failed_at: number | null, attempts: number }
    expect(job).toMatchObject({ completed_at: null, failed_at: null, attempts: 2 })
    const batch = d1._db.prepare('SELECT pending_jobs, finished_at FROM job_batches').get() as { pending_jobs: number, finished_at: number | null }
    expect(batch).toEqual({ pending_jobs: 1, finished_at: null })
  })
})

describe('maxAttempts (Laravel worker model)', () => {
  it('retries a throwing job below the attempt cap (released, batch not settled)', async () => {
    const { runtime } = await setup({
      boom: async () => {
        throw new Error('transient')
      },
    })
    const { jobIds } = await runtime.createBatch({
      jobs: [await prepare('boom', {})],
      onFinish: { name: 'boom', payload: {} },
    })
    const m = msg(jobIds[0]!) // default max_attempts 3, attempts→1 after claim < 3
    const r = await runtime.consumeMessage(m)
    expect(r.run.status).toBe('errored')
    expect(r.settled).toBeNull()
    expect(m.retry).toHaveBeenCalled()
    expect(m.ack).not.toHaveBeenCalled()
  })

  it('fails (→ failed_jobs) + settles once attempts reach the cap', async () => {
    const { d1, runtime } = await setup({
      boom: async () => {
        throw new Error('persistent')
      },
      finish: async () => {},
    })
    const { jobIds } = await runtime.createBatch({
      jobs: [await prepare('boom', {})],
      onFinish: { name: 'finish', payload: {} },
    })
    d1._db.prepare('UPDATE jobs SET max_attempts = 1 WHERE id = ?').run(jobIds[0]!)
    const m = msg(jobIds[0]!)
    const r = await runtime.consumeMessage(m)
    expect(r.run.status).toBe('exhausted')
    expect(r.settled?.batchComplete).toBe(true)
    expect(rows(d1, 'failed_jobs')).toBe(1)
    expect(m.ack).toHaveBeenCalled()
    expect(m.retry).not.toHaveBeenCalled()
  })

  it('persists the defect stack to failed_jobs.exception, but reports only the headline to sinks', async () => {
    const events: Array<{ status: string, error?: string, cause?: unknown }> = []
    const thrown = new TypeError('Cannot assign to read only property \'name\'')
    const { d1, runtime } = await setup(
      {
        boom: async () => { throw thrown },
        finish: async () => {},
      },
      {
        metricsSink: {
          record: (e: { status: string, error?: string, cause?: unknown }) => void events.push(e),
        },
      },
    )
    const { jobIds } = await runtime.createBatch({
      jobs: [await prepare('boom', {})],
      onFinish: { name: 'finish', payload: {} },
    })
    d1._db.prepare('UPDATE jobs SET max_attempts = 1 WHERE id = ?').run(jobIds[0]!)
    await runtime.consumeMessage(msg(jobIds[0]!))

    // The failed_jobs row is the ONLY record of the defect once the message is acked.
    const { exception } = d1._db.prepare('SELECT exception FROM failed_jobs').get() as { exception: string }
    expect(exception).toContain('TypeError: Cannot assign to read only property')
    expect(exception).toContain('at ') // a real stack frame, not a bare message
    expect(exception.split('\n').length).toBeGreaterThan(1)

    // Telemetry sinks put this string in Sentry issue titles / realtime payloads —
    // a 4kB stack there would be noise, so they get the first line only.
    const failed = events.find(e => e.status === 'failed')
    expect(failed?.error).toBe('TypeError: Cannot assign to read only property \'name\'')
    expect(failed?.error).not.toContain('\n')

    // …while `cause` is the ORIGINAL throw, so an error-tracker sink can report it
    // directly (native stack + grouping) rather than rebuilding `new Error(message)`.
    expect(failed?.cause).toBe(thrown)
    expect(failed?.cause).toBeInstanceOf(TypeError)
  })
})

describe('consumeBatch', () => {
  it('routes a lightweight _task message and dedups redeliveries', async () => {
    const ran: number[] = []
    const dedup = new Set<string>()
    const d1 = createSqliteD1()
    const { binding } = createQueueBinding()
    const runtime = createDurableJobsRuntime({
      db: d1,
      env: { Q: binding },
      registry: createRegistry({
        light: async p => void ran.push(p.n as number),
      }),
      resolveQueueBinding: () => 'Q',
      createJobContext: ({ control }) => ctxFactory(control),
      dedup,
    })
    await runtime.repository.migrate()

    const m1 = {
      id: 'm1',
      body: { _task: 'light', n: 1 },
      attempts: 1,
      ack: vi.fn(),
      retry: vi.fn(),
    }
    await runtime.consumeBatch({
      queue: 'jobs',
      messages: [m1],
    })
    expect(ran).toEqual([1])
    expect(m1.ack).toHaveBeenCalled()

    // same message id redelivered → deduped (handler not run again)
    const m1b = {
      id: 'm1',
      body: { _task: 'light', n: 1 },
      attempts: 2,
      ack: vi.fn(),
      retry: vi.fn(),
    }
    await runtime.consumeBatch({
      queue: 'jobs',
      messages: [m1b],
    })
    expect(ran).toEqual([1])
    expect(m1b.ack).toHaveBeenCalled()
  })

  it('does not dedup a lightweight retry before the redelivery succeeds', async () => {
    const ran: number[] = []
    let calls = 0
    const dedup = new Set<string>()
    const d1 = createSqliteD1()
    const { binding } = createQueueBinding()
    const runtime = createDurableJobsRuntime({
      db: d1,
      env: { Q: binding },
      registry: createRegistry({
        light: async () => {
          calls++
          ran.push(calls)
          if (calls === 1)
            throw new Error('retry me')
        },
      }),
      resolveQueueBinding: () => 'Q',
      createJobContext: ({ control, job }) => ({
        ...ctxFactory(control),
        jobId: job.id,
        attempt: job.attempts,
      }),
      dedup,
    })
    await runtime.repository.migrate()

    const first = {
      id: 'same-id',
      body: { _task: 'light', n: 1 },
      attempts: 1,
      ack: vi.fn(),
      retry: vi.fn(),
    }
    await runtime.consumeBatch({
      queue: 'jobs',
      messages: [first],
    })
    expect(first.ack).not.toHaveBeenCalled()
    expect(first.retry).toHaveBeenCalled()

    const second = {
      id: 'same-id',
      body: { _task: 'light', n: 1 },
      attempts: 2,
      ack: vi.fn(),
      retry: vi.fn(),
    }
    await runtime.consumeBatch({
      queue: 'jobs',
      messages: [second],
    })

    expect(ran).toEqual([1, 2])
    expect(second.ack).toHaveBeenCalled()
    expect(second.retry).not.toHaveBeenCalled()
  })

  it('surfaces lightweight ctx.fail() as failed', async () => {
    const registry = createRegistry({
      light: async (_p, ctx) => {
        await ctx.fail('bad')
      },
    })
    const message = {
      id: 'm-fail',
      body: { _task: 'light' },
      attempts: 1,
      ack: vi.fn(),
      retry: vi.fn(),
    }
    const result = await runLightweightMessage({
      message,
      registry,
      createJobContext: ({ control }) => ctxFactory(control),
    })

    expect(result.status).toBe('failed')
    expect(message.ack).toHaveBeenCalled()
    expect(message.retry).not.toHaveBeenCalled()
  })

  it('writes the trace marker through the durable runtime, not just the queue consumer', async () => {
    // 0.0.6 wired `traceMarker` into ONE of four dispatch call sites. Every
    // application using `createDurableJobsRuntime` — the documented entry point —
    // got the option and no marker. This is that path.
    const lines: string[] = []
    const log = vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => void lines.push(a.join(' ')))
    const registry = createRegistry({
      light: async () => {},
    })
    const message = {
      id: 'm-marker',
      body: { _task: 'light' },
      attempts: 1,
      ack: vi.fn(),
      retry: vi.fn(),
    }

    await runLightweightMessage({
      message,
      registry,
      createJobContext: ({ control }) => ctxFactory(control),
      traceMarker: true,
    })

    expect(lines).toContain('cfjob:light')
    log.mockRestore()
  })

  it('settles a durable member off a DLQ batch so it cannot hang', async () => {
    const { d1, runtime } = await setup({
      work: async () => {},
      finish: async () => {},
    })
    const { jobIds } = await runtime.createBatch({
      jobs: [await prepare('work', {}), await prepare('work', {})],
      onFinish: { name: 'finish', payload: {} },
    })
    // first member completes normally; second lands in the DLQ
    await runtime.consumeBatch({
      queue: 'jobs',
      messages: [
        msg(jobIds[0]!),
      ],
    })
    const dlqMsg = {
      body: { jobId: jobIds[1]! },
      attempts: 5,
      ack: vi.fn(),
      retry: vi.fn(),
    }
    await runtime.consumeBatch({
      queue: 'jobs-dlq',
      messages: [dlqMsg],
    })

    expect(dlqMsg.ack).toHaveBeenCalled()
    // both members settled → batch finished → onFinish enqueued 'finish' durably
    const batch = d1._db.prepare('SELECT pending_jobs, finished_at FROM job_batches').get() as { pending_jobs: number, finished_at: number | null }
    expect(batch.pending_jobs).toBe(0)
    expect(batch.finished_at).toBeTypeOf('number')
    // DLQ'd member moved to failed_jobs (Laravel exhausted→failed); jobs holds the
    // completed member0 + the durably-enqueued 'finish'.
    expect(rows(d1, 'failed_jobs')).toBe(1)
    expect(rows(d1, 'jobs')).toBe(2)
  })
})

describe('runtime.prune', () => {
  it('prunes completed rows past their cutoff', async () => {
    const { d1, runtime } = await setup({
      work: async () => {},
    })
    const rec = await prepare('work', {})
    await runtime.repository.insertJob(rec)
    d1._db.prepare('UPDATE jobs SET completed_at = ? WHERE id = ?').run(Math.floor(Date.now() / 1000) - 100_000, rec.id)

    const result = await runtime.prune({
      completedBefore: Math.floor(Date.now() / 1000),
    })
    expect(result.completedJobs).toBe(1)
    expect(rows(d1, 'jobs')).toBe(0)
  })

  // Codex review (Area 4): independent cutoffs must not violate the FK.
  it('keeps a finished batch while a member job still references it (FK-safe)', async () => {
    const now = Math.floor(Date.now() / 1000)
    const old = now - 100_000
    const { d1, runtime } = await setup({
      work: async () => {},
    })
    await runtime.store.insertBatch({ id: 'b1', totalJobs: 1, pendingJobs: 0 })
    d1._db.prepare('UPDATE job_batches SET finished_at = ? WHERE id = ?').run(old, 'b1')
    const rec = await prepare('work', {})
    await runtime.repository.insertJob(rec)
    d1._db.prepare('UPDATE jobs SET batch_id = ?, completed_at = ? WHERE id = ?').run('b1', old, rec.id)

    // batch retention shorter than completed-jobs retention → member lingers
    let r = await runtime.prune({ finishedBatchesBefore: now })
    expect(r.finishedBatches).toBe(0) // not pruned while the member references it
    expect(rows(d1, 'job_batches')).toBe(1)

    // once the member is pruned, the batch becomes prunable
    r = await runtime.prune({ completedBefore: now, finishedBatchesBefore: now })
    expect(r.completedJobs).toBe(1)
    expect(r.finishedBatches).toBe(1)
    expect(rows(d1, 'job_batches')).toBe(0)
  })
})

describe('consumeBatch DLQ idempotency (Codex review Area 2/3)', () => {
  it('records an in-flight DLQ arrival before acknowledging the message', async () => {
    const logs: Array<{ stage: string }> = []
    const { d1, runtime } = await setup({
      work: async () => {},
    }, {
      onLog: event => logs.push(event as never),
    })
    const job = await prepare('work', {})
    await runtime.repository.insertJob(job)
    expect(await runtime.repository.claimJob(job.id)).not.toBeNull()
    const message = {
      body: { jobId: job.id },
      attempts: 5,
      ack: vi.fn(),
      retry: vi.fn(),
    }

    await runtime.consumeBatch({
      queue: 'jobs-dlq',
      messages: [message],
    })

    expect(message.ack).toHaveBeenCalled()
    expect(message.retry).not.toHaveBeenCalled()
    const row = d1._db.prepare('SELECT retry_reasons FROM jobs WHERE id = ?').get(job.id) as { retry_reasons: string }
    expect(JSON.parse(row.retry_reasons)).toEqual([
      expect.objectContaining({
        _tag: 'dlq-arrival',
        messageAttempts: 5,
      }),
    ])
    expect(logs).toContainEqual(expect.objectContaining({ stage: 'dlq' }))
  })

  it('classifies a DLQ delivery for a completed row as obsolete', async () => {
    const logs: Array<{ stage: string }> = []
    const { runtime } = await setup({
      work: async () => {},
    }, {
      onLog: event => logs.push(event as never),
    })
    const job = await prepare('work', {})
    await runtime.repository.insertJob(job)
    await runtime.consumeMessage(msg(job.id))
    const message = {
      body: { jobId: job.id },
      attempts: 5,
      ack: vi.fn(),
      retry: vi.fn(),
    }

    await runtime.consumeBatch({
      queue: 'jobs-dlq',
      messages: [message],
    })

    expect(message.ack).toHaveBeenCalled()
    expect(logs).toContainEqual(expect.objectContaining({ stage: 'dlq-obsolete' }))
    expect(logs).not.toContainEqual(expect.objectContaining({ stage: 'dlq' }))
  })

  it('does not double-settle when a DLQ message is delivered twice', async () => {
    const { d1, runtime } = await setup({
      work: async () => {},
      finish: async () => {},
    })
    const { jobIds } = await runtime.createBatch({
      jobs: [await prepare('work', {}), await prepare('work', {})],
      onFinish: { name: 'finish', payload: {} },
    })
    await runtime.consumeBatch({
      queue: 'jobs',
      messages: [
        msg(jobIds[0]!),
      ],
    }) // member0 completes → pending 2→1

    const dlq = () => ({
      queue: 'jobs-dlq',
      messages: [
        {
          body: { jobId: jobIds[1]! },
          attempts: 5,
          ack: vi.fn(),
          retry: vi.fn(),
        },
      ],
    })
    await runtime.consumeBatch(dlq()) // first: claim+fail+settle → pending 1→0, onFinish fires
    await runtime.consumeBatch(dlq()) // duplicate: claim misses → MUST skip settle

    const batch = d1._db.prepare('SELECT pending_jobs FROM job_batches').get() as { pending_jobs: number }
    expect(batch.pending_jobs).toBe(0) // not -1
    // onFinish enqueued exactly once → exactly one 'finish' row (jobs: member0 + finish)
    expect(rows(d1, 'jobs')).toBe(2)
    expect(rows(d1, 'failed_jobs')).toBe(1)
  })

  it.each(['claim', 'note', 'fail', 'settle'] as const)('retries and reports a DLQ %s failure instead of acknowledging it', async (stage) => {
    const error = new Error(`${stage} unavailable`)
    const message = {
      body: { jobId: 'job_1' },
      attempts: 5,
      ack: vi.fn(),
      retry: vi.fn(),
    }
    const logs: Array<{ stage: string, error?: string, cause?: unknown }> = []
    const storedJob = { id: 'job_1' }

    await consumeQueueBatch({
      batch: {
        queue: 'jobs-dlq',
        messages: [message],
      },
      repository: {
        claimJob: stage === 'claim'
          ? async () => { throw error }
          : stage === 'note'
            ? async () => null
            : async () => storedJob,
        noteDlqArrival: stage === 'note'
          ? async () => { throw error }
          : async () => ({ _tag: 'recorded' }),
        failJob: stage === 'fail'
          ? async () => { throw error }
          : async () => {},
      } as never,
      store: {
        getJobBatchId: stage === 'settle'
          ? async () => { throw error }
          : async () => null,
      } as never,
      registry: {} as never,
      createJobContext: (() => ({})) as never,
      claimRetryDelaySeconds: 17,
      onLog: event => logs.push(event),
    })

    expect(message.ack).not.toHaveBeenCalled()
    expect(message.retry).toHaveBeenCalledWith({ delaySeconds: 17 })
    expect(logs).toContainEqual(expect.objectContaining({
      stage: 'dlq-failed',
      error: `${stage} unavailable`,
      cause: error,
    }))
  })
})

describe('every way a durable job ends runs `failed`', () => {
  type Failed = (payload: { siteId: string }, ctx: JobContext<unknown, unknown, unknown>, error: unknown) => Promise<void>

  async function setupFailing(failed: Failed, extra: Record<string, unknown> = {}) {
    const continuations: string[] = []
    const settled: Array<{ status: string, permanent: boolean }> = []
    const logs: Array<{ stage: string, error?: string, cause?: unknown }> = []
    const context = await setup({}, {
      registry: defineJobRegistry([
        defineJob({
          name: 'work',
          queue: 'q',
          input: {
            safeParse: (value: unknown) => typeof (value as { siteId?: unknown }).siteId === 'string'
              ? { success: true as const, data: value as { siteId: string } }
              : {
                  success: false as const,
                  error: new Error('siteId is required'),
                },
          },
          handle: async () => {},
          failed,
        }),
        defineJob({
          name: 'finish',
          queue: 'q',
          handle: async () => {},
        }),
      ]),
      createJobScope: () => ({
        onSettled: ({ status, permanent }: { status: string, permanent: boolean }) => { settled.push({ status, permanent }) },
      }),
      dispatchContinuations: ({ stage }: { stage: string }) => { continuations.push(stage) },
      onLog: (event: typeof logs[number]) => { logs.push(event) },
      onObserverError: () => {},
      ...extra,
    })
    const { jobIds } = await context.runtime.createBatch({
      jobs: [await prepare('work', { siteId: 's1' })],
      onFinish: { name: 'finish', payload: {} },
    })
    context.messages.length = 0
    const batch = () => context.d1._db.prepare('SELECT pending_jobs, failed_jobs FROM job_batches').get()
    return {
      ...context,
      jobId: jobIds[0]!,
      continuations,
      settled,
      logs,
      batch,
    }
  }

  it('runs it for a dead-lettered job, after the row is in failed_jobs', async () => {
    const seen: unknown[] = []
    const { d1, runtime, jobId, continuations, settled, logs, batch } = await setupFailing(async (payload, _ctx, error) => {
      seen.push({
        payload,
        error: (error as Error).message,
        failedRows: rows(d1, 'failed_jobs'),
      })
    })
    const message = msg(jobId)

    await runtime.consumeBatch({
      queue: 'q-dlq',
      messages: [message],
    })

    expect(seen).toEqual([
      {
        payload: { siteId: 's1' },
        error: 'Exhausted retries (dead-letter queue)',
        failedRows: 1,
      },
    ])
    expect(continuations).toEqual(['catch', 'finally'])
    expect(settled).toEqual([
      { status: 'exhausted', permanent: true },
    ])
    expect(batch()).toEqual({ pending_jobs: 0, failed_jobs: 1 })
    expect(logs.map(event => event.stage)).toEqual(['dlq'])
    expect(message.ack).toHaveBeenCalledOnce()
  })

  it('still settles and acks a dead-lettered job whose callback throws, and reports the defect', async () => {
    const defect = new Error('card update failed')
    const { runtime, jobId, logs, batch } = await setupFailing(async () => {
      throw defect
    })
    const message = msg(jobId)

    await runtime.consumeBatch({
      queue: 'q-dlq',
      messages: [message],
    })

    expect(batch()).toEqual({ pending_jobs: 0, failed_jobs: 1 })
    expect(message.ack).toHaveBeenCalledOnce()
    expect(logs).toContainEqual(expect.objectContaining({ stage: 'unexpected', cause: defect }))
  })

  it('reports a job whose payload no longer parses, because `failed` cannot run with it', async () => {
    const failed = vi.fn(async () => {})
    const { d1, runtime, jobId, logs } = await setupFailing(failed)
    d1._db.prepare('UPDATE jobs SET payload = ? WHERE id = ?').run(JSON.stringify({ _task: 'work' }), jobId)

    const result = await runtime.consumeMessage(msg(jobId))

    expect(result.run).toMatchObject({
      status: 'dispatch-failed',
      terminalFailureCause: expect.any(Error),
    })
    expect(failed).not.toHaveBeenCalled()
    expect(logs).toContainEqual(expect.objectContaining({
      stage: 'unexpected',
      error: expect.stringContaining('Invalid payload for task: work'),
    }))
  })

  it('fails a dead-lettered row when createJobScope throws, and reports the defect', async () => {
    const defect = new Error('scope defect')
    const failed = vi.fn(async () => {})
    const observed: unknown[] = []
    const { d1, runtime, jobId, batch } = await setupFailing(failed, {
      createJobScope: () => {
        throw defect
      },
      onObserverError: ({ cause }: { cause: unknown }) => { observed.push(cause) },
    })
    const message = msg(jobId)

    await runtime.consumeBatch({
      queue: 'q-dlq',
      messages: [message],
    })

    expect(rows(d1, 'failed_jobs')).toBe(1)
    expect(failed).toHaveBeenCalledOnce()
    expect(batch()).toEqual({ pending_jobs: 0, failed_jobs: 1 })
    expect(message.ack).toHaveBeenCalledOnce()
    expect(observed).toEqual([defect])
  })

  it('releases a claimed row and keeps the batch going when createJobScope throws', async () => {
    const { d1, runtime, jobId } = await setupFailing(async () => {}, {
      createJobScope: ({ id }: { id: string }) => {
        if (id === jobId)
          throw new Error('scope defect')
        return {}
      },
    })
    const sibling = await prepare('work', { siteId: 's2' })
    await runtime.enqueue(sibling)
    const first = msg(jobId)
    const second = msg(sibling.id)

    await runtime.consumeBatch({
      queue: 'q',
      messages: [first, second],
    })

    expect(first.retry).toHaveBeenCalledOnce()
    expect(second.ack).toHaveBeenCalledOnce()
    expect(d1._db.prepare('SELECT reserved_at, last_error FROM jobs WHERE id = ?').get(jobId)).toEqual({
      reserved_at: null,
      last_error: 'scope defect',
    })
  })

  it('runs it for a job whose isolate died on its last attempt, through the queue consumer', async () => {
    vi.useFakeTimers({
      toFake: ['Date'],
    })
    try {
      const failed = vi.fn(async () => {})
      const { d1, runtime, jobId, messages, continuations, batch } = await setupFailing(failed)
      const deliverAll = async () => {
        for (const body of messages.splice(0).filter(message => message.jobId === jobId)) {
          await runtime.consumeMessage({
            body,
            ack: vi.fn(),
            retry: vi.fn(),
          })
        }
      }
      await runtime.repository.claimJob(jobId)
      d1._db.prepare('UPDATE jobs SET max_attempts = 1 WHERE id = ?').run(jobId)

      vi.setSystemTime(Date.now() + 901_000)
      const reaped = await recoverDurableJobs(runtime.repository, runtime.publisher, { limit: 10 })
      expect(reaped.terminalizedJobs).toEqual([
        expect.objectContaining({ id: jobId, payload: '{"_task":"work","siteId":"s1"}' }),
      ])

      vi.setSystemTime(Date.now() + 901_000)
      await recoverDurableJobs(runtime.repository, runtime.publisher, { limit: 10 })
      await deliverAll()

      expect(failed).toHaveBeenCalledOnce()
      expect(failed).toHaveBeenCalledWith({ siteId: 's1' }, expect.anything(), expect.objectContaining({
        message: expect.stringContaining('exhausted retries'),
      }))
      expect(continuations).toEqual(['catch', 'finally'])
      expect(batch()).toEqual({ pending_jobs: 0, failed_jobs: 1 })

      vi.setSystemTime(Date.now() + 901_000)
      await recoverDurableJobs(runtime.repository, runtime.publisher, { limit: 10 })
      await deliverAll()
      expect(failed).toHaveBeenCalledOnce()
    }
    finally {
      vi.useRealTimers()
    }
  })
})

describe('gscdump-parity hooks', () => {
  it('wrapDispatch wraps the run; onSettled + then/finally continuations fire on success', async () => {
    const order: string[] = []
    const settled: Array<{ status: string, permanent: boolean, hasDuration: boolean }> = []
    const conts: string[] = []
    const { runtime } = await setup(
      {
        work: async () => { order.push('run') },
        finish: async () => {},
      },
      {
        createJobScope: () => ({
          wrapDispatch: async (run: () => Promise<unknown>) => {
            order.push('before')
            const r = await run()
            order.push('after')
            return r
          },
          onSettled: (s: { status: string, permanent: boolean, durationMs: number }) => { settled.push({ status: s.status, permanent: s.permanent, hasDuration: typeof s.durationMs === 'number' }) },
        }),
        dispatchContinuations: ({ stage }: { stage: string }) => { conts.push(stage) },
      },
    )
    const { jobIds } = await runtime.createBatch({
      jobs: [await prepare('work', {})],
      onFinish: { name: 'finish', payload: {} },
    })
    await runtime.consumeMessage(msg(jobIds[0]!))

    expect(order).toEqual(['before', 'run', 'after'])
    expect(settled).toEqual([
      { status: 'completed', permanent: false, hasDuration: true },
    ])
    expect(conts).toEqual(['then', 'finally'])
  })

  it('reports a failed continuation, still runs finally, then settles and acks', async () => {
    const stages: string[] = []
    const logs: Array<{ stage: string, error?: string }> = []
    const { d1, runtime } = await setup(
      {
        work: async () => {},
        finish: async () => {},
      },
      {
        dispatchContinuations: ({ stage }: { stage: string }) => {
          stages.push(stage)
          if (stage === 'then')
            throw new Error('continuation sink down')
        },
        onLog: (event: { stage: string, error?: string }) => logs.push(event),
      },
    )
    const { jobIds } = await runtime.createBatch({
      jobs: [await prepare('work', {})],
      onFinish: { name: 'finish', payload: {} },
    })
    const m = msg(jobIds[0]!)

    const result = await runtime.consumeMessage(m)

    expect(result.run.status).toBe('completed')
    expect(stages).toEqual(['then', 'finally'])
    expect(result.run).toMatchObject({
      continuationFailures: [
        {
          stage: 'then',
          cause: expect.any(Error),
        },
      ],
    })
    expect(logs).toContainEqual(expect.objectContaining({
      stage: 'continuation-failed',
      error: 'continuation sink down',
    }))
    expect(result.settled?.batchComplete).toBe(true)
    expect(m.ack).toHaveBeenCalled()
    expect(m.retry).not.toHaveBeenCalled()
    const batch = d1._db.prepare('SELECT pending_jobs, finished_at FROM job_batches').get() as { pending_jobs: number, finished_at: number | null }
    expect(batch.pending_jobs).toBe(0)
    expect(batch.finished_at).toBeTypeOf('number')
  })

  it('isPermanentFailure decides retry vs terminal; catch/finally continuations on terminal', async () => {
    const conts: string[] = []
    // transient errors are never permanent → always released for retry
    const { d1, runtime } = await setup(
      {
        boom: async () => { throw new Error('TRANSIENT: rate limited') },
      },
      {
        isPermanentFailure: ({ error }: { error: unknown }) => !/TRANSIENT/.test(String(error)),
        dispatchContinuations: ({ stage }: { stage: string }) => { conts.push(stage) },
      },
    )
    const { jobIds } = await runtime.createBatch({
      jobs: [await prepare('boom', {})],
      onFinish: { name: 'boom', payload: {} },
    })
    d1._db.prepare('UPDATE jobs SET max_attempts = 1 WHERE id = ?').run(jobIds[0]!) // at the cap

    const m = msg(jobIds[0]!)
    const r = await runtime.consumeMessage(m)
    expect(r.run.status).toBe('errored') // transient → retried, NOT exhausted, despite attempts >= max
    expect(m.retry).toHaveBeenCalled()
    expect(conts).toEqual([]) // no continuations on a retry
    expect(rows(d1, 'failed_jobs')).toBe(0)
  })

  it('maxBatchCpuMs defers remaining messages', async () => {
    const ran: string[] = []
    const { runtime } = await setup(
      {
        work: async () => { ran.push('x') },
      },
      { maxBatchCpuMs: -1, cpuGuardRetryDelaySeconds: 9 }, // budget already blown
    )
    const { jobIds } = await runtime.createBatch({
      jobs: [await prepare('work', {})],
      onFinish: { name: 'work', payload: {} },
    })
    const m = {
      body: { jobId: jobIds[0]! },
      attempts: 1,
      ack: vi.fn(),
      retry: vi.fn(),
    }
    await runtime.consumeBatch({
      queue: 'jobs',
      messages: [m],
    })

    expect(ran).toEqual([]) // never dispatched — deferred by the guard
    expect(m.retry).toHaveBeenCalledWith({ delaySeconds: 9 })
  })
})

describe('onFinish failure (Codex review Area 5)', () => {
  it('recovers a failed onFinish enqueue before finishing parent propagation', async () => {
    vi.useFakeTimers({
      toFake: ['Date'],
    })
    try {
      const logs: Array<{ stage: string }> = []
      const { d1, runtime, messages } = await setup({
        work: async () => {},
        finish: async () => {},
      }, {
        onLog: (e: { stage: string }) => logs.push(e),
      })
      const parentId = await createParentJobBatch({ store: runtime.store })
      const { jobIds } = await runtime.createBatch({
        jobs: [await prepare('work', {})],
        parentBatchId: parentId,
        onFinish: { name: 'finish', payload: {} },
      })
      const stageJob = runtime.repository.stageJob!.bind(runtime.repository)
      runtime.repository.stageJob = vi.fn().mockRejectedValueOnce(new Error('D1_ERROR: Network connection lost.')).mockImplementation(stageJob)
      await expect(runtime.consumeMessage(msg(jobIds[0]!))).rejects.toThrow('Network connection lost')
      expect(logs.some(l => l.stage === 'onfinish-failed')).toBe(true)
      messages.length = 0
      vi.setSystemTime(Date.now() + 901_000)
      await recoverDurableJobs(runtime.repository, runtime.publisher, { limit: 10 })
      expect(messages).toEqual([
        { jobId: jobIds[0]!, queue: 'q' },
      ])
      await runtime.consumeMessage({
        body: messages[0]!,
        ack: vi.fn(),
        retry: vi.fn(),
      })
      expect(d1._db.prepare('SELECT pending_jobs FROM job_batches WHERE id = ?').get(parentId)).toEqual({ pending_jobs: 0 })
      expect(d1._db.prepare('SELECT id FROM jobs WHERE job_type = ?').all('finish')).toHaveLength(1)
    }
    finally {
      vi.useRealTimers()
    }
  })
})

describe('createDurableJobsRuntime — overloaded lifecycle write', () => {
  // Sentry NUXTSEO-PRO-13R: the release write after a handler throw hit a D1
  // overload, the throw escaped `consumeBatch`, and the row stayed reserved.
  function overloadReleases(d1: ReturnType<typeof createSqliteD1>, failures: number) {
    const prepare = d1.prepare.bind(d1)
    let remaining = failures
    d1.prepare = (<T>(query: string) => {
      const statement = prepare<T>(query)
      if (!query.includes('last_error = COALESCE'))
        return statement
      const run = statement.run.bind(statement)
      statement.run = async () => {
        if (remaining > 0) {
          remaining--
          throw new Error('D1_ERROR: D1 DB is overloaded. Requests queued for too long.')
        }
        return await run()
      }
      return statement
    }) as typeof d1.prepare
  }

  it('retries the message past the reservation window and logs a deferred write', async () => {
    vi.useFakeTimers({
      toFake: ['Date'],
    })
    try {
      const handle = vi.fn(async () => {
        throw new Error('upstream 503')
      })
      const logs: Array<{ stage: string, write?: string, jobId?: string }> = []
      const { d1, runtime } = await setup({ flaky: handle }, {
        reclaimAfterSeconds: 900,
        lifecycleWriteRetry: {
          backoffMs: () => 0,
        },
        onLog: (event: { stage: string, write?: string, jobId?: string }) => logs.push(event),
      })
      const { jobIds } = await runtime.createBatch({
        jobs: [await prepare('flaky', {})],
      })
      overloadReleases(d1, 3)

      const first = msg(jobIds[0]!)
      await runtime.consumeBatch({
        queue: 'q',
        messages: [first],
      })

      expect(first.retry).toHaveBeenCalledWith({ delaySeconds: 900 })
      expect(first.ack).not.toHaveBeenCalled()
      expect(logs).toContainEqual(expect.objectContaining({ stage: 'write-deferred', write: 'release', jobId: jobIds[0] }))

      // The redelivery arrives after the window and runs the job again.
      vi.setSystemTime(Date.now() + 901_000)
      const second = msg(jobIds[0]!)
      await runtime.consumeBatch({
        queue: 'q',
        messages: [second],
      })

      expect(handle).toHaveBeenCalledTimes(2)
      const row = d1._db.prepare('SELECT reserved_at, attempts FROM jobs').get() as { reserved_at: number | null, attempts: number }
      expect(row).toEqual({ reserved_at: null, attempts: 2 })
    }
    finally {
      vi.useRealTimers()
    }
  })
})

describe('createDurableJobsRuntime — lost response on the final lifecycle write', () => {
  // Review finding on #201: the last write try commits, then D1 drops the
  // response. Deferring then stranded the batch settlement and continuations,
  // because the redelivery found the row already completed and only acked.
  const overloaded = () => new Error('D1_ERROR: D1 DB is overloaded. Requests queued for too long.')
  const lost = () => new Error('D1_ERROR: Network connection lost.')

  function faultD1(d1: ReturnType<typeof createSqliteD1>, faults: { complete: Array<'overload' | 'commit-then-lose'>, confirm: number }) {
    const prepare = d1.prepare.bind(d1)
    const batch = d1.batch!.bind(d1)
    const complete = [...faults.complete]
    let confirm = faults.confirm
    let inBatch = false
    const completeStatements = new WeakSet<D1PreparedStatementLike<unknown>>()
    d1.batch = async (statements) => {
      const isComplete = statements.some(statement => completeStatements.has(statement))
      const fault = isComplete
        ? complete.shift()
        : undefined
      if (fault === 'overload')
        throw overloaded()
      inBatch = true
      let result: Awaited<ReturnType<typeof batch>>
      try {
        result = await batch(statements)
      }
      finally {
        inBatch = false
      }
      if (fault === 'commit-then-lose')
        throw lost()
      return result
    }
    d1.prepare = (<T>(query: string) => {
      const statement = prepare<T>(query)
      if (query.includes('SET completed_at = unixepoch()')) {
        completeStatements.add(statement as D1PreparedStatementLike<unknown>)
        const run = statement.run.bind(statement)
        statement.run = async () => {
          if (inBatch)
            return await run()
          const fault = complete.shift()
          if (fault === 'overload')
            throw overloaded()
          const result = await run()
          if (fault === 'commit-then-lose')
            throw lost()
          return result
        }
      }
      if (query.includes('-- confirm lifecycle write')) {
        const first = statement.first.bind(statement)
        statement.first = (async () => {
          if (confirm > 0) {
            confirm--
            throw overloaded()
          }
          return await first()
        }) as typeof statement.first
      }
      return statement
    }) as typeof d1.prepare
  }

  async function setupBatch(
    confirmFailures: number,
    outcome: 'completed' | 'failed' = 'completed',
    completeFaults: Array<'overload' | 'commit-then-lose'> = ['overload', 'overload', 'commit-then-lose'],
  ) {
    const sent: Array<{ message: Record<string, unknown>, delaySeconds?: number }> = []
    const binding = {
      send: (message: Record<string, unknown>, opts?: { delaySeconds?: number }) => { sent.push({ message, delaySeconds: opts?.delaySeconds }) },
      sendBatch: (batch: Array<{ body: Record<string, unknown> } | Record<string, unknown>>) => {
        for (const entry of batch) {
          sent.push({
            message: ('body' in entry
              ? entry.body
              : entry) as Record<string, unknown>,
          })
        }
      },
    }
    const continuations: string[] = []
    const finished = vi.fn(async () => {})
    const onTerminalFailure = vi.fn(async () => {})
    const { d1, runtime } = await setup({
      work: async (_payload, ctx) => {
        if (outcome === 'failed')
          await ctx.fail('bad input')
      },
      finish: finished,
    }, {
      env: { Q: binding },
      reclaimAfterSeconds: 900,
      lifecycleWriteRetry: {
        backoffMs: () => 0,
      },
      dispatchContinuations: ({ stage }: { stage: string }) => { continuations.push(stage) },
      onTerminalFailure,
    })
    const { jobIds } = await runtime.createBatch({
      jobs: [await prepare('work', {})],
      onFinish: { name: 'finish', payload: {} },
    })
    sent.length = 0
    faultD1(d1, { complete: completeFaults, confirm: confirmFailures })
    if (outcome === 'failed') {
      const batch = d1.batch!.bind(d1)
      let lose = true
      d1.batch = async (statements) => {
        const result = await batch(statements)
        if (lose) {
          lose = false
          throw lost()
        }
        return result
      }
    }
    return {
      d1,
      runtime,
      jobId: jobIds[0]!,
      sent,
      continuations,
      onTerminalFailure,
    }
  }

  const pendingJobs = (d1: ReturnType<typeof createSqliteD1>) =>
    (d1._db.prepare('SELECT pending_jobs FROM job_batches').get() as { pending_jobs: number }).pending_jobs

  it('confirms the committed write and runs continuations and batch settlement once', async () => {
    const { d1, runtime, jobId, continuations } = await setupBatch(0)

    const first = msg(jobId)
    const result = await runtime.consumeMessage(first)
    // A duplicate delivery of the same message must not settle again.
    await runtime.consumeMessage(msg(jobId))

    expect(result.run.status).toBe('completed')
    expect(first.ack).toHaveBeenCalled()
    expect(continuations).toEqual(['then', 'finally'])
    expect(pendingJobs(d1)).toBe(0)
  })

  it('requeues the settlement when the confirming read fails, then settles once on redelivery', async () => {
    const { d1, runtime, jobId, sent, continuations } = await setupBatch(1)

    const first = msg(jobId)
    const result = await runtime.consumeMessage(first)

    expect(result.run.status).toBe('write-deferred')
    expect(first.ack).toHaveBeenCalled()
    expect(first.retry).not.toHaveBeenCalled()
    expect(continuations).toEqual([])
    expect(pendingJobs(d1)).toBe(1)
    expect(sent).toEqual([
      {
        message: {
          jobId,
          queue: 'q',
          settlement: { status: 'completed', attempts: 1 },
        },
        delaySeconds: 900,
      },
    ])

    // Cloudflare may deliver the settlement message twice.
    const settlement = () => ({
      body: sent[0]!.message as { jobId: string, queue: string },
      ack: vi.fn(),
      retry: vi.fn(),
    })
    const now = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 901_000)
    try {
      const redelivered = settlement()
      const recovered = await runtime.consumeMessage(redelivered)
      const duplicate = settlement()
      await runtime.consumeMessage(duplicate)

      expect(recovered.run.status).toBe('settlement-recovered')
      expect(redelivered.ack).toHaveBeenCalled()
      expect(duplicate.ack).toHaveBeenCalled()
      expect(continuations).toEqual(['then', 'finally'])
      expect(pendingJobs(d1)).toBe(0)
    }
    finally {
      now.mockRestore()
    }
  })

  it('records the lost attempt\'s settle on the reclaim when its complete write never landed', async () => {
    const { d1, runtime, jobId, sent, continuations } = await setupBatch(1, 'completed', ['overload', 'overload', 'overload'])

    expect((await runtime.consumeMessage(msg(jobId))).run.status).toBe('write-deferred')
    expect(sent[0]!.message).toMatchObject({
      settlement: { status: 'completed', attempts: 1 },
    })

    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 901_000)
    try {
      const marker = {
        ...msg(jobId),
        body: sent[0]!.message as { jobId: string, queue: string },
      }
      expect((await runtime.consumeMessage(marker)).run.status).toBe('completed')
    }
    finally {
      clock.mockRestore()
    }

    const row = d1._db.prepare('SELECT attempts, retry_reasons FROM jobs WHERE id = ?').get(jobId) as { attempts: number, retry_reasons: string }
    expect(row.attempts).toBe(2)
    expect(parseDurableJobFailureEvidence(row.retry_reasons)).toEqual([
      expect.objectContaining({ _tag: 'reclaimed', attempt: 2, previousSettlement: 'completed' }),
    ])
    expect(continuations).toEqual(['then', 'finally'])
  })

  it.each(['completed', 'failed'] as const)('recovers a $outcome settlement claim whose update commits but loses its response', async (outcome) => {
    const { d1, runtime, jobId, sent, continuations, onTerminalFailure } = await setupBatch(1, outcome)
    await runtime.consumeMessage(msg(jobId))
    const prepare = d1.prepare.bind(d1)
    let lose = true
    d1.prepare = (<T>(query: string) => {
      const statement = prepare<T>(query)
      if (query.includes('RETURNING *') && query.includes('UPDATE') && !query.includes('SET reserved_at')) {
        const first = statement.first.bind(statement)
        statement.first = (async () => {
          const result = await first()
          if (lose && result) {
            lose = false
            throw lost()
          }
          return result
        }) as typeof statement.first
      }
      return statement
    }) as typeof d1.prepare
    const marker = () => ({
      ...msg(jobId),
      body: sent[0]!.message as { jobId: string, queue: string },
    })
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 901_000)
    try {
      expect((await runtime.consumeMessage(marker())).run.status).toBe('claim-error')
      const early = marker()
      expect((await runtime.consumeMessage(early)).run.status).toBe('in-flight')
      expect(early.retry).toHaveBeenCalledWith({ delaySeconds: 900 })
      expect(early.ack).not.toHaveBeenCalled()
      expect(continuations).toEqual([])
      clock.mockReturnValue(Date.now() + 901_000)
      const retry = marker()
      expect((await runtime.consumeMessage(retry)).run.status).toBe('settlement-recovered')
      await runtime.consumeMessage(marker())
      expect(retry.ack).toHaveBeenCalledOnce()
      expect(continuations).toEqual([
        outcome === 'completed'
          ? 'then'
          : 'catch',
        'finally',
      ])
      expect(onTerminalFailure).toHaveBeenCalledTimes(outcome === 'failed'
        ? 1
        : 0)
      expect(pendingJobs(d1)).toBe(0)
    }
    finally {
      clock.mockRestore()
    }
  })

  it.each(['completed', 'failed'] as const)('recovers a $outcome settlement after an isolate stops with a live claim', async (outcome) => {
    const { d1, runtime, jobId, continuations, onTerminalFailure } = await setupBatch(1, outcome)
    await runtime.consumeMessage(msg(jobId))
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 901_000)
    try {
      // The isolate receives its claim, then stops before starting follow-up work.
      const claim = await runtime.repository.claimPendingSettlement!(jobId)
      expect(claim && 'job' in claim
        ? claim.job.id
        : null).toBe(jobId)
      clock.mockReturnValue(Date.now() + 901_000)
      expect((await runtime.consumeMessage(msg(jobId))).run.status).toBe('settlement-recovered')
      await runtime.consumeMessage(msg(jobId))
      expect(continuations).toEqual([
        outcome === 'completed'
          ? 'then'
          : 'catch',
        'finally',
      ])
      expect(onTerminalFailure).toHaveBeenCalledTimes(outcome === 'failed'
        ? 1
        : 0)
      expect(pendingJobs(d1)).toBe(0)
    }
    finally {
      clock.mockRestore()
    }
  })

  it.each([
    { failure: 'throw', outcome: 'completed' },
    { failure: 'false', outcome: 'completed' },
    { failure: 'throw', outcome: 'failed' },
    { failure: 'false', outcome: 'failed' },
  ] as const)('preserves $outcome settlement intent when publication returns $failure and continues the batch', async ({ failure, outcome }) => {
    const { d1, runtime, jobId, continuations, onTerminalFailure } = await setupBatch(1, outcome)
    const sibling = await prepare('work', {})
    await runtime.enqueue(sibling)
    const send = vi.spyOn(runtime.publisher, 'send').mockImplementationOnce(async () => {
      if (failure === 'throw')
        throw new Error('publisher unavailable')
      return false
    })
    const original = {
      ...msg(jobId),
      attempts: 1,
    }
    const next = {
      ...msg(sibling.id),
      attempts: 1,
    }
    await runtime.consumeBatch({
      queue: 'q',
      messages: [original, next],
    })
    expect(next.ack).toHaveBeenCalledOnce()
    expect(original.retry).toHaveBeenCalled()
    send.mockRestore()
    continuations.length = 0
    onTerminalFailure.mockClear()
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 901_000)
    try {
      expect((await runtime.consumeMessage(msg(jobId))).run.status).toBe('settlement-recovered')
      await runtime.consumeMessage(msg(jobId))
      expect(continuations).toEqual([
        outcome === 'completed'
          ? 'then'
          : 'catch',
        'finally',
      ])
      expect(onTerminalFailure).toHaveBeenCalledTimes(outcome === 'failed'
        ? 1
        : 0)
      expect(pendingJobs(d1)).toBe(0)
    }
    finally {
      clock.mockRestore()
    }
  })
})

describe('createDurableJobsRuntime — follow-up recovery through reconcile', () => {
  it('counts a DLQ member once after its settlement lease expires', async () => {
    vi.useFakeTimers({
      toFake: ['Date'],
    })
    try {
      const finished = vi.fn(async () => {})
      const { d1, runtime, messages } = await setup({
        work: async () => {},
        finish: finished,
      })
      const { batchId, jobIds } = await runtime.createBatch({
        jobs: [await prepare('work', {}), await prepare('work', {})],
        onFinish: { name: 'finish', payload: {} },
      })
      const message = msg(jobIds[0]!)
      await runtime.consumeBatch({
        queue: 'q-dlq',
        messages: [message],
      })
      expect(message.ack).toHaveBeenCalledOnce()
      messages.length = 0
      vi.setSystemTime(Date.now() + 901_000)
      await recoverDurableJobs(runtime.repository, runtime.publisher, { limit: 10 })
      for (const delivery of messages.filter(m => m.jobId === jobIds[0])) {
        await runtime.consumeMessage({
          body: delivery,
          ack: vi.fn(),
          retry: vi.fn(),
        })
      }
      expect(d1._db.prepare('SELECT pending_jobs, failed_jobs FROM job_batches WHERE id = ?').get(batchId))
        .toEqual({ pending_jobs: 1, failed_jobs: 1 })
      expect(d1._db.prepare('SELECT id FROM jobs WHERE job_type = ?').all('finish')).toEqual([])
      expect(finished).not.toHaveBeenCalled()
    }
    finally {
      vi.useRealTimers()
    }
  })

  it.each([
    { deferred: false, loseAt: 1 },
    { deferred: true, loseAt: 1 },
    { deferred: false, loseAt: 2 },
    { deferred: true, loseAt: 2 },
  ].flatMap(input => (['completed', 'failed'] as const).flatMap(outcome => [false, true].map(liveSibling => ({ ...input, outcome, liveSibling })))))('recovers $outcome settlement response $loseAt, deferred=$deferred, live sibling=$liveSibling', async ({ deferred, loseAt, outcome, liveSibling }) => {
    vi.useFakeTimers({
      toFake: ['Date'],
    })
    try {
      const dispatch = vi.fn(async (_input: { batch: { id: string } }) => {})
      const { d1, runtime, messages } = await setup({
        work: async (_payload, ctx) => {
          if (outcome === 'failed')
            await ctx.fail('bad input')
        },
      }, {
        dispatchOnFinish: dispatch,
        lifecycleWriteRetry: {
          retries: deferred ? 0 : 2,
          backoffMs: () => 0,
        },
      })
      const parentId = await createParentJobBatch({
        store: runtime.store,
        onFinish: { name: 'finish', payload: {} },
      })
      const { batchId, jobIds } = await runtime.createBatch({
        jobs: [await prepare('work', {})],
        parentBatchId: parentId,
        onFinish: { name: 'finish', payload: {} },
      })
      if (liveSibling) {
        await runtime.createBatch({
          jobs: [await prepare('work', {})],
          parentBatchId: parentId,
        })
      }
      const batch = d1.batch!.bind(d1)
      let decrements = 0
      d1.batch = async (statements) => {
        const result = await batch(statements)
        const decremented = result[0]?.results?.[0] as { pending_jobs?: number } | undefined
        if (decremented?.pending_jobs !== undefined && ++decrements === loseAt) {
          throw new Error('D1_ERROR: Network connection lost.')
        }
        return result
      }
      await runtime.consumeMessage(msg(jobIds[0]!))
      messages.length = 0
      vi.setSystemTime(Date.now() + 901_000)
      await recoverDurableJobs(runtime.repository, runtime.publisher, { limit: 10 })
      for (const delivery of messages.filter(message => message.jobId === jobIds[0])) {
        await runtime.consumeMessage({
          body: delivery,
          ack: vi.fn(),
          retry: vi.fn(),
        })
      }
      await runtime.consumeMessage(msg(jobIds[0]!))
      expect(d1._db.prepare('SELECT pending_jobs FROM job_batches WHERE id = ?').get(batchId)).toEqual({ pending_jobs: 0 })
      expect(d1._db.prepare('SELECT pending_jobs FROM job_batches WHERE id = ?').get(parentId)).toEqual({
        pending_jobs: liveSibling ? 1 : 0,
      })
      expect(dispatch.mock.calls.map(([input]) => input.batch.id)).toEqual(liveSibling
        ? [batchId]
        : [batchId, parentId])
      messages.length = 0
      vi.setSystemTime(Date.now() + 901_000)
      await recoverDurableJobs(runtime.repository, runtime.publisher, { limit: 10 })
      expect(messages.filter(message => message.jobId === jobIds[0])).toEqual([])
    }
    finally {
      vi.useRealTimers()
    }
  })

  // Option A for #201: the terminal write flags pending follow-up work in its
  // own row. The reconcile sweep re-sends rows still flagged after their lease.
  async function setupFollowUp(outcome: 'completed' | 'failed') {
    const sent: Array<{ jobId: string, queue: string }> = []
    const binding = {
      send: (message: { jobId: string, queue: string }) => { sent.push(message) },
      sendBatch: (batch: Array<{ body: { jobId: string, queue: string } } | { jobId: string, queue: string }>) => {
        for (const entry of batch) {
          sent.push('body' in entry
            ? entry.body
            : entry)
        }
      },
    }
    const continuations: string[] = []
    const onTerminalFailure = vi.fn(async () => {})
    const finish = vi.fn(async () => {})
    const { d1, runtime } = await setup({
      work: async (_payload, ctx) => {
        if (outcome === 'failed')
          await ctx.fail('bad input')
      },
      finish,
    }, {
      env: { Q: binding },
      reclaimAfterSeconds: 900,
      lifecycleWriteRetry: {
        backoffMs: () => 0,
      },
      dispatchContinuations: ({ stage }: { stage: string }) => { continuations.push(stage) },
      onTerminalFailure,
    })
    const { jobIds } = await runtime.createBatch({
      jobs: [await prepare('work', {})],
      onFinish: { name: 'finish', payload: {} },
    })
    sent.length = 0
    const reconcile = async () => {
      sent.length = 0
      await recoverDurableJobs(runtime.repository, runtime.publisher, { limit: 10 })
      return [...sent]
    }
    const deliver = async (body: { jobId: string, queue: string }) => {
      const message = {
        body,
        ack: vi.fn(),
        retry: vi.fn(),
      }
      const result = await runtime.consumeMessage(message)
      return { result, message }
    }
    const finishedBatches = () => Number((d1._db.prepare('SELECT COUNT(*) AS n FROM jobs WHERE job_type = \'finish\'').get() as { n: number }).n)
    const batch = () => d1._db.prepare('SELECT pending_jobs, failed_jobs FROM job_batches').get() as { pending_jobs: number, failed_jobs: number }
    return {
      d1,
      runtime,
      jobId: jobIds[0]!,
      continuations,
      onTerminalFailure,
      reconcile,
      deliver,
      finishedBatches,
      batch,
    }
  }

  function overloadFollowUpFlag(d1: ReturnType<typeof createSqliteD1>) {
    const prepare = d1.prepare.bind(d1)
    d1.prepare = (<T>(query: string) => {
      const statement = prepare<T>(query)
      if (query.includes('$._cfJobsSettlement.done\', json(\'true\')')) {
        statement.run = async () => {
          throw new Error('D1_ERROR: D1 DB is overloaded. Requests queued for too long.')
        }
      }
      return statement
    }) as typeof d1.prepare
    return () => {
      d1.prepare = prepare
    }
  }

  it.each(['completed', 'failed'] as const)('reruns %s follow-up once after the isolate dies past the terminal write, and a second rerun is a no-op', async (outcome) => {
    vi.useFakeTimers({
      toFake: ['Date'],
    })
    try {
      const { runtime, jobId, continuations, onTerminalFailure, reconcile, deliver, finishedBatches, batch } = await setupFollowUp(outcome)
      // The isolate claims and writes the terminal outcome, then dies.
      const claimed = (await runtime.repository.claimJob(jobId))!
      if (outcome === 'completed')
        await runtime.repository.completeJob(claimed)
      else
        await runtime.repository.failJob(claimed, 'bad input')

      // Inside the lease the sweep leaves the row alone.
      expect(await reconcile()).toEqual([])

      vi.setSystemTime(Date.now() + 901_000)
      const swept = await reconcile()
      expect(swept).toEqual([
        { jobId, queue: 'q' },
      ])
      const { result } = await deliver(swept[0]!)

      expect(result.run.status).toBe('settlement-recovered')
      expect(continuations).toEqual([
        outcome === 'completed'
          ? 'then'
          : 'catch',
        'finally',
      ])
      expect(onTerminalFailure).toHaveBeenCalledTimes(outcome === 'failed'
        ? 1
        : 0)
      expect(batch()).toEqual({
        pending_jobs: 0,
        failed_jobs: outcome === 'failed'
          ? 1
          : 0,
      })
      expect(finishedBatches()).toBe(1)

      // Second rerun: nothing is flagged, and a stray delivery changes nothing.
      vi.setSystemTime(Date.now() + 901_000)
      expect(await reconcile()).toEqual([])
      const stray = await deliver({ jobId, queue: 'q' })
      expect(stray.message.ack).toHaveBeenCalled()
      expect(continuations).toHaveLength(2)
      expect(onTerminalFailure).toHaveBeenCalledTimes(outcome === 'failed'
        ? 1
        : 0)
      expect(batch().pending_jobs).toBe(0)
      expect(finishedBatches()).toBe(1)
    }
    finally {
      vi.useRealTimers()
    }
  })

  it('replays completion after the done write fails without duplicating its durable continuation', async () => {
    vi.useFakeTimers({
      toFake: ['Date'],
    })
    try {
      const { d1, jobId, continuations, reconcile, deliver, finishedBatches, batch } = await setupFollowUp('completed')
      const restore = overloadFollowUpFlag(d1)
      const first = await deliver({ jobId, queue: 'q' })
      restore()

      // The decrement and continuation committed. Only flag finalization failed.
      expect(first.result.run.status).toBe('completed')
      expect(first.message.ack).toHaveBeenCalled()
      expect(batch().pending_jobs).toBe(0)
      expect(finishedBatches()).toBe(1)

      vi.setSystemTime(Date.now() + 901_000)
      const swept = await reconcile()
      expect(swept).toEqual([
        { jobId, queue: 'q' },
      ])
      await deliver(swept[0]!)

      // Continuations are at-least-once across the crash window; settlement is once.
      expect(continuations).toEqual(['then', 'finally', 'then', 'finally'])
      expect(batch().pending_jobs).toBe(0)
      expect(finishedBatches()).toBe(1)
      vi.setSystemTime(Date.now() + 901_000)
      expect(await reconcile()).toEqual([])
    }
    finally {
      vi.useRealTimers()
    }
  })
})

describe('createDurableJobsRuntime — settlement write-amplification fast paths', () => {
  function recordQueries(d1: ReturnType<typeof createSqliteD1>) {
    const executed: string[] = []
    const prepare = d1.prepare.bind(d1)
    d1.prepare = (<T>(query: string) => {
      const statement = prepare<T>(query)
      const run = statement.run.bind(statement)
      const first = statement.first.bind(statement)
      statement.run = async () => {
        executed.push(query)
        return await run()
      }
      statement.first = (async () => {
        executed.push(query)
        return await first()
      }) as typeof statement.first
      return statement
    }) as typeof d1.prepare
    return executed
  }

  it('completes a standalone job with 1 UPDATE jobs, 0 _cfJobsSettlement writes, and all observer hooks firing', async () => {
    const metrics: JobMetricsEvent[] = []
    const settledScopes: string[] = []
    const continuations: string[] = []
    const { d1, runtime } = await setup(
      {
        work: async () => {},
      },
      {
        metricsSink: {
          record: (e: JobMetricsEvent) => void metrics.push(e),
        },
        createJobScope: () => ({
          onSettled: (s: { status: string }) => { settledScopes.push(s.status) },
        }),
        dispatchContinuations: ({ stage }: { stage: string }) => { continuations.push(stage) },
      },
    )
    const job = await prepare('work', { n: 1 })
    await runtime.enqueue(job)

    const executed = recordQueries(d1)
    const m = msg(job.id)
    const result = await runtime.consumeMessage(m)

    expect(result.run.status).toBe('completed')
    expect(result.settled).toEqual({ batchComplete: false, onFinishDispatched: false })
    expect(m.ack).toHaveBeenCalledOnce()
    // 1 claim UPDATE + 1 completion UPDATE jobs; 0 settlement follow-up UPDATEs; 0 getJobBatchId reads.
    const jobUpdates = executed.filter(sql => /UPDATE\s+jobs\b/i.test(sql))
    expect(jobUpdates).toHaveLength(2)
    expect(jobUpdates[1]).not.toContain('_cfJobsSettlement')
    expect(executed.some(sql => sql.includes('_cfJobsSettlement'))).toBe(false)
    expect(executed.some(sql => sql.includes('SELECT batch_id FROM'))).toBe(false)

    const row = d1._db.prepare('SELECT payload, completed_at FROM jobs WHERE id = ?').get(job.id) as { payload: string, completed_at: number | null }
    expect(row.completed_at).toBeTypeOf('number')
    expect(JSON.parse(row.payload)).not.toHaveProperty('_cfJobsSettlement')

    // Non-durable observer hooks still fire identically.
    expect(metrics.map(e => e.status)).toEqual(['completed'])
    expect(settledScopes).toEqual(['completed'])
    expect(continuations).toEqual(['then', 'finally'])
  })

  it('skips _cfJobsSettlement for standalone jobs with only catch continuations, but keeps it for then/finally', async () => {
    const { d1, runtime } = await setup({
      work: async () => {},
      next: async () => {},
    })
    const catchOnly = await prepareDurableJob({
      name: 'work',
      payload: {},
      route: { queue: 'q', jobType: 'work' },
      continuations: {
        catch: [
          { name: 'next', payload: {} },
        ],
      },
    })
    const withThen = await prepareDurableJob({
      name: 'work',
      payload: {},
      route: { queue: 'q', jobType: 'work' },
      continuations: {
        then: [
          { name: 'next', payload: {} },
        ],
      },
    })
    await runtime.enqueue(catchOnly)
    await runtime.enqueue(withThen)

    const executed = recordQueries(d1)
    await runtime.consumeMessage(msg(catchOnly.id))
    expect(executed.some(sql => sql.includes('_cfJobsSettlement'))).toBe(false)
    expect(JSON.parse((d1._db.prepare('SELECT payload FROM jobs WHERE id = ?').get(catchOnly.id) as { payload: string }).payload))
      .not
      .toHaveProperty('_cfJobsSettlement')

    executed.length = 0
    await runtime.consumeMessage(msg(withThen.id))
    expect(executed.some(sql => sql.includes('$._cfJobsSettlement.done'))).toBe(true)
    const thenPayload = JSON.parse((d1._db.prepare('SELECT payload FROM jobs WHERE id = ?').get(withThen.id) as { payload: string }).payload) as { _cfJobsSettlement?: { done?: boolean } }
    expect(thenPayload._cfJobsSettlement?.done).toBe(true)
  })

  it('uses the atomic fast path for non-final batch members and durable settlement for the final member with parent propagation', async () => {
    const metrics: JobMetricsEvent[] = []
    const settledScopes: string[] = []
    const progress: Array<{ batchId: string, completed: number, total: number }> = []
    const onFinishCalls: string[] = []
    const { d1, runtime } = await setup(
      {
        work: async () => {},
        childFinish: async () => {},
        parentFinish: async () => {},
      },
      {
        metricsSink: {
          record: (e: JobMetricsEvent) => void metrics.push(e),
        },
        createJobScope: () => ({
          onSettled: (s: { status: string }) => { settledScopes.push(s.status) },
        }),
        onBatchProgress: (p: { batchId: string, completed: number, total: number }) => void progress.push(p),
        dispatchOnFinish: async ({ continuation }: { continuation: { name: string } }) => {
          onFinishCalls.push(continuation.name)
        },
      },
    )

    const parentId = await createParentJobBatch({
      store: runtime.store,
      name: 'parent',
      onFinish: { name: 'parentFinish', payload: {} },
    })
    const { batchId, jobIds } = await runtime.createBatch({
      jobs: [await prepare('work', { i: 1 }), await prepare('work', { i: 2 }), await prepare('work', { i: 3 })],
      parentBatchId: parentId,
      onFinish: { name: 'childFinish', payload: {} },
    })

    const executed = recordQueries(d1)

    // Jobs #1 and #2: non-final (pending_jobs 3->2, 2->1) take the atomic 2-statement fast path.
    for (const [idx, id] of [jobIds[0]!, jobIds[1]!].entries()) {
      executed.length = 0
      const r = await runtime.consumeMessage(msg(id))
      expect(r.run.status).toBe('completed')
      expect(r.settled?.batchComplete).toBe(false)
      expect(r.settled?.progress).toMatchObject({ batchId, completed: idx + 1, total: 3 })
      // Only claim + 1 completion UPDATE jobs + 1 batch decrement; 0 settlement save/done writes, 0 getJobBatchId reads.
      expect(executed.filter(sql => /UPDATE\s+jobs\b/i.test(sql))).toHaveLength(2)
      expect(executed.some(sql => sql.includes('$._cfJobsSettlement.batches'))).toBe(false)
      expect(executed.some(sql => sql.includes('$._cfJobsSettlement.done'))).toBe(false)
      expect(executed.some(sql => sql.includes('SELECT batch_id FROM'))).toBe(false)
      const payload = JSON.parse((d1._db.prepare('SELECT payload FROM jobs WHERE id = ?').get(id) as { payload: string }).payload)
      expect(payload).not.toHaveProperty('_cfJobsSettlement')
    }
    expect(onFinishCalls).toEqual([])
    expect(d1._db.prepare('SELECT pending_jobs, finished_at FROM job_batches WHERE id = ?').get(batchId)).toEqual({ pending_jobs: 1, finished_at: null })
    expect(d1._db.prepare('SELECT pending_jobs, finished_at FROM job_batches WHERE id = ?').get(parentId)).toEqual({ pending_jobs: 1, finished_at: null })

    // Job #3: final member (pending_jobs 1->0) uses durable settlement, fires child + parent onFinish once.
    executed.length = 0
    const r3 = await runtime.consumeMessage(msg(jobIds[2]!))
    expect(r3.run.status).toBe('completed')
    expect(r3.settled?.batchComplete).toBe(true)
    expect(r3.settled?.onFinishDispatched).toBe(true)
    expect(executed.some(sql => sql.includes('$._cfJobsSettlement.done'))).toBe(true)
    expect(executed.some(sql => sql.includes('SELECT batch_id FROM'))).toBe(false)

    const payload3 = JSON.parse((d1._db.prepare('SELECT payload FROM jobs WHERE id = ?').get(jobIds[2]!) as { payload: string }).payload) as { _cfJobsSettlement?: { done?: boolean } }
    expect(payload3._cfJobsSettlement?.done).toBe(true)
    expect(onFinishCalls).toEqual(['childFinish', 'parentFinish'])
    expect(d1._db.prepare('SELECT pending_jobs FROM job_batches WHERE id = ?').get(batchId)).toEqual({ pending_jobs: 0 })
    expect(d1._db.prepare('SELECT pending_jobs FROM job_batches WHERE id = ?').get(parentId)).toEqual({ pending_jobs: 0 })
    expect(progress.map(p => p.completed)).toEqual([1, 2, 3])
    expect(metrics.map(e => e.status)).toEqual(['completed', 'completed', 'completed'])
    expect(settledScopes).toEqual(['completed', 'completed', 'completed'])
  })

  it('rejects ownership loss on the non-final batch fast path without decrementing pending_jobs', async () => {
    let d1Ref: ReturnType<typeof createSqliteD1>
    const { d1, runtime } = await setup({
      race: async () => {
        // Simulate another worker reclaiming the row (and leaving sqlite changes() = 1 right before completion).
        d1Ref._db.prepare('UPDATE jobs SET reserved_at = reserved_at + 1, attempts = attempts + 1 WHERE completed_at IS NULL AND failed_at IS NULL').run()
      },
    })
    d1Ref = d1
    const { batchId, jobIds } = await runtime.createBatch({
      jobs: [await prepare('race', {}), await prepare('race', {}), await prepare('race', {})],
    })
    const m = msg(jobIds[0]!)
    const result = await runtime.consumeMessage(m)

    expect(result.run).toEqual({
      status: 'in-flight',
      inFlight: { _tag: 'obsolete-delivery' },
    })
    expect(result.settled).toBeNull()
    expect(m.ack).toHaveBeenCalledOnce()
    expect(d1._db.prepare('SELECT pending_jobs, finished_at FROM job_batches WHERE id = ?').get(batchId))
      .toEqual({ pending_jobs: 3, finished_at: null })
  })

  it('does not double-decrement when a non-final batch fast path commits and loses its response', async () => {
    const { d1, runtime } = await setup(
      {
        work: async () => {},
      },
      {
        lifecycleWriteRetry: {
          backoffMs: () => 0,
        },
      },
    )
    const { batchId, jobIds } = await runtime.createBatch({
      jobs: [await prepare('work', {}), await prepare('work', {}), await prepare('work', {})],
    })

    const batch = d1.batch!.bind(d1)
    let loseOnce = true
    d1.batch = async (statements) => {
      const result = await batch(statements)
      if (loseOnce) {
        loseOnce = false
        throw new Error('D1_ERROR: Network connection lost.')
      }
      return result
    }

    const r = await runtime.consumeMessage(msg(jobIds[0]!))
    expect(r.run.status).toBe('completed')
    // Fast-path decremented 3 -> 2 once; retry saw ownership miss + confirmed landed; no second decrement.
    expect(d1._db.prepare('SELECT pending_jobs, finished_at FROM job_batches WHERE id = ?').get(batchId))
      .toEqual({ pending_jobs: 2, finished_at: null })
  })

  it('keeps batch members with then/finally continuations on the durable settlement path', async () => {
    const { d1, runtime } = await setup({
      work: async () => {},
      after: async () => {},
    })
    const jobWithThen = await prepareDurableJob({
      name: 'work',
      payload: {},
      route: { queue: 'q', jobType: 'work' },
      continuations: {
        then: [
          { name: 'after', payload: {} },
        ],
      },
    })
    const { batchId, jobIds } = await runtime.createBatch({
      jobs: [jobWithThen, await prepare('work', {}), await prepare('work', {})],
    })

    await runtime.consumeMessage(msg(jobIds[0]!))
    const payload = JSON.parse((d1._db.prepare('SELECT payload FROM jobs WHERE id = ?').get(jobIds[0]!) as { payload: string }).payload) as { _cfJobsSettlement?: { done?: boolean } }
    expect(payload._cfJobsSettlement?.done).toBe(true)
    expect(d1._db.prepare('SELECT pending_jobs FROM job_batches WHERE id = ?').get(batchId)).toEqual({ pending_jobs: 2 })
  })

  it('keeps runDurableJobBatchMessage compatible with custom lifecycle mocks lacking completeJobForBatch', async () => {
    const completeJob = vi.fn(async () => {})
    const decrementPending = vi.fn(async () => ({
      id: 'b1',
      name: null,
      parentBatchId: null,
      totalJobs: 2,
      pendingJobs: 1,
      failedJobs: 0,
      onFinish: null,
      allowFailures: false,
      siteId: null,
      userId: null,
      finishedAt: null,
    }))
    const stored = {
      id: 'j1',
      queue: 'q',
      payload: { _task: 'work' },
      attempts: 1,
      batchId: 'b1',
    }
    const m = msg('j1')
    const result = await runDurableJobBatchMessage({
      message: m,
      lifecycle: {
        claimJob: vi.fn(async () => stored),
        completeJob,
        failJob: vi.fn(async () => {}),
      },
      store: {
        insertBatch: vi.fn(async () => {}),
        insertBatchWithJobs: vi.fn(async () => {}),
        decrementPending,
        getJobBatchId: vi.fn(async () => 'b1'),
      },
      registry: createRegistry({
        work: async () => {},
      }),
      toDispatchableJob: job => job,
      createJobContext: ({ control }) => ctxFactory(control),
    })

    expect(result.run.status).toBe('completed')
    expect(result.settled).toMatchObject({
      batchComplete: false,
      progress: { batchId: 'b1', completed: 1, total: 2 },
    })
    expect(completeJob).toHaveBeenCalledOnce()
    expect(decrementPending).toHaveBeenCalledWith('b1', { failed: false })
    expect(m.ack).toHaveBeenCalledOnce()
  })
})
