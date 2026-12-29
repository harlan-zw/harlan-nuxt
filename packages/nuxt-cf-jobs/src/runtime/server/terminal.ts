// The one place where a job ends in failure. Every terminal path (exhausted
// tries, `ctx.fail()`, a failed dispatch, a dead letter, the stale reaper) takes
// its persist, `failed`, settle and log steps from here. `eslint.config.mjs`
// rejects a `failJob` call in any other source file.

import type { BatchProgress, DurableBatchRecord, DurableBatchStore, SettleBatchMemberOptions, SettleBatchMemberResult } from './batch'
import type { JobRegistryLike } from './dispatch'
import type { DurableJobSettlementStatus, DurableJobWriteDeferral, IsTransientError, LifecycleWriteRetryOptions } from './lifecycle-write'
import type {
  DurableJobContinuationFailure,
  DurableJobContinuationStage,
  DurableJobLifecycle,
  DurableJobScope,
  DurableJobSettlementFinish,
  DurableJobSettlementFinished,
  FailDurableJobOptions,
  RunDurableJobMessageOptions,
  RunDurableJobMessageResult,
} from './outbox'
import type { DispatchableJob, JobContext, JobControlResult, JobDefinition } from './types'
import { settleBatchMember } from './batch'
import { jobErrors, jobErrorToException } from './errors'
import { finishSettlementWrite } from './lifecycle-write'
import { resolveJobRetryDelay } from './policy'
import { parseJobInput } from './registry'

export type JobFailureStatus = Exclude<DurableJobSettlementStatus, 'completed'>

/** What `failed` receives when the transport gave up before the job did. */
export const DEAD_LETTER_EXCEPTION = 'Exhausted retries (dead-letter queue)'

/** The whole definition. `getJobDefinition` alone has no `backoff` or `failed` for a generated entry. */
export async function loadFullDefinition<Env, Db, Logger>(
  registry: Pick<JobRegistryLike<Env, Db, Logger>, 'getJobDefinition' | 'loadJobDefinition'>,
  taskName: string,
): Promise<JobDefinition<string, unknown, string, Env, Db, Logger> | undefined> {
  return registry.loadJobDefinition
    ? await registry.loadJobDefinition(taskName)
    : registry.getJobDefinition?.(taskName)
}

/**
 * Run a job's own `failed` callback from its stored `_task` envelope. A payload
 * that no longer parses throws, so the caller reports a job that ended without
 * its callback.
 */
export async function runJobFailed<Env, Db, Logger>(opts: {
  registry: Pick<JobRegistryLike<Env, Db, Logger>, 'getJobDefinition' | 'loadJobDefinition'>
  envelope: Record<string, unknown>
  error: unknown
  createContext: (input: {
    taskName: string
    definition: JobDefinition<string, unknown, string, Env, Db, Logger>
    payload: Record<string, unknown>
    control: JobControlResult
  }) => JobContext<Env, Db, Logger> | Promise<JobContext<Env, Db, Logger>>
}): Promise<void> {
  const { _task: taskName, _continuations, _cfJobsSettlement, ...payload } = opts.envelope
  if (typeof taskName !== 'string')
    throw jobErrorToException(jobErrors.noTask())
  const definition = await loadFullDefinition(opts.registry, taskName)
  if (!definition?.failed)
    return
  const parsed = parseJobInput(definition, payload)
  if (!parsed.success)
    throw jobErrorToException(jobErrors.invalidPayload(taskName, parsed.error))
  const ctx = await opts.createContext({
    taskName,
    definition,
    payload: parsed.data as Record<string, unknown>,
    control: { handled: false },
  })
  await definition.failed(parsed.data, ctx, opts.error)
}

/** Whether a throw ends the job. The caller's hook wins; the default is `attempts >= tries`. */
export function isTerminalThrow<StoredJob>(
  isPermanentFailure: RunDurableJobMessageOptions<StoredJob, DispatchableJob>['isPermanentFailure'],
  input: { error: unknown, storedJob: StoredJob, attempts: number, maxAttempts: number | undefined },
): boolean {
  return isPermanentFailure
    ? isPermanentFailure(input)
    : typeof input.maxAttempts === 'number' && input.attempts >= input.maxAttempts
}

export interface JobFollowUpFailures {
  terminalFailureCause?: unknown
  continuationFailures?: DurableJobContinuationFailure[]
}

export interface JobFollowUp {
  /** Report a retry or a release. */
  observeRetry: (status: 'released' | 'errored', error?: unknown) => Promise<void>
  /** Report a success and dispatch `then` and `finally`. */
  afterCompletion: () => Promise<JobFollowUpFailures>
  /** Report a failure, run `failed`, and dispatch `catch` and `finally`. */
  afterFailure: (failure: {
    status: JobFailureStatus
    /** For `failed`. */
    error: unknown
    /** For the settlement observer, when it differs from `error`. */
    observed?: { error: unknown }
    /** The caller kept the row, so the job has not ended and `failed` must not run. */
    rowKept?: boolean
  }) => Promise<JobFollowUpFailures>
}

type FollowUpOptions<StoredJob> = Pick<
  RunDurableJobMessageOptions<StoredJob, DispatchableJob>,
  'onObserverError' | 'onTerminalFailure' | 'dispatchContinuations'
>

export function createJobFollowUp<StoredJob>(
  opts: FollowUpOptions<StoredJob>,
  storedJob: StoredJob,
  scope: DurableJobScope<StoredJob> | undefined,
): JobFollowUp {
  const startedMs = Date.now()
  const observe = async (status: RunDurableJobMessageResult['status'], permanent: boolean, error?: unknown): Promise<void> => {
    await Promise.resolve()
      .then(() => scope?.onSettled?.({
        storedJob,
        status,
        durationMs: Date.now() - startedMs,
        permanent,
        error,
      }))
      .catch(async (cause: unknown) => {
        await reportObserverError(opts.onObserverError, { stage: 'settlement', cause, storedJob })
      })
  }
  const dispatchContinuations = async (...stages: DurableJobContinuationStage[]): Promise<JobFollowUpFailures> => {
    const failures: DurableJobContinuationFailure[] = []
    for (const stage of stages) {
      await Promise.resolve()
        .then(() => opts.dispatchContinuations?.({ storedJob, stage }))
        .catch((cause: unknown) => {
          failures.push({ stage, cause })
        })
    }
    return failures.length > 0
      ? { continuationFailures: failures }
      : {}
  }
  return {
    observeRetry: async (status, error) => await observe(status, false, error),
    async afterCompletion() {
      await observe('completed', false)
      return await dispatchContinuations('then', 'finally')
    },
    async afterFailure({ status, error, observed, rowKept }) {
      await observe(status, true, observed
        ? observed.error
        : error)
      const terminalFailure = await Promise.resolve()
        .then(() => rowKept
          ? undefined
          : opts.onTerminalFailure?.({ error, storedJob }))
        .then((): JobFollowUpFailures => ({}))
        .catch(async (cause: unknown): Promise<JobFollowUpFailures> => {
          await reportObserverError(opts.onObserverError, { stage: 'terminal-failure', cause, storedJob })
          return { terminalFailureCause: cause }
        })
      return {
        ...terminalFailure,
        ...await dispatchContinuations('catch', 'finally'),
      }
    },
  }
}

/** `createJobScope` is app code. Its throw belongs to this job, never to the rest of the batch. */
export function openJobScope<StoredJob>(
  createJobScope: RunDurableJobMessageOptions<StoredJob, DispatchableJob>['createJobScope'],
  storedJob: StoredJob,
): { scope?: DurableJobScope<StoredJob>, defect?: { cause: unknown } } {
  try {
    return {
      scope: createJobScope?.(storedJob),
    }
  }
  catch (cause) {
    return {
      defect: { cause },
    }
  }
}

/** Follow up a job that already ended. A scope defect is reported and cannot stop `failed`. */
export async function openEndedJobFollowUp<StoredJob>(
  opts: FollowUpOptions<StoredJob> & Pick<RunDurableJobMessageOptions<StoredJob, DispatchableJob>, 'createJobScope'>,
  storedJob: StoredJob,
): Promise<JobFollowUp> {
  const { scope, defect } = openJobScope(opts.createJobScope, storedJob)
  if (defect)
    await reportObserverError(opts.onObserverError, { stage: 'settlement', cause: defect.cause, storedJob })
  return createJobFollowUp(opts, storedJob, scope)
}

/**
 * The delay a job's own `backoff` gives an attempt. A `backoff` function is app
 * code, so when it throws, use the default delay and hand back the defect.
 */
export function resolveOwnRetryDelay(
  definition: Pick<JobDefinition<string, unknown, string, unknown, unknown, unknown>, 'backoff'> | undefined,
  attempt: number,
): { delaySeconds: number, defect?: { cause: unknown } } {
  try {
    return {
      delaySeconds: resolveJobRetryDelay(definition, attempt),
    }
  }
  catch (cause) {
    return {
      delaySeconds: resolveJobRetryDelay(undefined, attempt),
      defect: { cause },
    }
  }
}

async function reportObserverError<StoredJob>(
  observer: RunDurableJobMessageOptions<StoredJob, DispatchableJob>['onObserverError'],
  input: { stage: 'settlement' | 'terminal-failure', cause: unknown, storedJob: StoredJob },
): Promise<void> {
  if (observer) {
    await Promise.resolve().then(() => observer(input)).catch((fallbackCause: unknown) => {
      console.error('[nuxt-cf-jobs] observer error fallback failed', { input, fallbackCause })
    })
    return
  }
  console.error('[nuxt-cf-jobs] observer error', input)
}

/**
 * Move a claimed row to `failed_jobs`. This only persists: it does not run the
 * job's `failed` callback. Inside the package, use {@link terminateDurableJob}.
 */
export async function failDurableJob<Job, FailOptions>(
  lifecycle: Pick<DurableJobLifecycle<Job, unknown, FailOptions>, 'failJob'>,
  job: Job,
  error: string,
  opts?: Partial<FailOptions> & FailDurableJobOptions,
): Promise<void> {
  await lifecycle.failJob(job, error, opts)
}

/**
 * End a claimed durable job in failure: persist the row, then observe it, run
 * `failed`, and dispatch its continuations. `persist` wraps the write, so a
 * caller can retry or defer it. A deferred write returns before any callback.
 */
export async function terminateDurableJob<StoredJob, Unsettled>(opts: {
  lifecycle: Pick<DurableJobLifecycle<StoredJob, unknown, FailDurableJobOptions>, 'failJob'>
  storedJob: StoredJob
  followUp: JobFollowUp
  status: JobFailureStatus
  /** Text for the `failed_jobs` row. */
  exception: string
  error: unknown
  observed?: { error: unknown }
  /** The original throw, for telemetry. */
  cause?: unknown
  persist: (write: () => Promise<void>) => Promise<Unsettled | null>
}): Promise<{ _tag: 'unsettled', result: Unsettled } | { _tag: 'terminated', failures: JobFollowUpFailures }> {
  const unsettled = await opts.persist(() => failDurableJob(opts.lifecycle, opts.storedJob, opts.exception, {
    settlementStatus: opts.status,
    ...('cause' in opts
      ? { cause: opts.cause }
      : {}),
  }))
  if (unsettled !== null)
    return { _tag: 'unsettled', result: unsettled }
  return { _tag: 'terminated', failures: await opts.followUp.afterFailure(opts) }
}

export async function settleDurableJobBatch(opts: {
  store: DurableBatchStore
  jobId: string
  /** Known batch id from the claimed job (`null` = standalone, `undefined` = look up). */
  batchId?: string | null
  failed: boolean
  finish?: (settle?: DurableJobSettlementFinish) => Promise<DurableJobSettlementFinished>
  /** Settle the batch and leave the follow-up flag set, so a consumer still runs `failed`. */
  keepFollowUpOpen?: boolean
  dispatchOnFinish?: SettleBatchMemberOptions['dispatchOnFinish']
  onBatchProgress?: (progress: BatchProgress) => void | Promise<void>
  isTransientError?: IsTransientError
  lifecycleWriteRetry?: LifecycleWriteRetryOptions
}): Promise<{ settled: SettleBatchMemberResult, settlementDeferral?: DurableJobWriteDeferral }> {
  const { finish } = opts
  let settlementDeferral: DurableJobWriteDeferral | undefined
  const results = new Map<string, DurableJobSettlementFinished>()
  const writeSettlement = async (settle?: DurableJobSettlementFinish): Promise<DurableBatchRecord | null> => {
    let finished: DurableJobSettlementFinished = { batch: null }
    const flag = await finishSettlementWrite(opts, async () => {
      finished = await finish!(settle)
    })
    settlementDeferral = flag.settlementDeferral
    if (settle?.batchId && finished.batch)
      results.set(settle.batchId, finished)
    return finished.batch
  }
  // Retain results for the member and every parent in this settlement's chain.
  const store: DurableBatchStore = finish
    ? {
        ...opts.store,
        decrementPending: async (batchId, decOpts) => {
          if (settlementDeferral)
            return null
          return await writeSettlement({ batchId, failed: decOpts?.failed })
        },
      }
    : opts.store
  const settled: SettleBatchMemberResult = opts.batchId === null
    ? { batchComplete: false, onFinishDispatched: false }
    : await settleBatchMember({
        store,
        jobId: opts.jobId,
        ...(typeof opts.batchId === 'string'
          ? { batchId: opts.batchId }
          : {}),
        failed: opts.failed,
        dispatchOnFinish: finish && opts.dispatchOnFinish
          ? async (input) => {
            if (results.get(input.batch.id)?.onFinishDispatched)
              return
            await opts.dispatchOnFinish!(input)
            await writeSettlement({ batchId: input.batch.id, onFinishDispatched: true })
          }
          : opts.dispatchOnFinish,
      })
  if (settled.progress && opts.onBatchProgress)
    await opts.onBatchProgress(settled.progress)

  if (finish && !settlementDeferral && !opts.keepFollowUpOpen)
    await writeSettlement()
  return { settled, settlementDeferral }
}
