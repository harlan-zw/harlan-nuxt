import type { NitroApp } from 'nitro/types'
// eslint-disable-next-line ts/ban-ts-comment
// @ts-ignore optional peer. This adapter runs only on Cloudflare with Sentry enabled.
import { captureException, getDefaultIntegrations, getIsolationScope, setAsyncLocalStorageAsyncContextStrategy } from '@sentry/cloudflare'
// eslint-disable-next-line ts/ban-ts-comment
// @ts-ignore optional peer. This adapter runs only on Cloudflare with Sentry enabled.
import { wrapRequestHandler } from '@sentry/cloudflare/request'
import { useNitroHooks } from 'nitro/app'
import { isAlreadyCapturedError } from '../shared/drop'

type PlatformRequest = Request & { runtime?: { cloudflare?: { context?: Parameters<typeof wrapRequestHandler>[0]['context'] } } }

export function sentryCloudflareNitroPlugin(options: Parameters<typeof wrapRequestHandler>[0]['options']) {
  return (app: NitroApp) => {
    setAsyncLocalStorageAsyncContextStrategy()
    const requests = new WeakSet<ReturnType<typeof getIsolationScope>>()
    const fetch = app.fetch.bind(app)
    app.fetch = (request) => {
      const req = request as PlatformRequest
      if (requests.has(getIsolationScope()))
        return fetch(req)
      return wrapRequestHandler({
        options: {
          defaultIntegrations: getDefaultIntegrations(options),
          ...options,
        },
        request: req,
        context: req.runtime?.cloudflare?.context,
        captureErrors: false,
      }, () => {
        requests.add(getIsolationScope())
        return fetch(req)
      })
    }
    useNitroHooks().hook('error', (error) => {
      const status = (error as { status?: number, statusCode?: number } | null | undefined)?.status
        ?? (error as { statusCode?: number } | null | undefined)?.statusCode
      if (status !== undefined && status >= 300 && status < 500)
        return
      // Nitro/H3 wraps thrown errors with `{ cause }`, so Sentry's own check on the outer object misses an already-captured cause.
      if (isAlreadyCapturedError(error))
        return
      captureException(error, {
        mechanism: { handled: false, type: 'auto.function.nuxt.nitro' },
      })
    })
  }
}
