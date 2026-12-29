import NuxtCfJobs from '../../../src/module'

// A feature layer that typechecks alone and dispatches a sibling layer's job.
export default defineNuxtConfig({
  modules: [
    NuxtCfJobs,
  ],
  cfJobs: {
    queues: {},
    allowExternalJobs: true,
  },
})
