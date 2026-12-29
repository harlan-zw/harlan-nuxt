import { defineJob } from '#cf-jobs/server'

export default defineJob({
  name: 'site/assess',
  queue: 'default',
  lanes: ['default', 'interactive'],
  tries: 4,
  async handle(_payload: { siteId: string }) {},
})
