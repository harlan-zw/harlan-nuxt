/**
 * Server-side requests to addresses that a customer supplies.
 *
 * `publicFetch` takes a `PublicUrl`, checks every DNS answer and every redirect,
 * and returns failures as values. `OwnDeployment` is one of them: a caller that
 * turns failures into a verdict about a Site must handle it apart from the
 * failures that the Site caused.
 */
import type { OwnDeploymentReason, PublicDestination, PublicTransport } from './egress-transport'
import type { PublicPortPolicy, PublicUrl, RefusedUrl } from './public-url'
import { isIP } from 'node:net'
import { fetchPublicDestination, findOwnDeploymentFault, resolvePublicHostname } from './egress-transport.ts'
import { parsePublicUrl } from './public-url.ts'

export type { OwnDeploymentReason, PublicDestination, PublicTransport, PublicTransportInit } from './egress-transport'
export type * from './public-url'
export { MAX_WEBHOOK_URL_LENGTH, parsePublicUrl, parseWebhookUrl } from './public-url.ts'

export const DEFAULT_PUBLIC_FETCH_TIMEOUT_MS = 30_000
export const DEFAULT_PUBLIC_FETCH_MAX_BYTES = 8 * 1024 * 1024
export const DEFAULT_PUBLIC_FETCH_MAX_REDIRECTS = 5

export type PublicEgressFailure
  = | RefusedUrl
    /** The host has no A or AAAA record. */
    | { readonly _tag: 'HostNotFound', readonly host: string }
    | { readonly _tag: 'TooManyRedirects', readonly limit: number }
    | { readonly _tag: 'ContentType', readonly value: string }
    | { readonly _tag: 'BodyTooLarge', readonly maxBytes: number }
    | { readonly _tag: 'Timeout' }
    /** The resolver, the connection, or the HTTP exchange failed. */
    | { readonly _tag: 'Transport', readonly cause: unknown }
    /** Our Worker version cannot make public requests. Never a fault of the target. */
    | { readonly _tag: 'OwnDeployment', readonly reason: OwnDeploymentReason }

/** What can end a body after the status arrived. */
export type PublicBodyFailure = Extract<PublicEgressFailure, { _tag: 'BodyTooLarge' | 'Timeout' | 'Transport' }>

/** What can stop a request before its status arrived. */
export type PublicFetchFailure = Exclude<PublicEgressFailure, { _tag: 'BodyTooLarge' }>

export type PublicFetchResult
  = | {
    readonly _tag: 'Ok'
    /** Its body rejects with a `PublicEgressError` past `maxBytes`. Read it with `readCappedText`. */
    readonly response: Response
    /** The URL that answered, after redirects. */
    readonly finalUrl: PublicUrl
  }
  | { readonly _tag: 'Err', readonly failure: PublicFetchFailure }

export type PublicBodyResult<T>
  = | { readonly _tag: 'Ok', readonly value: T }
    | { readonly _tag: 'Err', readonly failure: PublicBodyFailure }

type NetworkFailure = Extract<PublicEgressFailure, { _tag: 'Timeout' | 'Transport' }>

interface PublicFetchSharedOptions {
  /**
   * Static headers go to each hop, but `authorization`, `proxy-authorization`,
   * and `cookie` stop at the first redirect to another origin. For any other
   * secret use the function: it runs for each hop, after the policy passed.
   */
  headers?: Record<string, string> | ((url: PublicUrl) => Record<string, string> | Promise<Record<string, string>>)
  /** Covers DNS, all hops, and the body. Defaults to a 30 second timeout. */
  signal?: AbortSignal
  /** Limit on decoded body bytes. Defaults to 8 MiB. */
  maxBytes?: number
  /** Accepted media types. By default every type passes. A response without the header always passes. */
  contentTypes?: readonly string[]
  /** Port rule for each hop. Defaults to `any`. */
  ports?: PublicPortPolicy
  /** For example a service binding for a host in our own zone. The policy still runs first. */
  transport?: (url: PublicUrl) => PublicTransport | undefined
  resolveHostname?: (hostname: string) => Promise<readonly string[]>
}

export type PublicFetchOptions = PublicFetchSharedOptions & (
  | {
    method?: 'GET' | 'HEAD'
    body?: never
    /** `manual` returns the redirect response. Defaults to `{ max: 5 }`. */
    redirects?: 'manual' | { readonly max: number }
  }
  /** A body is sent once, to the host that the caller named. */
  | { method: 'POST', body: string | Uint8Array<ArrayBuffer>, redirects: 'manual' }
)

function describeFailure(failure: PublicEgressFailure): string {
  switch (failure._tag) {
    case 'RefusedUrl': return `The URL is not a public web address (${failure.reason}).`
    case 'HostNotFound': return `${failure.host} has no DNS address.`
    case 'TooManyRedirects': return `The URL redirects more than ${failure.limit} times.`
    case 'ContentType': return `The content type ${failure.value} is not accepted.`
    case 'BodyTooLarge': return `The response is larger than ${failure.maxBytes} bytes.`
    case 'Timeout': return 'The public request timed out.'
    case 'Transport': return 'The public request failed.'
    case 'OwnDeployment': return failure.reason === 'untagged-version'
      ? 'This Worker version has no public-egress-v1 release tag.'
      : 'This Worker does not set global_fetch_strictly_public.'
  }
}

/** A `PublicEgressFailure` as an `Error`, for body streams and for callers that throw. */
export class PublicEgressError extends Error {
  readonly failure: PublicEgressFailure

  constructor(failure: PublicEgressFailure) {
    super(describeFailure(failure), 'cause' in failure
      ? { cause: failure.cause }
      : undefined)
    this.name = 'PublicEgressError'
    this.failure = failure
  }
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])
const ORIGIN_BOUND_HEADERS = ['authorization', 'proxy-authorization', 'cookie']
/** The HTTP client derives these from the URL and the body. */
const FRAMING_HEADERS = ['host', 'content-length', 'transfer-encoding']

async function untilAborted<T>(start: () => Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted()
  const pending = start()
  let abort!: () => void
  const aborted = new Promise<never>((_resolve, reject) => {
    abort = () => reject(signal.reason)
    signal.addEventListener('abort', abort, { once: true })
  })
  return Promise.race([aborted, pending]).finally(() => signal.removeEventListener('abort', abort))
}

/** A caller that cancels its own request gets its own reason back. That is no verdict on the target. */
function toNetworkFailure(cause: unknown, signal: AbortSignal): NetworkFailure {
  if (!signal.aborted)
    return { _tag: 'Transport', cause }
  if (signal.reason?.name === 'TimeoutError')
    return { _tag: 'Timeout' }
  throw signal.reason
}

type DestinationResult
  = | { readonly _tag: 'Ok', readonly destination: PublicDestination }
    | { readonly _tag: 'Err', readonly failure: PublicFetchFailure }

function toDestination(address: string): PublicDestination | undefined {
  const family = isIP(address)
  return family === 4 || family === 6
    ? { address, family }
    : undefined
}

/** Every answer must be public, because Workers can connect to any of them. */
async function resolveDestination(
  url: PublicUrl,
  resolveHostname: (hostname: string) => Promise<readonly string[]>,
  signal: AbortSignal,
): Promise<DestinationResult> {
  const host = new URL(url).hostname.replace(/^\[|\]$/g, '')
  const literal = toDestination(host)
  if (literal)
    return { _tag: 'Ok', destination: literal }

  const answers = await untilAborted(() => resolveHostname(host), signal).catch((cause: unknown) => toNetworkFailure(cause, signal))
  if ('_tag' in answers)
    return { _tag: 'Err', failure: answers }

  // Workerd returns CNAME names among the A and AAAA answers (cloudflare/workerd#6886).
  const destinations = answers.map(toDestination).filter(destination => destination !== undefined)
  for (const { address, family } of destinations) {
    const addressHost = family === 6
      ? `[${address}]`
      : address
    const checked = parsePublicUrl(`http://${addressHost}/`)
    if (checked._tag === 'Err')
      return checked
  }
  const [destination] = destinations
  if (destination)
    return { _tag: 'Ok', destination }
  return {
    _tag: 'Err',
    failure: { _tag: 'HostNotFound', host },
  }
}

/** Wrap a body so that every way it can end early is a typed `PublicEgressError`. */
function limitBody(response: Response, maxBytes: number, signal: AbortSignal): Response {
  if (!response.body)
    return response
  const declaredBytes = Number(response.headers.get('content-length'))
  const reader = response.body.getReader()
  let total = 0

  function assertWithinLimit(bytes: number): void {
    if (bytes > maxBytes) {
      void releaseReader(reader)
      throw new PublicEgressError({ _tag: 'BodyTooLarge', maxBytes })
    }
  }

  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      assertWithinLimit(declaredBytes)
      const chunk = await untilAborted(() => reader.read(), signal).catch((cause: unknown) => {
        void releaseReader(reader)
        throw new PublicEgressError(toNetworkFailure(cause, signal))
      })
      if (chunk.done)
        return controller.close()
      total += chunk.value.byteLength
      assertWithinLimit(total)
      controller.enqueue(chunk.value)
    },
    cancel: reason => reader.cancel(reason),
  })
  return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers })
}

function acceptsContentType(response: Response, contentTypes: readonly string[] | undefined): boolean {
  const value = response.headers.get('content-type')
  return !contentTypes || !value || contentTypes.includes(mediaType(value))
}

/** A repeated header arrives as one comma separated value. */
function mediaType(value: string): string {
  return value.split(/[;,]/, 1)[0]!.trim().toLowerCase()
}

/**
 * Fetch a URL that a customer supplied.
 *
 * Checks our own deployment first, then the policy and every DNS answer of each
 * hop. Returns when the headers arrive. Read the body with `readCappedText` or
 * `readCappedBytes`, or release it with `cancelResponseBody`.
 *
 * Throws only when a callback in `options` throws, or when the caller aborts
 * `signal` for a reason other than a timeout.
 */
export async function publicFetch(url: PublicUrl, options: PublicFetchOptions = {}): Promise<PublicFetchResult> {
  const fault = await findOwnDeploymentFault()
  if (fault) {
    return {
      _tag: 'Err',
      failure: { _tag: 'OwnDeployment', reason: fault },
    }
  }

  const {
    method = 'GET',
    headers = {},
    maxBytes = DEFAULT_PUBLIC_FETCH_MAX_BYTES,
    ports,
    redirects = { max: DEFAULT_PUBLIC_FETCH_MAX_REDIRECTS },
    resolveHostname = resolvePublicHostname,
    signal = AbortSignal.timeout(DEFAULT_PUBLIC_FETCH_TIMEOUT_MS),
  } = options
  let leftFirstOrigin = false
  // Parsed again here, so a cast string cannot pass, and `ports` covers the first hop.
  let parsed = parsePublicUrl(url, { ports })

  for (let hop = 0; ; hop++) {
    if (parsed._tag === 'Err')
      return parsed
    const current = parsed.url

    const resolved = await resolveDestination(current, resolveHostname, signal)
    if (resolved._tag === 'Err')
      return resolved

    const hopHeaders = new Headers(typeof headers === 'function'
      ? await headers(current)
      : headers)
    for (const name of FRAMING_HEADERS)
      hopHeaders.delete(name)
    if (leftFirstOrigin && typeof headers !== 'function') {
      for (const name of ORIGIN_BOUND_HEADERS)
        hopHeaders.delete(name)
    }

    const send = options.transport?.(current) ?? fetchPublicDestination
    const init = {
      method,
      headers: hopHeaders,
      body: options.body,
      redirect: 'manual',
      signal,
    } as const
    const response = await untilAborted(() => send(current, init, resolved.destination), signal)
      .then(answer => limitBody(answer, maxBytes, signal))
      .catch((cause: unknown) => toNetworkFailure(cause, signal))
    if ('_tag' in response)
      return { _tag: 'Err', failure: response }

    const location = response.headers.get('location')
    if (redirects === 'manual' || !location || !REDIRECT_STATUSES.has(response.status)) {
      if (acceptsContentType(response, options.contentTypes))
        return { _tag: 'Ok', response, finalUrl: current }
      await cancelResponseBody(response)
      return {
        _tag: 'Err',
        failure: { _tag: 'ContentType', value: response.headers.get('content-type') ?? '' },
      }
    }

    await cancelResponseBody(response)
    if (hop >= redirects.max) {
      return {
        _tag: 'Err',
        failure: { _tag: 'TooManyRedirects', limit: redirects.max },
      }
    }
    parsed = parsePublicUrl(location, { base: current, ports })
    leftFirstOrigin ||= parsed._tag === 'Ok' && new URL(parsed.url).origin !== new URL(current).origin
  }
}

/**
 * The part of a response that the readers use. Browser Run returns a `Response`
 * whose `Headers` type does not match the DOM type.
 */
export interface CappedBodyResponse {
  readonly body: Pick<ReadableStream<Uint8Array>, 'getReader' | 'cancel'> | null
  readonly headers: { get: (name: string) => string | null }
}

/** Releasing a body is cleanup. Its failure must not hide the result that the caller already has. */
function releaseReader(source: { cancel: () => Promise<void> }): Promise<void> {
  return source.cancel().catch(() => {})
}

/**
 * Release a response that nobody will read. An unread body holds one of the six
 * connections of a Worker request.
 */
export async function cancelResponseBody(response: CappedBodyResponse): Promise<void> {
  if (response.body)
    await releaseReader(response.body)
}

function toBodyFailure(error: unknown): PublicBodyFailure {
  if (error instanceof PublicEgressError)
    return error.failure as PublicBodyFailure
  const name = error instanceof Error
    ? error.name
    : ''
  if (name === 'AbortError')
    throw error
  return name === 'TimeoutError'
    ? { _tag: 'Timeout' }
    : { _tag: 'Transport', cause: error }
}

async function readCapped(
  response: CappedBodyResponse,
  maxBytes: number,
  onChunk: (chunk: Uint8Array) => void,
): Promise<PublicBodyFailure | undefined> {
  if (!response.body)
    return undefined
  if (Number(response.headers.get('content-length')) > maxBytes) {
    await cancelResponseBody(response)
    return { _tag: 'BodyTooLarge', maxBytes }
  }
  const reader = response.body.getReader()
  let total = 0
  while (true) {
    const chunk = await reader.read().catch(toBodyFailure)
    if ('_tag' in chunk)
      return chunk
    if (chunk.done)
      return undefined
    total += chunk.value.byteLength
    if (total > maxBytes) {
      await releaseReader(reader)
      return { _tag: 'BodyTooLarge', maxBytes }
    }
    onChunk(chunk.value)
  }
}

/**
 * Read a body as bytes, up to `maxBytes`. `Content-Length` is only an early
 * refusal, because a server can omit it or lie.
 */
export async function readCappedBytes(response: CappedBodyResponse, maxBytes: number): Promise<PublicBodyResult<Uint8Array<ArrayBuffer>>> {
  const chunks: Uint8Array[] = []
  const failure = await readCapped(response, maxBytes, chunk => chunks.push(chunk))
  if (failure)
    return { _tag: 'Err', failure }
  const value = new Uint8Array(chunks.reduce((total, chunk) => total + chunk.byteLength, 0))
  let offset = 0
  for (const chunk of chunks) {
    value.set(chunk, offset)
    offset += chunk.byteLength
  }
  return { _tag: 'Ok', value }
}

/** Read a body as UTF-8 text, up to `maxBytes`. */
export async function readCappedText(response: CappedBodyResponse, maxBytes: number): Promise<PublicBodyResult<string>> {
  const decoder = new TextDecoder()
  let text = ''
  const failure = await readCapped(response, maxBytes, (chunk) => {
    text += decoder.decode(chunk, { stream: true })
  })
  return failure
    ? { _tag: 'Err', failure }
    : { _tag: 'Ok', value: text + decoder.decode() }
}
