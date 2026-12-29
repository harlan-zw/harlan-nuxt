import type { H3Event } from 'h3'
import type { NitroApp } from 'nitropack/types'
import type { D1ProbeResult, D1StallProbePayload, D1StallWatchdog } from '../../../d1'
import type { D1StallWatchdogOptions, RequestEventLike } from '../utils/d1-observability'
import { defineNitroPlugin, useRuntimeConfig } from '#nuxt-cloudflare/nitro'
import { createD1StallWatchdog, readD1BookmarkOrigin } from '../../../d1'
import { readEventPath, selectActiveD1Probe } from '../utils/d1-observability'

const D1_STALL_WATCHDOG = Symbol.for('@harlan-zw/nuxt-cloudflare:d1-stall-watchdog')

function errorMessage(err: unknown): string {
  return err instanceof Error
    ? err.message
    : String(err)
}

/**
 * Arms a per-request D1 stall watchdog (`d1:stall-probe` hook) that logs a
 * diagnostic line before Cloudflare's ~100s edge cap cuts off a stalled
 * invocation and invokes registered `pins` when the request is waiting on D1.
 */
export default defineNitroPlugin((nitroApp: NitroApp) => {
  if (import.meta.prerender)
    return

  const config = useRuntimeConfig() as {
    nuxtCloudflare?: { d1StallWatchdog?: D1StallWatchdogOptions }
  }
  const options = config.nuxtCloudflare?.d1StallWatchdog

  let consumersPromise: Promise<D1StallProbePayload> | undefined
  const ensureConsumers = (): Promise<D1StallProbePayload> => {
    if (!consumersPromise) {
      consumersPromise = (async () => {
        const payload: D1StallProbePayload = { probes: [], pins: [] }
        await (nitroApp.hooks.callHook as (name: string, payload: D1StallProbePayload) => Promise<void>)('d1:stall-probe', payload)
        return payload
      })().catch((err) => {
        consumersPromise = undefined
        throw err
      })
    }
    return consumersPromise
  }

  const readProbe = async (event: H3Event): Promise<D1ProbeResult> => {
    let probes: D1StallProbePayload['probes']
    try {
      probes = (await ensureConsumers()).probes
    }
    catch (err) {
      return {
        _tag: 'unreadable',
        message: errorMessage(err),
      }
    }
    return selectActiveD1Probe(probes, event)
  }

  const pin = (event: H3Event): void => {
    void ensureConsumers()
      .then((payload) => {
        for (const pinRequest of payload.pins)
          pinRequest(event)
      })
      .catch(err => console.error('[nuxt-cloudflare] d1-stall-watchdog pin failed', errorMessage(err)))
  }

  const stop = (event: RequestEventLike | undefined): void => {
    const watchdog = event?.context?.[D1_STALL_WATCHDOG] as D1StallWatchdog | undefined
    watchdog?.stop()
  }

  nitroApp.hooks.hook('request', (event) => {
    const reqEvent = event as unknown as H3Event & RequestEventLike
    if (!reqEvent?.context)
      return
    const watchdog = createD1StallWatchdog({
      now: () => Date.now(),
      schedule: (delayMs, run) => setTimeout(run, delayMs),
      cancel: handle => clearTimeout(handle as ReturnType<typeof setTimeout>),
      readProbe: () => readProbe(reqEvent),
      readBookmark: () => readD1BookmarkOrigin(reqEvent.context),
      emit: (verdict, ctx) => {
        console.warn(JSON.stringify({ event: 'd1.session_stalled', ...ctx }))
        if (verdict === 'd1-wait')
          pin(reqEvent)
      },
      onInternalError: err => console.error('[nuxt-cloudflare] d1-stall-watchdog check failed', errorMessage(err)),
      path: readEventPath(reqEvent),
      earlyMs: options?.earlyMs,
      preCapMs: options?.preCapMs,
      minWaveMs: options?.minWaveMs,
    })
    Object.defineProperty(reqEvent.context, D1_STALL_WATCHDOG, {
      value: watchdog,
      writable: true,
      configurable: true,
      enumerable: false,
    })
    watchdog.start()
  })

  nitroApp.hooks.hook('beforeResponse', (event) => {
    stop(event as unknown as RequestEventLike)
  })

  // Nitro 2 redirects and raw `send()` responses bypass `beforeResponse` and
  // invoke only `afterResponse`; stopping on both prevents leaked timers.
  nitroApp.hooks.hook('afterResponse', (event) => {
    stop(event as unknown as RequestEventLike)
  })

  nitroApp.hooks.hook('error', (_error, context) => {
    stop((context as { event?: RequestEventLike } | undefined)?.event)
  })
})
