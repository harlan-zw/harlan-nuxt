import type { H3Event } from 'h3'
import type { NitroApp } from 'nitropack/types'
import type { D1HopStatsPayload } from '../../../d1'
import type { D1HopTelemetryOptions, RequestEventLike } from '../utils/d1-observability'
import { defineNitroPlugin, useRuntimeConfig } from '#nuxt-cloudflare/nitro'
import { decideD1HopTelemetry } from '../../../d1'
import { readEventMethod, readEventPath } from '../utils/d1-observability'

/**
 * Logs slow D1 queries (`d1.query_slow`) and requests with excessive sequential
 * round trips or session resets (`d1.request_hops`) from readers registered on
 * the `d1:hop-stats` Nitro hook.
 */
export default defineNitroPlugin((nitroApp: NitroApp) => {
  if (import.meta.prerender)
    return

  const config = useRuntimeConfig() as {
    nuxtCloudflare?: { d1HopTelemetry?: D1HopTelemetryOptions }
  }
  const maxExpectedWaves = config.nuxtCloudflare?.d1HopTelemetry?.maxExpectedWaves

  let readersPromise: Promise<D1HopStatsPayload['readers']> | undefined
  const ensureReaders = (): Promise<D1HopStatsPayload['readers']> => {
    if (!readersPromise) {
      readersPromise = (async () => {
        const payload: D1HopStatsPayload = { readers: [] }
        await (nitroApp.hooks.callHook as (name: string, payload: D1HopStatsPayload) => Promise<void>)('d1:hop-stats', payload)
        return payload.readers
      })().catch((err) => {
        readersPromise = undefined
        throw err
      })
    }
    return readersPromise
  }

  nitroApp.hooks.hook('beforeResponse', async (event) => {
    const reqEvent = event as unknown as H3Event & RequestEventLike
    if (!reqEvent?.context)
      return
    let readers: D1HopStatsPayload['readers']
    try {
      readers = await ensureReaders()
    }
    catch (err) {
      console.error('[nuxt-cloudflare] d1-hop-telemetry hook failed', err instanceof Error
        ? err.message
        : String(err))
      return
    }
    if (!readers.length)
      return

    const path = readEventPath(reqEvent)
    const method = readEventMethod(reqEvent)

    for (const readStats of readers) {
      let stats
      try {
        stats = readStats(reqEvent)
      }
      catch {
        // A route that never opened a request D1 session has no stats to report.
        continue
      }
      if (!stats)
        continue

      const decision = decideD1HopTelemetry(stats, { maxExpectedWaves })
      if (decision.slowQuery) {
        console.warn(JSON.stringify({
          event: 'd1.query_slow',
          path,
          method,
          ...decision.slowQuery,
        }))
      }
      if (decision.requestHops) {
        console.warn(JSON.stringify({
          event: 'd1.request_hops',
          path,
          method,
          ...decision.requestHops,
        }))
      }
    }
  })
})
