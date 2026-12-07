import type { CacheDecision, HtmlCacheMode } from '../utils/workers-cache'
import type { HeaderEvent } from './headers'
import { defineNitroPlugin, useRuntimeConfig } from '#nuxt-cloudflare/nitro'
import {
  clampSharedCacheSeconds,
  NO_STORE_BROWSER,
  NO_STORE_EDGE,
  resolveHtmlCacheGuarantee,
  responseCacheDecision,
  sharedCacheSeconds,
  statedPolicy,
  varyIsSatisfiable,
} from '../utils/workers-cache'
import { areHeadersSent, getHeader, getResponseHeader, getResponseStatus, setResponseHeader } from './headers'

/**
 * One warning per route per isolate, bounded.
 *
 * Keyed on the pathname with the query removed, because `event.path` carries
 * it: `?ref=1` and `?ref=2` are the same route and used to be two warnings, on
 * a registry with an unbounded supply of query strings. The cap stops a
 * long-lived isolate accumulating keys for every path it ever served.
 */
const warned = new Set<string>()
const WARN_LIMIT = 200

function warnOnce(kind: string, path: string, message: string): void {
  const key = `${kind}:${path.split('?')[0]}`
  if (warned.has(key))
    return
  if (warned.size >= WARN_LIMIT)
    return
  warned.add(key)
  console.warn(`[nuxt-cloudflare] ${message}`)
}

/**
 * Credentials that personalise a response without being a session cookie.
 *
 * Cloudflare Access service tokens and plain API keys both authenticate a
 * request while leaving `Authorization` empty, so a check on that header alone
 * would publish an authenticated document to a shared cache.
 */
const CREDENTIAL_HEADERS = [
  'cookie',
  'authorization',
  'proxy-authorization',
  'cf-access-jwt-assertion',
  'cf-access-client-id',
  'x-api-key',
] as const

function isAuthenticated(event: HeaderEvent): boolean {
  return CREDENTIAL_HEADERS.some(name => Boolean(getHeader(event, name)))
}

const DOCUMENT_TYPE_RE = /^(?:text\/html|application\/xhtml\+xml)\s*(?:;|$)/i

function isDocumentResponse(event: HeaderEvent): boolean {
  const type = getResponseHeader(event, 'content-type')
  return typeof type === 'string' && DOCUMENT_TYPE_RE.test(type)
}

const NON_FATAL_ERROR_TAGS = new Set(['cache', 'response'])

function isInternalErrorPathname(path: string): boolean {
  const pathname = path.split('?')[0] ?? ''
  return pathname === '/__nuxt_error' || pathname.endsWith('/__nuxt_error')
}

function setNoStoreHeaders(event: HeaderEvent): void {
  setResponseHeader(event, 'cache-control', NO_STORE_BROWSER)
  setResponseHeader(event, 'cloudflare-cdn-cache-control', NO_STORE_EDGE)
  if (getResponseHeader(event, 'cdn-cache-control'))
    setResponseHeader(event, 'cdn-cache-control', NO_STORE_EDGE)
}

export default defineNitroPlugin((nitroApp) => {
  // The floor, before routing. Workers Cache treats a headerless 200 as
  // cacheable for two hours, so every response needs a policy, including the
  // ones that never reach `beforeResponse`: nitro's error renderer and
  // `sendRedirect` both call `send()`, which marks the event handled and skips
  // that hook. A floor set here is the only thing they inherit.
  //
  // Only the browser header. Cloudflare reads `Cloudflare-CDN-Cache-Control`
  // ahead of `Cache-Control` and falls back to it when absent, so this already
  // closes the edge. Writing the edge header too would defeat the whole change:
  // a route rule setting only `cache-control` would be honoured and then
  // overruled by our own value in the higher-precedence header. Leaving it
  // untouched also means its presence later can only mean the app set it.
  nitroApp.hooks.hook('request', (event: HeaderEvent) => {
    setResponseHeader(event, 'cache-control', NO_STORE_BROWSER)
  })

  // Nitro 2's error renderer calls `send()` directly and skips `beforeResponse`.
  // A route rule (`edgeCache(...)`) runs before middleware or handlers and can
  // leave `Cloudflare-CDN-Cache-Control: public, max-age=...` on the response
  // while the error renderer only rewrites `cache-control` to `no-cache`.
  // Clear shared-cache headers on request-terminating errors so neither Nitro 2
  // nor Nitro 3 can publish an error response to Cloudflare's edge cache.
  nitroApp.hooks.hook('error', (_error, context) => {
    const tags = context?.tags
    if (Array.isArray(tags) && tags.some(tag => NON_FATAL_ERROR_TAGS.has(tag)))
      return
    const event = context?.event as (HeaderEvent & { res?: { errHeaders?: Headers } }) | undefined
    if (!event || areHeadersSent(event))
      return
    setNoStoreHeaders(event)
    if ('res' in event && event.res?.errHeaders instanceof Headers) {
      event.res.errHeaders.set('cache-control', NO_STORE_BROWSER)
      event.res.errHeaders.set('cloudflare-cdn-cache-control', NO_STORE_EDGE)
      if (event.res.errHeaders.has('cdn-cache-control'))
        event.res.errHeaders.set('cdn-cache-control', NO_STORE_EDGE)
    }
  })

  // Deliberately no `render:response` hook. That hook is handed a plain headers
  // object with no event, so it cannot see what a route rule set, and the
  // previous version overwrote unconditionally for exactly that reason.

  nitroApp.hooks.hook('beforeResponse', (event: HeaderEvent) => {
    if (isInternalErrorPathname(event.path)) {
      setNoStoreHeaders(event)
      return
    }

    const config = useRuntimeConfig()
    const mode = (config.nuxtCloudflare?.htmlCacheMode ?? 'auto') as HtmlCacheMode

    const cfEdge = getResponseHeader(event, 'cloudflare-cdn-cache-control') || undefined
    const cdnEdge = getResponseHeader(event, 'cdn-cache-control') || undefined
    const browser = getResponseHeader(event, 'cache-control') || undefined
    // The floor is ours, so a response still carrying it has said nothing.
    const appBrowser = browser === NO_STORE_BROWSER
      ? undefined
      : browser
    const edge = cfEdge ?? cdnEdge
    const carrierHeader = cfEdge
      ? 'cloudflare-cdn-cache-control'
      : cdnEdge
        ? 'cdn-cache-control'
        : 'cache-control'
    const carrier = edge ?? appBrowser
    const status = getResponseStatus(event)

    // On error responses, inspect every cache header so a higher-precedence
    // `no-store` (or empty value) cannot hide a leaked `public` directive in
    // `cdn-cache-control` or `cache-control`.
    let requestedSeconds = sharedCacheSeconds(carrier)
    let activeCarrierHeader = carrierHeader
    let activeCarrierValue = carrier
    if (status >= 400 && requestedSeconds === null) {
      const candidates: Array<[string, string | undefined]> = [
        ['cloudflare-cdn-cache-control', cfEdge],
        ['cdn-cache-control', cdnEdge],
        ['cache-control', appBrowser],
      ]
      for (const [name, value] of candidates) {
        const seconds = sharedCacheSeconds(value)
        if (seconds !== null) {
          requestedSeconds = seconds
          activeCarrierHeader = name
          activeCarrierValue = value
          break
        }
      }
    }

    const isDocument = isDocumentResponse(event)
    const authenticated = isAuthenticated(event)
    const setsCookie = Boolean(getResponseHeader(event, 'set-cookie'))
    const vary = getResponseHeader(event, 'vary') as string | undefined
    const decision: CacheDecision = responseCacheDecision({
      mode,
      guarantee: resolveHtmlCacheGuarantee(config.htmlCacheCapabilities),
      isDocument,
      stated: statedPolicy(name => (name === 'cache-control'
        ? appBrowser
        : getResponseHeader(event, name))),
      requestedSeconds,
      status,
      authenticated,
      setsCookie,
      vary,
    })

    if (decision._tag === 'leave')
      return

    if (decision._tag === 'floor') {
      setNoStoreHeaders(event)
      return
    }

    if (decision._tag === 'clamp') {
      // Lower every header that carries a lifetime. Rewriting only the one the
      // decision read would leave the other over-long, and the browser header
      // is the one reaching caches that never learn about a deploy.
      if (cfEdge) {
        setResponseHeader(event, 'cloudflare-cdn-cache-control', clampSharedCacheSeconds(String(cfEdge), decision.toSeconds))
      }
      if (cdnEdge) {
        setResponseHeader(event, 'cdn-cache-control', clampSharedCacheSeconds(String(cdnEdge), decision.toSeconds))
      }
      if (appBrowser) {
        setResponseHeader(event, 'cache-control', clampSharedCacheSeconds(String(appBrowser), decision.toSeconds))
      }
      warnOnce(
        'clamp',
        event.path,
        `Route ${event.path.split('?')[0]} asked to be cached for ${decision.fromSeconds}s. ${decision.by} covers ${decision.toSeconds}s. The value was lowered.`,
      )
      return
    }

    // The only outcome that took something the app asked for. Suggest `html: 'app'`
    // only when that setting could actually keep the header.
    const configurableOverride = isDocument && status === 200 && !authenticated && !setsCookie && varyIsSatisfiable(vary)
    const hint = configurableOverride ? ' To keep your value, set `nuxtCloudflare.workersCache.html: \'app\'`.' : ''
    warnOnce(
      'override',
      event.path,
      `The response for ${event.path.split('?')[0]} set \`${activeCarrierHeader}: ${String(activeCarrierValue)}\`. Workers Cache replaced it because ${decision.reason}.${hint}`,
    )
    setNoStoreHeaders(event)
  })
})
