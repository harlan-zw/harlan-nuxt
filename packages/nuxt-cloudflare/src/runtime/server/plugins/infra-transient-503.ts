import type { InfraTransient503Options, InfraTransientEventPayload } from '../utils/d1-observability'
import { defineNitroAppPlugin, useRuntimeConfig } from '#nuxt-cloudflare/nitro'
import { installInfraTransient503 } from '../utils/d1-observability'

/**
 * Reclassifies unhandled transient D1 and KV infrastructure 500 errors as retryable
 * 503 responses with a `Retry-After` header before Nitro renders the error.
 *
 * Fires the optional `cloudflare:infra-transient` Nitro hook so host apps can
 * downgrade or close their own Wide Event / observability record.
 */
export default defineNitroAppPlugin((nitroApp) => {
  if (import.meta.prerender)
    return

  const config = useRuntimeConfig() as {
    nuxtCloudflare?: { infraTransient503?: InfraTransient503Options }
  }
  const { retryAfterSeconds, extraSignals } = config.nuxtCloudflare?.infraTransient503 ?? {}

  installInfraTransient503(nitroApp as never, {
    retryAfterSeconds,
    extraSignals,
    onTransient(payload: InfraTransientEventPayload) {
      const hooks = (nitroApp as { hooks?: { callHook?: (name: string, payload: InfraTransientEventPayload) => unknown } }).hooks
      if (typeof hooks?.callHook === 'function') {
        void Promise.resolve(hooks.callHook('cloudflare:infra-transient', payload)).catch((err: unknown) => {
          console.error('[nuxt-cloudflare] cloudflare:infra-transient hook failed', err)
        })
      }
    },
  })
})
