import type { DispatchableJobName, DispatchLane, DispatchPayload, JobInput, JobPayload, JobQueue, QueueName } from '#cf-jobs/app'
import type { ScheduledTaskName } from '#cf-jobs/schedule'
import { getJobDefinition, getQueue, prepareJob } from '#cf-jobs/app'
import { schedule } from '#cf-jobs/schedule'
import assessJob from '../jobs/site/assess'
import lifecycleJob from '../jobs/user/lifecycle'

// An app's own dispatch helper keeps the name to payload link with no cast.
async function enqueue<const Name extends DispatchableJobName>(
  name: Name,
  payload: DispatchPayload<Name>,
  options: { siteId?: string } & DispatchLane<Name>,
) {
  return await prepareJob({ name, payload, ...options })
}

void enqueue('user/lifecycle', { userId: 'u1' }, {})
void enqueue('site/assess', { siteId: 's1' }, { siteId: 's1', lane: 'interactive' })

// @ts-expect-error The assembled app knows every job.
void enqueue('site/unknown', {}, {})
// @ts-expect-error `userId` is required.
void enqueue('user/lifecycle', { teamId: 't1' }, {})
// @ts-expect-error This job declares lanes, so the caller names one.
void enqueue('site/assess', { siteId: 's1' }, {})
// @ts-expect-error This job has one queue.
void enqueue('user/lifecycle', { userId: 'u1' }, { lane: 'interactive' })

// A schema default is optional for the producer and present for the handler.
const input = { userId: 'u1' } satisfies JobInput<'user/lifecycle'>
// @ts-expect-error The handler's payload has the default filled in.
const payload: JobPayload<'user/lifecycle'> = input
void payload

// @ts-expect-error `unique` needs a D1 row.
getQueue(lifecycleJob)
// @ts-expect-error The registry's own definition carries the same literal.
getQueue(getJobDefinition('user/lifecycle')!)
// @ts-expect-error A plain send cannot name a lane.
getQueue(assessJob)

const lane: JobQueue<'site/assess'> = 'interactive'
const queue: QueueName = 'interactive'
void lane
void queue

const task: ScheduledTaskName = 'search:reindex'
const crons: readonly string[] = schedule[task].crons
void crons
// A module-owned task is on the schedule too.
void schedule['cf-jobs:reconcile'].crons
// @ts-expect-error `db:migrate` has no cron.
void schedule['db:migrate']
const overrides: Partial<Record<ScheduledTaskName, { maxGapHours: number }>> = {
  // @ts-expect-error A removed or misspelt task fails here, so an override map cannot go stale.
  'db:cleanupp': { maxGapHours: 48 },
}
void overrides
