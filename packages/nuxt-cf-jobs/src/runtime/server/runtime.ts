import type { BatchProgress, CreateJobBatchOptions, CreateJobBatchResult, DurableBatchRecord, DurableBatchStore, SettleBatchMemberOptions, SettleBatchMemberResult } from './batch'
import type { CfJobsBroadcastOptions, CfJobsRuntimeBroadcastOptions } from './broadcast'
import type { D1DatabaseLike, D1DurableJobRecord, D1DurableJobRepository, D1DurableJobRepositoryOptions } from './d1'
import type { DurableJobLifecycleWrite } from './lifecycle-write'
import type { JobMetricsSink } from './metrics'
import type {
  DurableJobContinuation,
  DurableJobContinuationStage,
  DurableJobRecord,
  DurableJobScope,
  DurableJobSettlementFinish,
  DurableJobSettlementFinished,
  EnqueueDurableJobResult,
  PruneDurableJobsOptions,
  PruneDurableJobsResult,
  QueuePublisher,
  RunDurableJobMessageOptions,
  RunDurableJobMessageResult,
} from './outbox'
import type { JobFollowUpFailures } from './terminal'
import type { DispatchableJob, DispatchResult, JobDefinition, JobHandler, QueueBatch, QueueMessage } from './types'
import { createD1DurableBatchStore, createJobBatch, toBatchProgress } from './batch'
import { createCfJobsBroadcastBatchProgressHandler, createCfJobsBroadcastRepositoryHooks } from './broadcast'
import { createD1DurableJobRepository } from './d1'
import { dispatchRegisteredJob } from './dispatch'
import { describeCause, describeCauseWithStack, formatJobError, jobErrorToException } from './errors'
import { createMessageDedup } from './message-dedup'
import { metricsSinkToRepoHooks } from './metrics'
import { createQueuePublisher, enqueueDurableJob, prepareDurableJob, pruneDurableJobs, runDurableJobMessage } from './outbox'
import { resolveJobMaxAttempts } from './policy'
import { createJobFollowUp, DEAD_LETTER_EXCEPTION, isTerminalThrow, loadFullDefinition, openEndedJobFollowUp, openJobScope, resolveOwnRetryDelay, runJobFailed, settleDurableJobBatch, terminateDurableJob } from './terminal'

// ============================================
// Consumer loop: claim → run → settle → progress
// ============================================
//
// `runDurableJobMessage` (outbox) owns the per-message lifecycle (claim →
// dispatch → complete/fail/release/ack-retry). What every batch-aware consumer
// then hand-rolls on top — settle the member, fire `onFinish` on the winning
// settle, emit progress — lives here so it is written and tested ONCE. The
// app-level "wrap settleBatchMember and emit progress" boilerplate (and the
// dropped-`await` bugs it invites) disappears.

export interface RunDurableJobBatchMessageOptions<
  StoredJob,
  Job extends DispatchableJob,
  Message extends { jobId: string, queue: string } = { jobId: string, queue: string },
  Env = unknown,
  Db = unknown,
  Logger = unknown,
> extends RunDurableJobMessageOptions<StoredJob, Job, Message, Env, Db, Logger> {
  store: DurableBatchStore
  /** Run the winning settle's `onFinish`. Defaults to nothing. */
  dispatchOnFinish?: SettleBatchMemberOptions['dispatchOnFinish']
  /** Notified after each settle with the batch's progress (live UI / telemetry). */
  onBatchProgress?: (progress: BatchProgress) => void | Promise<void>
}

export interface RunDurableJobBatchMessageResult {
  run: RunDurableJobMessageResult
  settled: SettleBatchMemberResult | null
}

/**
 * Run one queue message through the full durable lifecycle, then settle its
 * batch. Only terminal outcomes (`completed` / `failed` / `dispatch-failed`)
 * settle — a `released`/`errored` message will re-run, so settling it would
 * double-count. The settle's progress is forwarded to `onBatchProgress`, always
 * awaited so `onFinish` has fired before this resolves.
 */
export async function runDurableJobBatchMessage<
  StoredJob,
  Job extends DispatchableJob,
  Message extends { jobId: string, queue: string } = { jobId: string, queue: string },
  Env = unknown,
  Db = unknown,
  Logger = unknown,
>(
  opts: RunDurableJobBatchMessageOptions<StoredJob, Job, Message, Env, Db, Logger>,
): Promise<RunDurableJobBatchMessageResult> {
  // Keep the queue delivery and settlement lease until batch work also finishes.
  let ack = false
  // The follow-up flag is cleared together with the batch decrement, after the run.
  let finish: ((settle?: DurableJobSettlementFinish) => Promise<DurableJobSettlementFinished>) | undefined
  let fastSettledBatch: DurableBatchRecord | null = null
  let knownBatchId: string | null | undefined
  const claimSettlement = opts.lifecycle.claimPendingSettlement
  const completeSettlement = opts.lifecycle.completePendingSettlement
  const completeForBatch = opts.lifecycle.completeJobForBatch
  const run = await runDurableJobMessage<StoredJob, Job, Message, Env, Db, Logger>({
    ...opts,
    toDispatchableJob: (storedJob) => {
      const dispatchable = opts.toDispatchableJob(storedJob)
      knownBatchId = dispatchable.batchId
      return dispatchable
    },
    message: {
      body: opts.message.body,
      attempts: opts.message.attempts,
      ack: () => { ack = true },
      retry: opts.message.retry.bind(opts.message),
    },
    lifecycle: {
      ...opts.lifecycle,
      ...(completeForBatch
        ? {
            completeJob: async (job, result) => {
              const outcome = await completeForBatch(job, result)
              if (outcome._tag === 'settled')
                fastSettledBatch = outcome.batch
              return undefined as never
            },
          }
        : {}),
      ...(claimSettlement
        ? {
            claimPendingSettlement: async (id, pending) => {
              const claim = await claimSettlement(id, pending)
              if (!claim || 'retryAfterSeconds' in claim)
                return claim
              return {
                ...claim,
                complete: async () => {
                  finish = claim.complete
                  return { batch: null }
                },
              }
            },
          }
        : {}),
      ...(completeSettlement
        ? {
            completePendingSettlement: async (job, status) => {
              if (fastSettledBatch)
                return { batch: null }
              finish = settle => completeSettlement(job, status, settle)
              return { batch: null }
            },
          }
        : {}),
    },
  })

  const terminal = run.status === 'completed' || run.status === 'failed' || run.status === 'dispatch-failed' || run.status === 'exhausted' || run.status === 'settlement-recovered'
  if (!terminal) {
    if (ack)
      opts.message.ack()
    return { run, settled: null }
  }

  if (fastSettledBatch) {
    const progress = toBatchProgress(fastSettledBatch)
    if (opts.onBatchProgress)
      await opts.onBatchProgress(progress)
    if (ack)
      opts.message.ack()
    return {
      run,
      settled: { batchComplete: false, onFinishDispatched: false, progress },
    }
  }

  const jobId = opts.getJobId?.(opts.message.body) ?? opts.message.body.jobId
  if (!jobId) {
    if (ack)
      opts.message.ack()
    return { run, settled: null }
  }

  if (knownBatchId === null && !finish) {
    if (ack)
      opts.message.ack()
    return {
      run,
      settled: { batchComplete: false, onFinishDispatched: false },
    }
  }

  const { settled, settlementDeferral } = await settleDurableJobBatch({
    ...opts,
    jobId,
    batchId: knownBatchId,
    finish,
    failed: run.status === 'settlement-recovered'
      ? run.settlement.status !== 'completed'
      : run.status !== 'completed',
  })
  if (ack)
    opts.message.ack()

  return {
    run: settlementDeferral
      ? { ...run, settlementDeferral } as RunDurableJobMessageResult
      : run,
    settled,
  }
}

// ============================================
// Lightweight (non-durable `_task`) message
// ============================================
//
// A `{ _task }` payload has no `jobs` row — it dispatches directly, deduped per
// isolate (durable messages are deduped by `claimJob`). The job's own `tries`,
// `backoff` and `failed` still apply, read from the same definition and through
// the same hooks as the durable path. Only the persistence is missing.

/**
 * Every stage the runtime reports through {@link CfJobsLogEvent}. A union, not
 * `string`: consumers switch on it to pick a log level / catalogued name, and a new
 * stage should break their switch rather than fall silently into a default branch.
 *
 * - `invalid_payload` — no `_task`, or no handler registered for it.
 * - `unexpected`      — a lightweight handler threw and the message is retried, or
 *   a job's `failed` callback did not complete.
 * - `failed`          — a lightweight job ended: `ctx.fail()`, or its last try threw.
 * - `dlq`             — a job exhausted its deliveries and was dead-lettered.
 * - `dlq-obsolete`    — a dead-letter delivery arrived after its row resolved.
 * - `dlq-failed`      — durable DLQ bookkeeping failed; the message was retried.
 * - `continuation-failed` — a terminal payload continuation failed to dispatch.
 * - `onfinish-failed` — a batch's `onFinish` continuation threw.
 * - `write-deferred`  — a durable lifecycle write stayed transient after its
 *   retries; the message retries later. Expected under D1 load: log it at warn.
 */
export type CfJobsLogStage
  = | 'invalid_payload'
    | 'unexpected'
    | 'failed'
    | 'dlq'
    | 'dlq-obsolete'
    | 'dlq-failed'
    | 'continuation-failed'
    | 'onfinish-failed'
    | 'write-deferred'

/**
 * Diagnostic entry from the consumer loop (never a throw). When the stage came from a
 * defect, `cause` is the original thrown value — report it directly rather than
 * rebuilding `new Error(error)` — and `stack` is its rendering (stack + `cause`
 * chain). `error` is always a single-line headline, safe for an issue title.
 */
export interface CfJobsLogEvent {
  stage: CfJobsLogStage
  queue?: string
  taskName?: string
  jobId?: string
  error?: string
  stack?: string
  cause?: unknown
  /** The lifecycle write behind a `write-deferred` event. */
  write?: DurableJobLifecycleWrite
}

export interface RunLightweightMessageOptions<Env = unknown, Db = unknown, Logger = unknown, Queue extends string = string>
  extends Pick<ConsumeQueueBatchOptions<Queue, Env, Db, Logger>, 'createJobScope' | 'isPermanentFailure' | 'retryDelaySeconds' | 'onTerminalFailure' | 'onObserverError'> {
  message: Pick<QueueMessage, 'id' | 'body' | 'attempts' | 'ack' | 'retry'>
  registry: DurableJobsRuntimeRegistry<Env, Db, Logger>
  createJobContext: ConsumerContextFactory<Env, Db, Logger>
  /** Per-isolate dedup of terminally-acked at-least-once redeliveries. Return true to drop. */
  isDuplicate?: (id: string | undefined) => boolean
  /** Mark an id as terminally handled. Retried/released messages must not be marked. */
  markDuplicate?: (id: string | undefined) => void
  /** Diagnostic sink for dropped/invalid messages (no throw). */
  onLog?: (event: CfJobsLogEvent) => void
  /** Write a `cfjob:<name>` trace marker before the handler runs. See `trace-marker.ts`. */
  traceMarker?: boolean
}

export type RunLightweightMessageResult
  = | { status: 'invalid' | 'duplicate' | 'dispatch-failed' | 'released' | 'failed' | 'completed' | 'errored' | 'exhausted' }

type LightweightDefinition<Env, Db, Logger> = JobDefinition<string, unknown, string, Env, Db, Logger>

function toLightweightJob(body: Record<string, unknown>, taskName: string, queue: string | undefined, attempts: number): DispatchableJob {
  return {
    id: `${taskName}:${typeof body.jobId === 'string'
      ? body.jobId
      : crypto.randomUUID()}`,
    queue: queue ?? '',
    payload: body,
    attempts,
    batchId: null,
    siteId: typeof body.siteId === 'string'
      ? body.siteId
      : null,
    userId: typeof body.userId === 'number'
      ? body.userId
      : null,
  }
}

/**
 * The row this message would have had. The consumer hooks take a `jobs` row, so
 * a plain message gives them the same facts. It has no stored history, so
 * `retry_reasons` is `null`. `backoff` is filled in once a run has thrown.
 */
function toLightweightRecord<Queue extends string, Env, Db, Logger>(
  job: DispatchableJob,
  taskName: string,
  definition: LightweightDefinition<Env, Db, Logger>,
): D1DurableJobRecord<Queue> {
  const tries = resolveJobMaxAttempts(definition)
  const nowSeconds = Math.floor(Date.now() / 1000)
  return {
    id: job.id,
    queue: job.queue as Queue,
    job_type: definition.jobType ?? taskName,
    batch_id: null,
    user_id: job.userId ?? null,
    site_id: job.siteId ?? null,
    partner_id: null,
    trace_id: null,
    unique_key: null,
    payload: JSON.stringify(job.payload),
    attempts: job.attempts,
    max_attempts: tries ?? Number.POSITIVE_INFINITY,
    backoff: null,
    reserved_at: nowSeconds,
    available_at: nowSeconds,
    created_at: nowSeconds,
    published_at: null,
    last_dispatched_at: null,
    dispatch_attempts: 0,
    last_dispatch_error: null,
    completed_at: null,
    failed_at: null,
    last_error: null,
    retry_reasons: null,
  }
}

type LightweightFollowUpOptions<Env, Db, Logger, Queue extends string>
  = Pick<RunLightweightMessageOptions<Env, Db, Logger, Queue>, 'registry' | 'createJobContext' | 'createJobScope' | 'onTerminalFailure' | 'onObserverError'>

/** The durable path's follow-up options, for a message whose `failed` input is its own body. */
function lightweightFollowUpOptions<Env, Db, Logger, Queue extends string>(
  opts: LightweightFollowUpOptions<Env, Db, Logger, Queue>,
  job: DispatchableJob,
): Pick<LightweightFollowUpOptions<Env, Db, Logger, Queue>, 'createJobScope' | 'onTerminalFailure' | 'onObserverError'> {
  return {
    createJobScope: opts.createJobScope,
    onObserverError: opts.onObserverError,
    onTerminalFailure: opts.onTerminalFailure ?? (({ error }) => runJobFailed({
      registry: opts.registry,
      envelope: job.payload,
      error,
      createContext: input => opts.createJobContext({ ...input, job, storedJob: job }),
    })),
  }
}

export async function runLightweightMessage<Env, Db, Logger, Queue extends string = string>(
  opts: RunLightweightMessageOptions<Env, Db, Logger, Queue>,
): Promise<RunLightweightMessageResult> {
  const { message, registry, createJobContext, traceMarker } = opts
  const body = (message.body ?? {}) as Record<string, unknown>
  const taskName = typeof body._task === 'string'
    ? body._task
    : ''
  const routing = taskName
    ? registry.getJobDefinition?.(taskName)
    : undefined
  if (!routing) {
    opts.onLog?.({
      stage: 'invalid_payload',
      taskName,
      error: taskName
        ? `No handler for task: ${taskName}`
        : 'No _task in payload',
    })
    opts.markDuplicate?.(message.id)
    message.ack()
    return { status: 'invalid' }
  }

  if (opts.isDuplicate?.(message.id)) {
    message.ack()
    return { status: 'duplicate' }
  }

  // A module that does not load fails again in the dispatch below, which reports it.
  const definition = await loadFullDefinition(registry, taskName).catch(() => undefined) ?? routing
  const job = toLightweightJob(body, taskName, routing.queue, message.attempts)
  const record = toLightweightRecord<Queue, Env, Db, Logger>(job, taskName, definition)
  const { scope, defect: scopeDefect } = openJobScope(opts.createJobScope, record)
  const followUp = createJobFollowUp(lightweightFollowUpOptions(opts, job), record, scope)
  const end = (failures: JobFollowUpFailures) => {
    reportFollowUpFailures(failures, opts.onLog, { taskName })
    opts.markDuplicate?.(message.id)
    message.ack()
  }

  const runOnce = (): Promise<DispatchResult> => dispatchRegisteredJob({
    registry,
    job,
    traceMarker,
    createContext: async ({ control }) => {
      const ctx = await createJobContext({
        job,
        storedJob: job,
        taskName,
        payload: job.payload,
        control,
      })
      return {
        ...ctx,
        async release(delaySeconds) {
          control.handled = true
          control.action = 'released'
          control.delaySeconds = delaySeconds
          await ctx.release(delaySeconds)
        },
        async fail(error) {
          control.handled = true
          control.action = 'failed'
          control.error = error
          await ctx.fail(error)
        },
      }
    },
  })
  const run = await Promise.resolve()
    .then(() => {
      if (scopeDefect)
        throw scopeDefect.cause
      return scope?.wrapDispatch
        ? scope.wrapDispatch(runOnce)
        : runOnce()
    })
    .then(dispatch => ({ dispatch }), (error: unknown) => ({ error }))

  if ('error' in run) {
    const { error } = run
    const delays = Array.from({
      length: Math.max(resolveJobMaxAttempts(definition) ?? 0, message.attempts, 1),
    }, (_, index) => resolveOwnRetryDelay(definition as Parameters<typeof resolveOwnRetryDelay>[0], index + 1))
    record.backoff = JSON.stringify(delays.map(delay => delay.delaySeconds))
    const backoffDefect = delays.find(delay => delay.defect)?.defect
    if (backoffDefect) {
      opts.onLog?.({
        stage: 'unexpected',
        taskName,
        error: `\`backoff\` failed, so the default delay applies: ${describeCause(backoffDefect.cause)}`,
        stack: describeCauseWithStack(backoffDefect.cause),
        cause: backoffDefect.cause,
      })
    }
    const event = {
      taskName,
      error: describeCause(error),
      stack: describeCauseWithStack(error),
      cause: error,
    }
    if (isTerminalThrow(opts.isPermanentFailure, {
      error,
      storedJob: record,
      attempts: message.attempts,
      maxAttempts: resolveJobMaxAttempts(definition),
    })) {
      opts.onLog?.({ stage: 'failed', ...event })
      end(await followUp.afterFailure({ status: 'exhausted', error }))
      return { status: 'exhausted' }
    }
    const delaySeconds = typeof opts.retryDelaySeconds === 'function'
      ? opts.retryDelaySeconds({ error, job: record })
      : opts.retryDelaySeconds ?? delays[Math.max(message.attempts, 1) - 1]!.delaySeconds
    opts.onLog?.({ stage: 'unexpected', ...event })
    await followUp.observeRetry('errored', error)
    message.retry({ delaySeconds })
    return { status: 'errored' }
  }

  const { dispatch } = run
  if (!dispatch.success) {
    opts.onLog?.({
      stage: 'invalid_payload',
      taskName,
      error: dispatch.error
        ? formatJobError(dispatch.error)
        : 'invalid payload',
    })
    end(await followUp.afterFailure({
      status: 'dispatch-failed',
      error: dispatch.error
        ? jobErrorToException(dispatch.error)
        : new Error('Job dispatch failed'),
      observed: { error: dispatch.error },
    }))
    return { status: 'dispatch-failed' }
  }
  if (dispatch.control?.action === 'released') {
    await followUp.observeRetry('released', dispatch.control.error)
    message.retry({ delaySeconds: dispatch.control.delaySeconds ?? 0 })
    return { status: 'released' }
  }
  if (dispatch.control?.action === 'failed') {
    opts.onLog?.({ stage: 'failed', taskName, error: dispatch.control.error })
    end(await followUp.afterFailure({
      status: 'failed',
      error: new Error(dispatch.control.error ?? 'Job failed via ctx.fail()'),
      observed: { error: dispatch.control.error },
    }))
    return { status: 'failed' }
  }
  end(await followUp.afterCompletion())
  return { status: 'completed' }
}

// ============================================
// Full queue-batch consumer (DLQ + durable + lightweight)
// ============================================

export interface ConsumeQueueBatchOptions<Queue extends string, Env, Db, Logger> {
  batch: QueueBatch
  repository: D1DurableJobRepository<Queue>
  store: DurableBatchStore
  registry: DurableJobsRuntimeRegistry<Env, Db, Logger>
  createJobContext: ConsumerContextFactory<Env, Db, Logger>
  dispatchOnFinish?: SettleBatchMemberOptions['dispatchOnFinish']
  onBatchProgress?: (progress: BatchProgress) => void | Promise<void>
  retryDelaySeconds?: RunDurableJobMessageOptions<unknown, DispatchableJob>['retryDelaySeconds']
  claimRetryDelaySeconds?: RunDurableJobMessageOptions<unknown, DispatchableJob>['claimRetryDelaySeconds']
  inFlightRetryDelaySeconds?: RunDurableJobMessageOptions<unknown, DispatchableJob>['inFlightRetryDelaySeconds']
  maxInFlightRetries?: RunDurableJobMessageOptions<unknown, DispatchableJob>['maxInFlightRetries']
  isTransientError?: RunDurableJobMessageOptions<unknown, DispatchableJob>['isTransientError']
  lifecycleWriteRetry?: RunDurableJobMessageOptions<unknown, DispatchableJob>['lifecycleWriteRetry']
  requeueSettlement?: RunDurableJobMessageOptions<unknown, DispatchableJob>['requeueSettlement']
  completeResult?: RunDurableJobMessageOptions<D1DurableJobRecord<Queue>, DispatchableJob, { jobId: string, queue: string }, Env, Db, Logger>['completeResult']
  /** Defaults to a `-dlq` suffix check. */
  isDlqQueue?: (queue: string) => boolean
  isDuplicate?: (id: string | undefined) => boolean
  markDuplicate?: (id: string | undefined) => void
  onLog?: (event: CfJobsLogEvent) => void
  /**
   * Write a `cfjob:<name>` line before each handler runs, so a Tail Worker can
   * name the job behind an invocation the runtime killed. Off by default; it
   * costs one log line per message. See `trace-marker.ts`.
   */
  traceMarker?: boolean
  // ── per-job hooks ──
  // A plain `{ _task }` message has no row, so its hooks get a view of the
  // message in the shape of one, with `retry_reasons: null`.
  createJobScope?: (storedJob: D1DurableJobRecord<Queue>) => DurableJobScope<D1DurableJobRecord<Queue>>
  isPermanentFailure?: (input: { error: unknown, storedJob: D1DurableJobRecord<Queue>, attempts: number, maxAttempts: number | undefined }) => boolean
  dispatchContinuations?: (input: { storedJob: D1DurableJobRecord<Queue>, stage: DurableJobContinuationStage }) => void | Promise<void>
  onTerminalFailure?: RunDurableJobMessageOptions<D1DurableJobRecord<Queue>, DispatchableJob>['onTerminalFailure']
  onObserverError?: RunDurableJobMessageOptions<D1DurableJobRecord<Queue>, DispatchableJob>['onObserverError']
  /**
   * Soft batch CPU budget (ms). Before each message, if the batch has run longer
   * than this, the remaining messages are retried instead of processed — so a
   * heavy batch can't blow the Worker CPU limit mid-message.
   */
  maxBatchCpuMs?: number
  /** Delay (s) for messages deferred by the CPU guard. Default 5. */
  cpuGuardRetryDelaySeconds?: number
}

function defaultIsDlqQueue(queue: string): boolean {
  return queue.includes('-dlq')
}

export function resolveStoredJobRetryDelay(
  job: Pick<D1DurableJobRecord, 'id' | 'attempts' | 'backoff'>,
  onInvalid?: (input: { jobId: string, cause: unknown }) => void,
): number {
  if (!job.backoff)
    return 0
  let parsed: unknown
  try {
    parsed = JSON.parse(job.backoff)
  }
  catch (cause) {
    if (onInvalid)
      onInvalid({ jobId: job.id, cause })
    else
      console.error('[nuxt-cf-jobs] invalid stored backoff', { jobId: job.id, cause })
    return 0
  }
  if (!Array.isArray(parsed) || parsed.some(delay => typeof delay !== 'number' || !Number.isFinite(delay) || delay < 0)) {
    const cause = new Error('Stored backoff must be an array of finite non-negative numbers')
    if (onInvalid)
      onInvalid({ jobId: job.id, cause })
    else
      console.error('[nuxt-cf-jobs] invalid stored backoff', { jobId: job.id, cause })
    return 0
  }
  if (parsed.length === 0)
    return 0
  return parsed[Math.min(Math.max(job.attempts - 1, 0), parsed.length - 1)] as number
}

function createStoredJobRetryDelay(onLog: ((event: CfJobsLogEvent) => void) | undefined) {
  return ({ job }: { error: unknown, job: D1DurableJobRecord }): number => resolveStoredJobRetryDelay(job, ({ jobId, cause }) => {
    if (onLog) {
      onLog({
        stage: 'unexpected',
        jobId,
        error: describeCause(cause),
        stack: describeCauseWithStack(cause),
        cause,
      })
      return
    }
    console.error('[nuxt-cf-jobs] invalid stored backoff', { jobId, cause })
  })
}

function reportRunDiagnostics(
  run: RunDurableJobMessageResult,
  onLog: ((event: CfJobsLogEvent) => void) | undefined,
  jobId: string | undefined,
): void {
  const settlementDeferral = 'settlementDeferral' in run
    ? run.settlementDeferral
    : undefined
  if (settlementDeferral) {
    const { tries, cause } = settlementDeferral
    onLog?.({
      stage: 'write-deferred',
      jobId,
      write: 'settle',
      error: `follow-up flag kept after ${tries} tries; reconcile reruns the follow-up: ${describeCause(cause)}`,
      stack: describeCauseWithStack(cause),
      cause,
    })
  }
  if (run.status === 'write-deferred' && run.deferral.settlementRequeueError !== undefined) {
    const cause = run.deferral.settlementRequeueError
    onLog?.({
      stage: 'write-deferred',
      jobId,
      write: run.deferral.write,
      error: `settlement copy not sent; the row flag keeps the follow-up for redelivery or reconcile: ${describeCause(cause)}`,
      stack: describeCauseWithStack(cause),
      cause,
    })
  }
  if (run.status === 'write-deferred') {
    const { write, tries, delaySeconds, cause } = run.deferral
    onLog?.({
      stage: 'write-deferred',
      jobId,
      write,
      error: `${write} write deferred ${delaySeconds}s after ${tries} tries: ${describeCause(cause)}`,
      stack: describeCauseWithStack(cause),
      cause,
    })
    return
  }
  reportFollowUpFailures({
    continuationFailures: 'continuationFailures' in run
      ? run.continuationFailures
      : undefined,
    terminalFailureCause: 'terminalFailureCause' in run
      ? run.terminalFailureCause
      : undefined,
  }, onLog, { jobId })
}

function reportFollowUpFailures(
  { continuationFailures = [], terminalFailureCause }: JobFollowUpFailures,
  onLog: ((event: CfJobsLogEvent) => void) | undefined,
  subject: Pick<CfJobsLogEvent, 'jobId' | 'taskName'>,
): void {
  for (const failure of continuationFailures) {
    onLog?.({
      stage: 'continuation-failed',
      ...subject,
      error: describeCause(failure.cause),
      stack: describeCauseWithStack(failure.cause),
      cause: failure.cause,
    })
  }
  if (terminalFailureCause !== undefined) {
    onLog?.({
      stage: 'unexpected',
      ...subject,
      error: `Terminal failure callback failed: ${describeCause(terminalFailureCause)}`,
      stack: describeCauseWithStack(terminalFailureCause),
      cause: terminalFailureCause,
    })
  }
}

function createDefinitionTerminalFailure<Queue extends string, Env, Db, Logger>(opts: {
  registry: DurableJobsRuntimeRegistry<Env, Db, Logger>
  toDispatchableJob: (job: D1DurableJobRecord<Queue>) => DispatchableJob
  createJobContext: ConsumerContextFactory<Env, Db, Logger>
}): NonNullable<RunDurableJobMessageOptions<D1DurableJobRecord<Queue>, DispatchableJob, { jobId: string, queue: string }, Env, Db, Logger>['onTerminalFailure']> {
  return async ({ error, storedJob }) => {
    const job = opts.toDispatchableJob(storedJob)
    await runJobFailed({
      registry: opts.registry,
      envelope: job.payload,
      error,
      createContext: input => opts.createJobContext({ ...input, job, storedJob }),
    })
  }
}

type RoutedMessage
  = | { _tag: 'plain', body: Record<string, unknown>, taskName: string }
    | { _tag: 'durable', jobId: string }
    | { _tag: 'unrouted' }

/**
 * Which path owns a message. The normal and the dead-letter consumer both ask
 * here. `_task` wins, because a plain payload may have its own `jobId` field.
 */
function routeQueueMessage(message: Pick<QueueMessage, 'body'>): RoutedMessage {
  const body = (message.body ?? {}) as Record<string, unknown>
  if (typeof body._task === 'string' && body._task)
    return { _tag: 'plain', body, taskName: body._task }
  if (typeof body.jobId === 'string' && body.jobId)
    return { _tag: 'durable', jobId: body.jobId }
  return { _tag: 'unrouted' }
}

/**
 * A plain message acks when its job ends, so one that reaches the dead-letter
 * queue never ended: the queue ran out of deliveries first. End it here.
 */
async function endDeadLetteredMessage<Queue extends string, Env, Db, Logger>(
  opts: ConsumeQueueBatchOptions<Queue, Env, Db, Logger>,
  body: Record<string, unknown>,
  taskName: string,
  attempts: number,
): Promise<void> {
  const definition = await loadFullDefinition(opts.registry, taskName)
  if (!definition)
    return
  const job = toLightweightJob(body, taskName, definition.queue, attempts)
  const record = toLightweightRecord<Queue, Env, Db, Logger>(job, taskName, definition)
  const followUp = await openEndedJobFollowUp(lightweightFollowUpOptions(opts, job), record)
  reportFollowUpFailures(await followUp.afterFailure({
    status: 'exhausted',
    error: new Error(DEAD_LETTER_EXCEPTION),
  }), opts.onLog, { taskName })
}

/**
 * Process one CF queue batch end-to-end — the loop both apps hand-roll:
 * - a DLQ-queue batch settles each durable member (failed) so a CF-exhausted
 *   message can't hang its batch;
 * - `{ jobId }` envelopes take the durable path (claim → run → settle + progress);
 * - `{ _task }` payloads take the lightweight path.
 */
export async function consumeQueueBatch<Queue extends string, Env, Db, Logger>(
  opts: ConsumeQueueBatchOptions<Queue, Env, Db, Logger>,
): Promise<void> {
  const isDlq = opts.isDlqQueue ?? defaultIsDlqQueue
  const onTerminalFailure = opts.onTerminalFailure ?? createDefinitionTerminalFailure({
    registry: opts.registry,
    toDispatchableJob: opts.repository.toDispatchableJob,
    createJobContext: opts.createJobContext,
  })

  if (isDlq(opts.batch.queue)) {
    for (const message of opts.batch.messages) {
      const routed = routeQueueMessage(message)
      const subject = {
        queue: opts.batch.queue,
        taskName: routed._tag === 'plain'
          ? routed.taskName
          : undefined,
        jobId: routed._tag === 'durable'
          ? routed.jobId
          : undefined,
      }
      try {
        let stage: Extract<CfJobsLogStage, 'dlq' | 'dlq-obsolete'> = 'dlq'
        if (routed._tag === 'durable') {
          const { jobId } = routed
          // Laravel's "exhausted → failed_jobs" transition. Claim FIRST: only when
          // the claim succeeds do WE own the terminal transition, so we terminate
          // the job (move out of `jobs` — no leak, no sweep re-dispatch) and settle
          // exactly once. A claim MISS means the row is already terminal, which means the
          // path that made it terminal (the consumer's fail/exhausted branch, or a
          // duplicate DLQ delivery) already settled it — settling again would
          // double-decrement `pending_jobs` and fire onFinish early.
          const claimed = await opts.repository.claimJob(jobId)
          if (claimed) {
            const ended = await terminateDurableJob({
              lifecycle: opts.repository,
              storedJob: claimed,
              followUp: await openEndedJobFollowUp({ ...opts, onTerminalFailure }, claimed),
              status: 'exhausted',
              exception: DEAD_LETTER_EXCEPTION,
              error: new Error(DEAD_LETTER_EXCEPTION),
              persist: write => write().then(() => null),
            })
            await settleDurableJobBatch({
              ...opts,
              jobId,
              batchId: claimed.batch_id,
              failed: true,
              finish: settle => opts.repository.completePendingSettlement(claimed, 'exhausted', settle),
            })
            if (ended._tag === 'terminated')
              reportFollowUpFailures(ended.failures, opts.onLog, { jobId })
          }
          else {
            const noted = await opts.repository.noteDlqArrival(jobId, {
              messageAttempts: message.attempts,
            })
            stage = noted._tag === 'recorded'
              ? 'dlq'
              : 'dlq-obsolete'
          }
        }
        else if (routed._tag === 'plain') {
          await endDeadLetteredMessage(opts, routed.body, routed.taskName, message.attempts)
        }
        opts.onLog?.({ stage, ...subject })
        message.ack()
      }
      catch (error) {
        opts.onLog?.({
          stage: 'dlq-failed',
          ...subject,
          error: describeCause(error),
          stack: describeCauseWithStack(error),
          cause: error,
        })
        const delaySeconds = typeof opts.claimRetryDelaySeconds === 'function'
          ? opts.claimRetryDelaySeconds({ error })
          : opts.claimRetryDelaySeconds ?? 10
        message.retry({ delaySeconds })
      }
    }
    return
  }

  const batchStartedMs = Date.now()
  const cpuBudget = opts.maxBatchCpuMs
  for (const message of opts.batch.messages) {
    // CPU guard: defer the rest of the batch once we've burned the budget.
    if (cpuBudget != null && Date.now() - batchStartedMs > cpuBudget) {
      message.retry({ delaySeconds: opts.cpuGuardRetryDelaySeconds ?? 5 })
      continue
    }

    const routed = routeQueueMessage(message)
    if (routed._tag === 'durable') {
      const result = await runDurableJobBatchMessage({
        message: message as unknown as ConsumerMessage,
        lifecycle: opts.repository,
        registry: opts.registry,
        store: opts.store,
        toDispatchableJob: opts.repository.toDispatchableJob,
        traceMarker: opts.traceMarker,
        createJobContext: opts.createJobContext,
        retryDelaySeconds: opts.retryDelaySeconds ?? createStoredJobRetryDelay(opts.onLog),
        claimRetryDelaySeconds: opts.claimRetryDelaySeconds,
        inFlightRetryDelaySeconds: opts.inFlightRetryDelaySeconds,
        maxInFlightRetries: opts.maxInFlightRetries,
        isTransientError: opts.isTransientError,
        lifecycleWriteRetry: opts.lifecycleWriteRetry,
        requeueSettlement: opts.requeueSettlement,
        completeResult: opts.completeResult,
        // Honour the stored job's attempt cap (Laravel worker model).
        maxAttemptsOf: stored => stored.max_attempts,
        createJobScope: opts.createJobScope,
        isPermanentFailure: opts.isPermanentFailure,
        dispatchContinuations: opts.dispatchContinuations,
        onTerminalFailure,
        onObserverError: opts.onObserverError,
        dispatchOnFinish: opts.dispatchOnFinish,
        onBatchProgress: opts.onBatchProgress,
      })
      reportRunDiagnostics(result.run, opts.onLog, routed.jobId)
    }
    else {
      // An app hook that throws must not stop the messages behind this one.
      await runLightweightMessage({ ...opts, message }).catch((error: unknown) => {
        opts.onLog?.({
          stage: 'unexpected',
          taskName: routed._tag === 'plain'
            ? routed.taskName
            : undefined,
          error: describeCause(error),
          stack: describeCauseWithStack(error),
          cause: error,
        })
        message.retry({ delaySeconds: resolveOwnRetryDelay(undefined, message.attempts).delaySeconds })
      })
    }
  }
}

// ============================================
// Runtime factory: one call → enqueue / batch / consume / prune
// ============================================

export interface DurableJobsRuntimeRegistry<Env = unknown, Db = unknown, Logger = unknown> {
  /** May resolve async for lazily-loaded jobs (dispatchRegisteredJob awaits it). */
  getHandler: (name: string) => JobHandler<unknown, Env, Db, Logger> | undefined | Promise<JobHandler<unknown, Env, Db, Logger> | undefined>
  loadJobDefinition?: (name: string) => Promise<JobDefinition<string, unknown, string, Env, Db, Logger> | undefined>
  getJobDefinition?: (name: string) => JobDefinition<string, unknown, string, Env, Db, Logger> | undefined
  getJobRoute?: (name: string) => { queue: string, jobType: string } | undefined
}

type ConsumerMessage = RunDurableJobMessageOptions<unknown, DispatchableJob>['message']
type ConsumerContextFactory<Env, Db, Logger> = RunDurableJobMessageOptions<unknown, DispatchableJob, { jobId: string, queue: string }, Env, Db, Logger>['createJobContext']

export type DurableJobsRuntimeObserverError<Queue extends string = string>
  = | { stage: 'claimed' | 'completed' | 'failed' | 'released', jobId: string, cause: unknown }
    | { stage: 'settlement' | 'terminal-failure', storedJob: D1DurableJobRecord<Queue>, cause: unknown }

export interface CreateDurableJobsRuntimeOptions<
  Queue extends string = string,
  Env = unknown,
  Db = unknown,
  Logger = unknown,
> {
  /** Raw D1 binding. The repo + batch store are built from it. */
  db: D1DatabaseLike
  /** Worker `env`, used to resolve queue bindings. */
  env: Record<string, unknown>
  registry: DurableJobsRuntimeRegistry<Env, Db, Logger>
  /** Map a logical queue to its `env` binding name. */
  resolveQueueBinding: (queue: Queue) => string | undefined
  /** Build the per-job context (db, log, control, …). */
  createJobContext: ConsumerContextFactory<Env, Db, Logger>
  /** Laravel `retry_after` — reclaim a reservation older than this on claim. */
  reclaimAfterSeconds?: number
  /** Telemetry sink; wired into the repo's lifecycle hooks automatically. */
  metricsSink?: JobMetricsSink
  /**
   * Write a `cfjob:<name>` line before each handler runs, so a Tail Worker can
   * name the job behind an invocation the runtime killed. Off by default; it
   * costs one log line per message. See `trace-marker.ts`.
   */
  traceMarker?: boolean
  /**
   * Broadcast job lifecycle + batch progress over Nitro WebSockets via Nitro's
   * Cloudflare Durable Object publisher. Pass `true` for defaults.
   */
  broadcast?: CfJobsRuntimeBroadcastOptions
  /** Notified after each batch settle. */
  onBatchProgress?: (progress: BatchProgress) => void | Promise<void>
  /** Optional completion payload forwarded to `completeJob` and broadcast result. */
  completeResult?: RunDurableJobMessageOptions<D1DurableJobRecord<Queue>, DispatchableJob, { jobId: string, queue: string }, Env, Db, Logger>['completeResult']
  /** Override how a batch's onFinish continuation runs (default: durable enqueue). */
  dispatchOnFinish?: SettleBatchMemberOptions['dispatchOnFinish']
  /** Per-throw retry backoff for the consumer. */
  retryDelaySeconds?: RunDurableJobMessageOptions<unknown, DispatchableJob>['retryDelaySeconds']
  /** Backoff (s) when the claim step itself throws (overloaded store). Default 10. */
  claimRetryDelaySeconds?: RunDurableJobMessageOptions<unknown, DispatchableJob>['claimRetryDelaySeconds']
  /** Backoff (s) when another run holds the row. Default 60s doubled per delivery. */
  inFlightRetryDelaySeconds?: RunDurableJobMessageOptions<unknown, DispatchableJob>['inFlightRetryDelaySeconds']
  /** Retries to spend on a held row before the message acks. Default 2. */
  maxInFlightRetries?: RunDurableJobMessageOptions<unknown, DispatchableJob>['maxInFlightRetries']
  /** Classify a thrown lifecycle write as transient. Default: `isTransientD1WriteError`. */
  isTransientError?: RunDurableJobMessageOptions<unknown, DispatchableJob>['isTransientError']
  /**
   * Retry budget for a transient lifecycle write. `redeliveryDelaySeconds`
   * defaults to `reclaimAfterSeconds`, so the redelivery can reclaim the row.
   */
  lifecycleWriteRetry?: RunDurableJobMessageOptions<unknown, DispatchableJob>['lifecycleWriteRetry']
  onMissingBinding?: (queue: Queue, count: number) => void | Promise<void>
  /** Classify a queue as a dead-letter queue (defaults to a `-dlq` suffix check). */
  isDlqQueue?: (queue: string) => boolean
  /**
   * Per-isolate dedup set for the lightweight `_task` path. Pass a module-level
   * Set so redeliveries dedup across invocations (durable jobs are claim-guarded,
   * so they don't need this).
   */
  dedup?: Set<string>
  /** Diagnostic log sink for DLQ / dropped lightweight messages. */
  onLog?: (event: CfJobsLogEvent) => void
  // ── per-job hooks ──
  // They also run for a plain `{ _task }` message, which has no row. Its hooks
  // get a view of the message in the shape of one, with `retry_reasons: null`.
  /** Per-job scope: wrap dispatch (e.g. telemetry) + observe each settlement. */
  createJobScope?: (storedJob: D1DurableJobRecord<Queue>) => DurableJobScope<D1DurableJobRecord<Queue>>
  /** Decide whether a thrown error is terminal (default: attempts >= max). */
  isPermanentFailure?: (input: { error: unknown, storedJob: D1DurableJobRecord<Queue>, attempts: number, maxAttempts: number | undefined }) => boolean
  /** Dispatch then/catch/finally payload continuations after a terminal outcome. */
  dispatchContinuations?: (input: { storedJob: D1DurableJobRecord<Queue>, stage: DurableJobContinuationStage }) => void | Promise<void>
  onTerminalFailure?: RunDurableJobMessageOptions<D1DurableJobRecord<Queue>, DispatchableJob>['onTerminalFailure']
  /** Reports isolated D1 lifecycle, settlement, and terminal callback defects. */
  onObserverError?: (input: DurableJobsRuntimeObserverError<Queue>) => void | Promise<void>
  /** Soft per-batch CPU budget (ms); remaining messages are deferred once exceeded. */
  maxBatchCpuMs?: number
  /** Delay (s) for CPU-guard-deferred messages. Default 5. */
  cpuGuardRetryDelaySeconds?: number
}

type D1LifecycleHooks<Queue extends string> = Pick<D1DurableJobRepositoryOptions<Queue>, 'onJobClaimed' | 'onJobCompleted' | 'onJobFailed' | 'onJobReleased'>

function resolveBroadcastOptions(input: CfJobsRuntimeBroadcastOptions | undefined): CfJobsBroadcastOptions | null {
  if (!input)
    return null
  return input === true
    ? {}
    : input
}

function composeLifecycleHooks<Queue extends string>(
  ...sets: Array<Partial<D1LifecycleHooks<Queue>> | undefined>
): D1LifecycleHooks<Queue> {
  return {
    onJobClaimed: composeHook(sets.map(s => s?.onJobClaimed)),
    onJobCompleted: composeHook(sets.map(s => s?.onJobCompleted)),
    onJobFailed: composeHook(sets.map(s => s?.onJobFailed)),
    onJobReleased: composeHook(sets.map(s => s?.onJobReleased)),
  }
}

function composeHook<T>(hooks: Array<((input: T) => void | Promise<void>) | undefined>): (input: T) => Promise<void> {
  return async (input) => {
    const active = hooks.filter((hook): hook is (input: T) => void | Promise<void> => hook !== undefined)
    const outcomes = await Promise.allSettled(active.map(hook => Promise.resolve().then(() => hook(input))))
    const failures = outcomes.flatMap(outcome => outcome.status === 'rejected'
      ? [outcome.reason]
      : [])
    if (failures.length === 1)
      throw failures[0]
    if (failures.length > 1)
      throw new AggregateError(failures, 'Multiple lifecycle observers failed')
  }
}

function composeBatchProgress(
  broadcast: ((progress: BatchProgress) => void) | undefined,
  user: ((progress: BatchProgress) => void | Promise<void>) | undefined,
): ((progress: BatchProgress) => void | Promise<void>) | undefined {
  if (!broadcast)
    return user
  if (!user)
    return broadcast
  return async (progress) => {
    await Promise.all([
      broadcast(progress),
      user(progress),
    ])
  }
}

export interface DurableJobsRuntime<Queue extends string = string> {
  repository: D1DurableJobRepository<Queue>
  store: DurableBatchStore
  publisher: QueuePublisher<Queue>
  /** Durably enqueue a prepared record (persist row + dispatch message). */
  enqueue: (record: DurableJobRecord<Queue>, opts?: { delaySeconds?: number }) => Promise<EnqueueDurableJobResult>
  /** Register + dispatch a batch; `onFinish` fires once every member settles. */
  createBatch: (opts: Omit<CreateJobBatchOptions<string, Record<string, unknown>, Queue>, 'store' | 'publisher'>) => Promise<CreateJobBatchResult>
  /** Run one durable queue message end-to-end (lifecycle + batch settle + progress). */
  consumeMessage: (message: ConsumerMessage) => Promise<RunDurableJobBatchMessageResult>
  /** Process a whole CF queue batch (DLQ + durable + lightweight) — the consumer entrypoint. */
  consumeBatch: (batch: QueueBatch) => Promise<void>
  /** Prune terminal rows (completed jobs / finished batches / failed jobs). */
  prune: (opts: PruneDurableJobsOptions) => Promise<PruneDurableJobsResult>
}

/**
 * Bundle the durable-jobs verbs behind one factory so consumers stop
 * hand-assembling repo + store + publisher + enqueue + batch + consumer loop.
 * The metrics sink is wired into the repo here (no `metricsSinkToRepoHooks` at
 * call sites), and `onFinish` continuations are enqueued durably by default.
 */
export function createDurableJobsRuntime<
  Queue extends string = string,
  Env = unknown,
  Db = unknown,
  Logger = unknown,
>(opts: CreateDurableJobsRuntimeOptions<Queue, Env, Db, Logger>): DurableJobsRuntime<Queue> {
  const broadcastOptions = resolveBroadcastOptions(opts.broadcast)
  const lifecycleHooks = composeLifecycleHooks(
    opts.metricsSink
      ? metricsSinkToRepoHooks(opts.metricsSink)
      : undefined,
    broadcastOptions
      ? createCfJobsBroadcastRepositoryHooks<Queue, Env, Db, Logger>(opts.env, broadcastOptions, { registry: opts.registry })
      : undefined,
  )
  const onBatchProgress = composeBatchProgress(
    broadcastOptions
      ? createCfJobsBroadcastBatchProgressHandler(opts.env, broadcastOptions)
      : undefined,
    opts.onBatchProgress,
  )
  const repository = createD1DurableJobRepository<Queue>(opts.db, {
    reclaimAfterSeconds: opts.reclaimAfterSeconds,
    ...lifecycleHooks,
    onObserverError: opts.onObserverError,
  })
  const store = createD1DurableBatchStore(opts.db)
  const publisher = createQueuePublisher<Record<string, unknown>, Queue>(
    opts.env,
    opts.resolveQueueBinding,
    { onMissingBinding: opts.onMissingBinding },
  )

  // A stable id deduplicates replay after an ambiguous enqueue or flag write.
  // If preparation or persistence fails, keep settlement open for recovery.
  const dispatchOnFinish: SettleBatchMemberOptions['dispatchOnFinish'] = opts.dispatchOnFinish ?? (async ({ continuation, batch }) => {
    const c = continuation as DurableJobContinuation
    try {
      const record = await prepareDurableJob({
        id: `cf-jobs:batch:${batch.id}:onFinish`,
        name: c.name,
        payload: c.payload,
        registry: opts.registry as never,
        route: c.queue
          ? { queue: c.queue, jobType: opts.registry.getJobRoute?.(c.name)?.jobType ?? opts.registry.getJobDefinition?.(c.name)?.jobType ?? c.name }
          : undefined,
        delaySeconds: c.delaySeconds,
      })
      const result = await enqueueDurableJob(
        repository,
        publisher,
        record as DurableJobRecord<Queue>,
        c.delaySeconds
          ? { delaySeconds: c.delaySeconds }
          : undefined,
      )
      if (result.status !== 'enqueued' && result.status !== 'duplicate') {
        opts.onLog?.({
          stage: 'onfinish-failed',
          taskName: c.name,
          jobId: batch.id,
          error: result.status,
        })
      }
    }
    catch (error) {
      opts.onLog?.({
        stage: 'onfinish-failed',
        taskName: c.name,
        jobId: batch.id,
        error: describeCause(error),
        stack: describeCauseWithStack(error),
        cause: error,
      })
      throw error
    }
  })

  const dedup = opts.dedup
    ? createMessageDedup(opts.dedup)
    : undefined

  // A deferred write leaves the row reserved. A redelivery inside the
  // reservation window only misses the claim and spends a delivery, so wait
  // the window out by default.
  const lifecycleWriteRetry = {
    ...opts.lifecycleWriteRetry,
    redeliveryDelaySeconds: opts.lifecycleWriteRetry?.redeliveryDelaySeconds ?? opts.reclaimAfterSeconds,
  }
  const requeueSettlement: RunDurableJobMessageOptions<unknown, DispatchableJob>['requeueSettlement'] = ({ message, delaySeconds }) =>
    publisher.send(message.queue as Queue, { ...message, queue: message.queue as Queue }, { delaySeconds })

  return {
    repository,
    store,
    publisher,
    enqueue: (record, enqueueOpts) => enqueueDurableJob(repository, publisher, record, enqueueOpts),
    createBatch: batchOpts => createJobBatch<string, Record<string, unknown>, Queue>({
      store,
      publisher,
      ...batchOpts,
    }),
    consumeMessage: async (message) => {
      const result = await runDurableJobBatchMessage({
        message,
        lifecycle: repository,
        registry: opts.registry,
        store,
        toDispatchableJob: repository.toDispatchableJob,
        createJobContext: opts.createJobContext,
        retryDelaySeconds: opts.retryDelaySeconds ?? createStoredJobRetryDelay(opts.onLog),
        claimRetryDelaySeconds: opts.claimRetryDelaySeconds,
        inFlightRetryDelaySeconds: opts.inFlightRetryDelaySeconds,
        maxInFlightRetries: opts.maxInFlightRetries,
        isTransientError: opts.isTransientError,
        lifecycleWriteRetry,
        requeueSettlement,
        maxAttemptsOf: stored => stored.max_attempts,
        completeResult: opts.completeResult,
        createJobScope: opts.createJobScope,
        isPermanentFailure: opts.isPermanentFailure,
        dispatchContinuations: opts.dispatchContinuations,
        onTerminalFailure: opts.onTerminalFailure ?? createDefinitionTerminalFailure({
          registry: opts.registry,
          toDispatchableJob: repository.toDispatchableJob,
          createJobContext: opts.createJobContext,
        }),
        onObserverError: opts.onObserverError,
        dispatchOnFinish,
        onBatchProgress,
      })
      reportRunDiagnostics(result.run, opts.onLog, message.body.jobId)
      return result
    },
    consumeBatch: batch => consumeQueueBatch({
      batch,
      repository,
      store,
      registry: opts.registry,
      createJobContext: opts.createJobContext,
      dispatchOnFinish,
      onBatchProgress,
      retryDelaySeconds: opts.retryDelaySeconds,
      claimRetryDelaySeconds: opts.claimRetryDelaySeconds,
      inFlightRetryDelaySeconds: opts.inFlightRetryDelaySeconds,
      maxInFlightRetries: opts.maxInFlightRetries,
      isTransientError: opts.isTransientError,
      lifecycleWriteRetry,
      requeueSettlement,
      completeResult: opts.completeResult,
      isDlqQueue: opts.isDlqQueue,
      isDuplicate: dedup?.has,
      markDuplicate: dedup?.mark,
      onLog: opts.onLog,
      traceMarker: opts.traceMarker,
      createJobScope: opts.createJobScope,
      isPermanentFailure: opts.isPermanentFailure,
      dispatchContinuations: opts.dispatchContinuations,
      onTerminalFailure: opts.onTerminalFailure,
      onObserverError: opts.onObserverError,
      maxBatchCpuMs: opts.maxBatchCpuMs,
      cpuGuardRetryDelaySeconds: opts.cpuGuardRetryDelaySeconds,
    }),
    prune: pruneOpts => pruneDurableJobs(repository, pruneOpts),
  }
}
