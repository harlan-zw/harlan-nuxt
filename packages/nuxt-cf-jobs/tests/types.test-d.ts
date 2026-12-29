// Type-level assertions on the PUBLIC surface. Verified by `tsc --noEmit -p
// tests/tsconfig.json` (wired into `pnpm typecheck`), not by vitest — every
// `@ts-expect-error` below fails the build if the error it predicts stops
// happening, so a widened type can't slip through.
//
// This file exists because `tsconfig.json` is `files: []` + project references,
// which never covered `src/runtime/server` — the runtime shipped untypechecked, and
// a `@ts-expect-error` living in a normal `*.test.ts` was silently vacuous.

import type { CfJobsApp, CfJobsLogEvent, CfJobsLogStage, JobMessageByQueue, JobMetricsEvent, JobMetricsEventBase, QueueNameOf } from '#cf-jobs/server'
import { defineJob } from '#cf-jobs/server'

const base: JobMetricsEventBase = {
  jobId: 'j1',
  queue: 'crawl',
  jobType: 'crawl/site',
  attempts: 2,
  batchId: null,
  siteId: null,
  userId: null,
}

// ── JobMetricsEvent: discriminated on `status` ──────────────────────────────

const completed: JobMetricsEvent = {
  ...base,
  status: 'completed',
  durationMs: 1,
  stats: { rowsFetched: 3 },
}
const failed: JobMetricsEvent = {
  ...base,
  status: 'failed',
  durationMs: 1,
  error: 'TypeError: x',
  cause: new TypeError('x'),
}
const released: JobMetricsEvent = {
  ...base,
  status: 'released',
  durationMs: null,
  error: 'rate-limited',
}
void completed
void failed
void released

// A completed run has no error and no thrown cause.
void ({
  ...base,
  status: 'completed',
  durationMs: 1,
  stats: {},
  // @ts-expect-error `cause` is not on the completed variant
  cause: new Error('x'),
} satisfies JobMetricsEvent)
void ({
  ...base,
  status: 'completed',
  durationMs: 1,
  stats: {},
  // @ts-expect-error `error` is not on the completed variant
  error: 'boom',
} satisfies JobMetricsEvent)

// A failed run carries a headline and no stats.
void ({
  ...base,
  status: 'failed',
  durationMs: 1,
  error: 'x',
  // @ts-expect-error `stats` is not on the failed variant
  stats: {},
} satisfies JobMetricsEvent)
// @ts-expect-error `error` is required on the failed variant
void ({ ...base, status: 'failed', durationMs: 1 } satisfies JobMetricsEvent)

// A release is never timed.
// @ts-expect-error `durationMs` must be null on the released variant
void ({ ...base, status: 'released', durationMs: 42 } satisfies JobMetricsEvent)

// Narrowing gives each variant exactly its own fields.
function readsOnlyWhatExists(event: JobMetricsEvent): number {
  if (event.status === 'completed')
    return event.stats.rowsFetched ?? 0
  if (event.status === 'failed') {
    return event.cause instanceof Error
      ? 1
      : 0
  }
  return event.error ? 1 : 0
}
void readsOnlyWhatExists

// ── CfJobsLogEvent: `stage` is a closed union, not `string` ─────────────────

const log: CfJobsLogEvent = {
  stage: 'unexpected',
  error: 'boom',
  cause: new Error('boom'),
}
void log

// @ts-expect-error an unknown stage must not compile
void ({ stage: 'totally-made-up' } satisfies CfJobsLogEvent)

// A consumer's switch is exhaustive: adding a stage upstream breaks the build here
// rather than falling silently into a default branch.
function classify(stage: CfJobsLogStage): 'warn' | 'error' {
  switch (stage) {
    case 'dlq':
    case 'dlq-obsolete':
    case 'write-deferred': return 'warn'
    case 'invalid_payload':
    case 'unexpected':
    case 'failed':
    case 'dlq-failed':
    case 'continuation-failed':
    case 'onfinish-failed': return 'error'
    default: {
      const exhaustive: never = stage
      return exhaustive
    }
  }
}
void classify

// ── defineJob: a producer sees the input side, the handler sees the output ──

/** The Standard Schema surface of `z.object({ userId: z.string(), teamId: z.string().default('') })`. */
declare const lifecycleInput: {
  'safeParse': (value: unknown) => { success: true, data: { userId: string, teamId: string } } | { success: false, error: Error }
  '~standard': { types?: { input: { userId: string, teamId?: string }, output: { userId: string, teamId: string } } }
}

const lifecycle = defineJob({
  name: 'user/lifecycle',
  queue: 'maintenance',
  input: lifecycleInput,
  async handle(payload) {
    const teamId: string = payload.teamId
    void teamId
  },
})
const scan = defineJob({
  name: 'perf/scan',
  queue: 'scans',
  unique: true,
  uniqueId: payload => payload.scanId,
  async handle(_payload: { scanId: string }) {},
})
const assess = defineJob({
  name: 'site/assess',
  queue: 'assessment',
  lanes: ['assessment', 'assessmentInteractive'],
  async handle(_payload: { siteId: string }) {},
})
const report = defineJob({
  name: 'site/report',
  queue: 'reports',
  async handle(_payload: { siteId: string }) {},
})

defineJob({
  name: 'site/misrouted',
  queue: 'maintenance',
  // @ts-expect-error `lanes` must include the job's own queue.
  lanes: ['assessment', 'assessmentInteractive'],
  async handle() {},
})

/** `z.object({ size: z.string().transform(Number) })`: the stored number is not a valid input. */
declare const transformingInput: {
  'safeParse': (value: unknown) => { success: true, data: { size: number } } | { success: false, error: Error }
  '~standard': { types?: { input: { size: string }, output: { size: number } } }
}
defineJob({
  name: 'site/transforms',
  queue: 'maintenance',
  // @ts-expect-error The payload is stored as output and parsed again.
  input: transformingInput,
  async handle() {},
})

/** `z.object({ since: z.iso.datetime().transform(value => new Date(value)) })`: a Date is stored as that same string. */
declare const dateInput: {
  'safeParse': (value: unknown) => { success: true, data: { since: Date, tags: string[] } } | { success: false, error: Error }
  '~standard': { types?: { input: { since: string, tags?: string[] }, output: { since: Date, tags: string[] } } }
}
defineJob({
  name: 'site/since',
  queue: 'maintenance',
  input: dateInput,
  async handle(payload) {
    void payload.since.getTime()
  },
})

declare const app: CfJobsApp<readonly [typeof lifecycle, typeof scan, typeof assess, typeof report]>

// ── getQueue: only a job that a plain message can carry ─────────────────────

void app.getQueue(lifecycle).send({ userId: 'u1' })
void app.getQueue(undefined, report).sendBatch([
  { siteId: 's1' },
])
void app.buildJobPayload('user/lifecycle', { userId: 'u1' })
// @ts-expect-error `userId` has no default.
void app.getQueue(lifecycle).send({ teamId: 't1' })
// @ts-expect-error `unique` needs a D1 row, so a plain send cannot honour it.
app.getQueue(scan)
// @ts-expect-error The same rule with an event or env source.
app.getQueue({}, scan)
// @ts-expect-error A plain send cannot name a lane.
app.getQueue(assess)

// ── prepareJob: `lane` exactly when the job declares `lanes` ────────────────

void app.prepareJob({
  name: 'user/lifecycle',
  payload: { userId: 'u1' },
})
void app.prepareJob({
  name: 'perf/scan',
  payload: { scanId: 'x' },
})
void app.prepareJob({
  name: 'site/assess',
  payload: { siteId: 's1' },
  lane: 'assessmentInteractive',
})
void app.prepareJob({
  name: 'site/report',
  payload: { siteId: 's1' },
  route: { queue: 'reports', jobType: 'report' },
})
// @ts-expect-error `lane` is required: without it the job lands on its slow default.
void app.prepareJob({
  name: 'site/assess',
  payload: { siteId: 's1' },
})
void app.prepareJob({
  name: 'site/assess',
  payload: { siteId: 's1' },
  lane: 'assessment',
  // @ts-expect-error `route` would bypass the lanes.
  route: { queue: 'assessment', jobType: 'x' },
})
void app.prepareJob({
  name: 'site/assess',
  payload: { siteId: 's1' },
  // @ts-expect-error Not a lane of this job.
  lane: 'reports',
})
void app.prepareJob({
  name: 'site/report',
  payload: { siteId: 's1' },
  // @ts-expect-error This job has one queue, so there is no lane to name.
  lane: 'reports',
})
void app.prepareJob({
  name: 'site/report',
  // @ts-expect-error A wrong field name.
  payload: { siteID: 's1' },
})

const queue: QueueNameOf<readonly [typeof assess, typeof report]> = 'assessmentInteractive'
void queue

// ── QueueMessage: every job that can run on the queue ───────────────────────

const assessMessage: JobMessageByQueue<readonly [typeof assess, typeof report], 'assessmentInteractive'> = {
  _task: 'site/assess',
  siteId: 's1',
}
void assessMessage
const reportMessage: JobMessageByQueue<readonly [typeof assess, typeof report], 'reports'> = {
  // @ts-expect-error `site/assess` never runs on `reports`.
  _task: 'site/assess',
  siteId: 's1',
}
void reportMessage
