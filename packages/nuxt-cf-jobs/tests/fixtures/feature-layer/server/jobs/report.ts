import { defineJob } from '#cf-jobs/server'

export default defineJob({
  name: 'site/report',
  queue: 'reports',
  async handle(_payload: { siteId: string }) {},
})
