import { encodeBase64Url, verifyMcpCsrfToken } from './csrf'

/**
 * Everything that the person reviewed on the consent page.
 *
 * Pass the same values when you render the page and when the form returns. If
 * one of them changed, the approval is for another request.
 */
export interface McpConsentRequest {
  readonly userId: string
  readonly clientId: string
  readonly redirectUri: string
  /** The complete query of the authorization request, with its parameters in a stable order. */
  readonly authorizationQuery: string
  /** Each other fact on the page, such as a Team or the Sites to connect. `[]` when there is none. */
  readonly reviewed: readonly string[]
}

export type McpConsentTokenDecision
  = | { _tag: 'Ok' }
    | {
      _tag: 'Err'
      /** `mismatch` also covers a token that this server did not sign. */
      reason: 'missing' | 'malformed' | 'mismatch' | 'expired'
    }

const MIN_SECRET_LENGTH = 32
/** `<expiry in seconds>.<base64url of 32 bytes>` */
const TOKEN_PATTERN = /^(\d{1,15})\.([\w-]{43})$/

async function signConsentRequest(secret: string, request: McpConsentRequest, expiresAtSeconds: number): Promise<string> {
  // An empty secret is public, so anyone could sign an approval for anyone.
  if (secret.length < MIN_SECRET_LENGTH)
    throw new RangeError(`The consent token secret must have at least ${MIN_SECRET_LENGTH} characters.`)
  const encoder = new TextEncoder()
  // The label keeps this key apart from other uses of the same secret.
  const key = await crypto.subtle.importKey('raw', encoder.encode(`mcp-consent-v1:${secret}`), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
  // JSON keeps the borders between fields, so no two requests share a message.
  const message = JSON.stringify([
    expiresAtSeconds,
    request.userId,
    request.clientId,
    request.redirectUri,
    request.authorizationQuery,
    request.reviewed,
  ])
  return encodeBase64Url(new Uint8Array(await crypto.subtle.sign('HMAC', key, encoder.encode(message))))
}

/**
 * Sign the consent page for one person and one request.
 *
 * Put the token in a hidden field of the form. Nothing is stored, so a second
 * tab cannot overwrite it, and a webview that drops cookies does not lose it.
 */
export async function createMcpConsentToken(input: {
  readonly secret: string
  readonly request: McpConsentRequest
  readonly expiresAtSeconds: number
}): Promise<string> {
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
  if (expiresAtSeconds <= input.nowSeconds)
    return { _tag: 'Err', reason: 'expired' }
  return { _tag: 'Ok' }
}
