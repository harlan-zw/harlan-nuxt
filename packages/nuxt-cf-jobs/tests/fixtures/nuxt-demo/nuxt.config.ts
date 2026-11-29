import NuxtCfJobs from '../../../src/module'

export default defineNuxtConfig({
  modules: [
    NuxtCfJobs,
  ],
  cfJobs: {
    queues: {
      default: 'QUEUE_DEFAULT',
      analytics: 'QUEUE_ANALYTICS',
    },
    jobsDir: 'server/jobs',
    tasksDir: 'server/tasks',
  },
  nitro: {
    cloudflare: {
      wrangler: {
        queues: {
          producers: [
            { binding: 'QUEUE_DEFAULT', queue: 'default' },
            { binding: 'QUEUE_ANALYTICS', queue: 'analytics' },
          ],
          consumers: [
            { queue: 'default' },
            { queue: 'analytics' },
          ],
        },
      },
    },
  },
})
