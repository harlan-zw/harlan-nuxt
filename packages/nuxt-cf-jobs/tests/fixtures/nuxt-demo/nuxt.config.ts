import NuxtCfJobs from '../../../src/module'

export default defineNuxtConfig({
  modules: [
    NuxtCfJobs,
  ],
  cfJobs: {
    queues: {
      default: 'QUEUE_DEFAULT',
      analytics: 'QUEUE_ANALYTICS',
      interactive: 'QUEUE_INTERACTIVE',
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
            { binding: 'QUEUE_INTERACTIVE', queue: 'interactive' },
          ],
          consumers: [
            { queue: 'default' },
            { queue: 'analytics' },
            { queue: 'interactive', max_retries: 5 },
          ],
        },
      },
    },
  },
})
