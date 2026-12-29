import { readMcpUrl } from './client-identity'

/**
 * Response headers a consent page must carry.
 *
 * The page holds a CSRF secret and names the account a grant will open, so it
 * must never be stored by a shared cache, and its form must reach only this
 * server and the redirects that follow the approval.
 */

export type McpConsentFormActionDecision
  = | { _tag: 'Ok', formAction: string }
    | { _tag: 'Err', reason: 'unparseable_redirect_uri' }

/** Schemes that never open a native app. The Cloudflare provider refuses the same list. */
const UNSAFE_CALLBACK_SCHEMES = new Set([
  'javascript:',
  'data:',
  'vbscript:',
  'file:',
  'mailto:',
  'blob:',
])

/** Scheme, a registrable host or a bracketed IPv6 literal, optional port. */
const SAFE_ORIGIN_PATTERN = /^https?:\/\/(?:[\w.-]+|\[[0-9a-f:.]+\])(?::\d{1,5})?$/i

/**
 * The CSP `form-action` value for a consent page.
 *
 * The form posts to this server, and this server answers with a redirect to
 * the client's callback. Chrome applies `form-action` to every redirect hop, so
 * `'self'` alone blocks the approval. A web callback can redirect again:
 * chatgpt.com relays the code to platform.openai.com. This server cannot know
 * those hops, so a web callback also allows every https origin. A native
 * callback leaves the browser, so it allows only its own scheme.
 */
export function createMcpConsentFormAction(redirectUri: string): McpConsentFormActionDecision {
  const url = readMcpUrl(redirectUri)
  if (!url)
    return { _tag: 'Err', reason: 'unparseable_redirect_uri' }
  if (UNSAFE_CALLBACK_SCHEMES.has(url.protocol))
    return { _tag: 'Ok', formAction: '\'self\'' }
  if (url.protocol === 'https:')
    return { _tag: 'Ok', formAction: '\'self\' https:' }
  if (url.protocol !== 'http:')
    return { _tag: 'Ok', formAction: `'self' ${url.protocol}` }
  // A comma in a Content-Security-Policy value splits it into TWO policies,
  // and WHATWG permits `"` and `,` in a host, so a registered callback could
  // corrupt the header and silently void the allowance. Anything outside the
  // host charset falls back to the safe floor rather than being emitted.
  if (!SAFE_ORIGIN_PATTERN.test(url.origin))
    return { _tag: 'Ok', formAction: '\'self\'' }
  return { _tag: 'Ok', formAction: `'self' ${url.origin} https:` }
}

export function createMcpConsentCacheControl(): string {
  return 'private, no-store, no-transform'
}
