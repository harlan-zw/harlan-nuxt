import type { DispatchableJobName, DispatchLane, DispatchPayload } from '#cf-jobs/app'
import type { ScheduledTaskName } from '#cf-jobs/schedule'
import { prepareJob } from '#cf-jobs/app'

async function enqueue<const Name extends DispatchableJobName>(
  name: Name,
  payload: DispatchPayload<Name>,
  options: DispatchLane<Name>,
) {
  return await prepareJob({ name, payload, ...options })
}

// A sibling's job: the assembled app checks this call again with every job known.
void enqueue('site/assess', { siteId: 's1' }, { lane: 'interactive' })
void enqueue('site/report', { siteId: 's1' }, {})
// @ts-expect-error A job this layer defines is still checked.
void enqueue('site/report', { siteID: 's1' }, {})
// @ts-expect-error An unknown job still takes an object.
void enqueue('site/assess', 's1', {})

const overrides: Partial<Record<ScheduledTaskName, { maxGapHours: number }>> = {
  'sibling:task': { maxGapHours: 48 },
}
void overrides
