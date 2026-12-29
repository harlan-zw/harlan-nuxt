import { fileURLToPath } from 'node:url'
import { loadNuxt } from '@nuxt/kit'
import { describe, expect, it } from 'vitest'

const cwd = fileURLToPath(new URL('./fixtures/nuxt-demo', import.meta.url))

interface Consumer { queue: string, max_retries?: number }

async function loadConsumers(cfJobs: { transientRetries?: number }): Promise<Consumer[]> {
  const nuxt = await loadNuxt({
    cwd,
    overrides: { cfJobs } as never,
  })
  const consumers = (nuxt.options.nitro as { cloudflare: { wrangler: { queues: { consumers: Consumer[] } } } }).cloudflare.wrangler.queues.consumers
  await nuxt.close()
  return consumers.map(({ queue, max_retries }) => ({ queue, max_retries }))
}

describe('the module sets queue retries from the jobs', () => {
  it('writes max_retries into the Nitro consumers that omit it', async () => {
    // `site/assess` runs on `default` and `interactive` with `tries: 4`.
    expect(await loadConsumers({ transientRetries: 2 })).toEqual([
      { queue: 'default', max_retries: 5 },
      { queue: 'analytics', max_retries: 4 },
      { queue: 'interactive', max_retries: 5 },
    ])
  }, 60_000)

  it('fails the build when a stated number cannot give the transient budget', async () => {
    await expect(loadConsumers({ transientRetries: 6 })).rejects.toThrow(/\[interactive\] max-retries-too-low: consumer max_retries=5, but job "site\/assess" \(tries: 4\) needs max_retries=9/)
  }, 60_000)
})
