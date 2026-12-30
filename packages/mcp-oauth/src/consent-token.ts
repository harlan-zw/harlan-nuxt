import { encodeBase64Url, verifyMcpCsrfToken } from './csrf'

/**
 * Everything that the person reviewed on the consent page.
 *
 * If a value differs between the page and the form, the approval is for another
 * request.
 */
export interface McpConsentRequest {
  readonly userId: string
  readonly clientId: string
  readonly redirectUri: string
  /** The URL of the authorization request. Its whole query is signed, in any order of parameters. */
  readonly authorizationUrl: URL
  /**
   * Each other fact on the page, or `'none'`.
   *
   * Read a fact that must not change, such as the Team, from the live session.
   * Read a list that can change, such as the Sites to connect, from hidden
   * fields of the form. Put it last, and use only what the person can still use.
   */
  readonly reviewed: 'none' | readonly [string, ...string[]]
}

export type McpConsentTokenDecision
  = | { _tag: 'Ok' }
    | {
      _tag: 'Err'
      /** `mismatch` also covers a token that this server did not sign. */
      reason: 'missing' | 'malformed' | 'mismatch' | 'expired'
    }

const MIN_SECRET_LENGTH = 32
/** Whole seconds. Milliseconds have 13 digits, and would make a token that never expires. */
const EXPIRY_PATTERN = /^[1-9]\d{0,10}$/
/** `<expiry in seconds>.<base64url of 32 bytes>` */
const TOKEN_PATTERN = /^([1-9]\d{0,10})\.([\w-]{43})$/

async function signConsentRequest(secret: string, request: McpConsentRequest, expiresAtSeconds: number): Promise<string> {
  // An empty secret is public, so anyone could sign an approval for anyone.
  if (secret.length < MIN_SECRET_LENGTH)
    throw new RangeError(`The consent token secret must have at least ${MIN_SECRET_LENGTH} characters.`)
  const encoder = new TextEncoder()
  // The label keeps this key apart from other uses of the same secret.
  const key = await crypto.subtle.importKey('raw', encoder.encode(`mcp-consent-v1:${secret}`), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
  const query = new URLSearchParams(request.authorizationUrl.search)
  query.sort()
  // JSON keeps the borders between fields, so no two requests share a message.
  const message = JSON.stringify([
    expiresAtSeconds,
    request.userId,
    request.clientId,
    request.redirectUri,
    query.toString(),
    request.reviewed,
  ])
  return encodeBase64Url(new Uint8Array(await crypto.subtle.sign('HMAC', key, encoder.encode(message))))
}

/**
 * Sign the consent page for one person and one request.
 *
 * Put the token in a hidden field of the form. Nothing is stored, so a second
 * tab cannot overwrite it, and a webview that drops cookies does not lose it.
 *
 * Throws when an argument would give a weak token: a short secret, an expiry
 * that is not whole seconds, or a URL without the `client_id` of this client.
 */
export async function createMcpConsentToken(input: {
  readonly secret: string
  readonly request: McpConsentRequest
  readonly expiresAtSeconds: number
}): Promise<string> {
  if (!EXPIRY_PATTERN.test(String(input.expiresAtSeconds)))
    throw new RangeError(`expiresAtSeconds must be whole seconds, not milliseconds. Received ${input.expiresAtSeconds}.`)
  if (input.request.authorizationUrl.searchParams.get('client_id') !== input.request.clientId)
    throw new TypeError('authorizationUrl must be the authorization request of this client.')
  return `${input.expiresAtSeconds}.${await signConsentRequest(input.secret, input.request, input.expiresAtSeconds)}`
}

/** Accept an approval only for the request that the person reviewed. */
export async function verifyMcpConsentToken(input: {
  readonly secret: string
  readonly token: string | null | undefined
  readonly request: McpConsentRequest
  readonly nowSeconds: number
}): Promise<McpConsentTokenDecision> {
  if (!input.token)
    return { _tag: 'Err', reason: 'missing' }
  const parts = TOKEN_PATTERN.exec(input.token)
  if (!parts)
    return { _tag: 'Err', reason: 'malformed' }
  const expiresAtSeconds = Number(parts[1])
  const signature = await signConsentRequest(input.secret, input.request, expiresAtSeconds)
  // The signature comes first, so a forged expiry never decides the answer.
  if (!verifyMcpCsrfToken(signature, parts[2]))
    return { _tag: 'Err', reason: 'mismatch' }
  // Written this way round, so a clock that reads NaN refuses.
  if (!(expiresAtSeconds > input.nowSeconds))
    return { _tag: 'Err', reason: 'expired' }
  return { _tag: 'Ok' }
}
