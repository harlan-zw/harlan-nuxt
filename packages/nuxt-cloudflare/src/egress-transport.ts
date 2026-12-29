import type { RequestOptions } from 'node:https'
import type { Duplex } from 'node:stream'
import type { PublicUrl } from './public-url'
import { resolve4, resolve6 } from 'node:dns/promises'
import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { isIP } from 'node:net'
import { Readable } from 'node:stream'
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib'

/** The address that passed the policy. A transport must connect to this one. */
export interface PublicDestination {
  readonly address: string
  readonly family: 4 | 6
}

export interface PublicTransportInit {
  readonly method: 'GET' | 'HEAD' | 'POST'
  readonly headers: Headers
  readonly body?: string | Uint8Array<ArrayBuffer>
  readonly redirect: 'manual'
  readonly signal: AbortSignal
}

/** Sends one hop. It must not follow a redirect. */
export type PublicTransport = (
  url: PublicUrl,
  init: PublicTransportInit,
  destination: PublicDestination,
) => Promise<Response>

/**
 * Why this Worker version cannot make public requests.
 *
 * - `private-network-allowed`: the `global_fetch_strictly_public` flag is off.
 * - `untagged-version`: the version has no release tag. A preview, a local
 *   Miniflare run, and a version made by a direct secret change have none.
 */
export type OwnDeploymentReason = 'private-network-allowed' | 'untagged-version'

const RELEASE_TAG_RE = /^public-egress-v1-[a-f0-9]{40}$/

function isCloudflareWorkers(): boolean {
  return typeof navigator !== 'undefined' && navigator.userAgent === 'Cloudflare-Workers'
}

/**
 * Workers cannot pin a checked address: `fetch` resolves the name again. The
 * runtime refuses a private peer only when `global_fetch_strictly_public` is on.
 * Miniflare exposes the same flag over an unrestricted network, so the flag
 * alone proves nothing. The release tag exists only on a production deployment.
 */
export async function findOwnDeploymentFault(): Promise<OwnDeploymentReason | undefined> {
  if (!isCloudflareWorkers())
    return undefined
  const runtime: { compatibilityFlags?: Record<string, boolean> } | undefined = Reflect.get(globalThis, 'Cloudflare')
  if (runtime?.compatibilityFlags?.global_fetch_strictly_public !== true)
    return 'private-network-allowed'
  // Node has no such module, so load it only inside Workers.
  const { env } = await import('cloudflare:workers')
  const metadata: { tag?: unknown } | undefined = Reflect.get(env, 'CF_VERSION_METADATA')
  return typeof metadata?.tag === 'string' && RELEASE_TAG_RE.test(metadata.tag)
    ? undefined
    : 'untagged-version'
}

/** One address family can have no record. Any other resolver failure rejects. */
export async function resolvePublicHostname(hostname: string): Promise<string[]> {
  const answers = await Promise.allSettled([
    resolve4(hostname),
    resolve6(hostname),
  ])
  return answers.flatMap((answer) => {
    if (answer.status === 'fulfilled')
      return answer.value
    const code: unknown = answer.reason?.code
    if (code === 'ENODATA' || code === 'ENOTFOUND')
      return []
    throw answer.reason
  })
}

const DECODERS = new Map<string, () => Duplex>([
  ['br', createBrotliDecompress],
  ['deflate', createInflate],
  ['gzip', createGunzip],
])

const NULL_BODY_STATUSES = new Set([204, 205, 304])

function fetchPinnedAddress(url: PublicUrl, init: PublicTransportInit, destination: PublicDestination): Promise<Response> {
  const target = new URL(url)
  const headers = new Headers(init.headers)
  headers.set('accept-encoding', 'identity')
  const options: RequestOptions = {
    method: init.method,
    headers: Object.fromEntries(headers),
    signal: init.signal,
    agent: false,
    family: destination.family,
    servername: isIP(target.hostname.replace(/^\[|\]$/g, ''))
      ? ''
      : target.hostname,
    // No second DNS lookup occurs between the check and the connection.
    lookup: (_hostname, _options, callback) => callback(null, destination.address, destination.family),
  }

  return new Promise<Response>((resolve, reject) => {
    const send = target.protocol === 'https:'
      ? httpsRequest
      : httpRequest
    const outgoing = send(target, options, (incoming) => {
      const status = incoming.statusCode ?? 502
      const responseHeaders = new Headers()
      for (const [name, value] of Object.entries(incoming.headers)) {
        for (const entry of [value ?? []].flat())
          responseHeaders.append(name, entry)
      }
      try {
        if (init.method === 'HEAD' || NULL_BODY_STATUSES.has(status)) {
          incoming.resume()
          resolve(new Response(null, { status, headers: responseHeaders }))
          return
        }
        // A server can ignore `identity`, so decode what it sends.
        const decoder = DECODERS.get(responseHeaders.get('content-encoding')?.toLowerCase() ?? '')?.()
        if (decoder) {
          incoming.on('error', error => decoder.destroy(error))
          decoder.on('close', () => incoming.destroy())
        }
        const body = Readable.toWeb(decoder
          ? incoming.pipe(decoder)
          : incoming) as ReadableStream<Uint8Array<ArrayBuffer>>
        resolve(new Response(body, { status, headers: responseHeaders }))
      }
      catch (error) {
        // `Response` refuses a status outside 200 to 599, for example 999.
        incoming.destroy()
        reject(error)
      }
    })
    outgoing.on('error', reject)
    outgoing.end(init.body)
  })
}

export const fetchPublicDestination: PublicTransport = (url, init, destination) =>
  isCloudflareWorkers()
    ? fetch(url, init)
    : fetchPinnedAddress(url, init, destination)
