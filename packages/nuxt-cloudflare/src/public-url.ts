/**
 * Public URL policy for addresses that a customer supplies.
 *
 * Free of Node and Workers imports, so a browser form and a shared contract can
 * apply the same rule as the server. `@harlan-zw/nuxt-cloudflare/egress` fetches
 * what this file mints.
 */

declare const publicUrl: unique symbol

/**
 * A serialized `http:` or `https:` URL that passed the public host policy.
 *
 * Only `parsePublicUrl` and `parseWebhookUrl` mint one. It is a string and not a
 * `URL` because a `URL` is mutable: a caller could change its host and keep the
 * brand.
 *
 * It proves the name only. `publicFetch` checks every DNS answer behind it.
 */
export type PublicUrl = string & { readonly [publicUrl]: true }

export type RefusedUrlReason
  = | 'invalid'
    | 'scheme'
    | 'credentials'
    | 'port'
    | 'internal-host'
    | 'private-address'

export interface RefusedUrl {
  readonly _tag: 'RefusedUrl'
  readonly reason: RefusedUrlReason
}

/** `default` accepts ports 80 and 443 only. */
export type PublicPortPolicy = 'any' | 'default'

export interface ParsePublicUrlOptions {
  /** Resolve a relative URL, for example a `Location` header, against this URL. */
  base?: PublicUrl
  /** Defaults to `any`. */
  ports?: PublicPortPolicy
}

export type PublicUrlResult
  = | { readonly _tag: 'Ok', readonly url: PublicUrl }
    | { readonly _tag: 'Err', readonly failure: RefusedUrl }

const INTERNAL_HOST_SUFFIXES = [
  '.corp',
  '.home',
  '.home.arpa',
  '.internal',
  '.intranet',
  '.lan',
  '.local',
  '.localdomain',
  '.localhost',
]

const IPV4_LITERAL_RE = /^\d+\.\d+\.\d+\.\d+$/

function refuse(reason: RefusedUrlReason): PublicUrlResult {
  return {
    _tag: 'Err',
    failure: { _tag: 'RefusedUrl', reason },
  }
}

function toUrl(raw: string, base: string | undefined): URL | undefined {
  try {
    return new URL(raw, base)
  }
  catch {
    return undefined
  }
}

/** The WHATWG parser already turned decimal, hex, octal, and short forms into a dotted quad. */
function isPublicIpv4(host: string): boolean {
  const [a = 0, b = 0, c = 0] = host.split('.').map(Number)
  return !(
    a === 0
    || a === 10
    || a === 127
    || a >= 224
    || (a === 100 && b >= 64 && b <= 127)
    || (a === 169 && b === 254)
    || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && b === 0 && (c === 0 || c === 2))
    || (a === 192 && b === 168)
    || (a === 198 && (b === 18 || b === 19))
    || (a === 198 && b === 51 && c === 100)
    || (a === 203 && b === 0 && c === 113)
  )
}

/**
 * Accepts global unicast (`2000::/3`) only. That one rule refuses loopback,
 * IPv4-mapped, NAT64, unique local, link local, and multicast addresses. The
 * exceptions are the special blocks inside it: IETF assignments with Teredo
 * (`2001::/23`), documentation (`2001:db8::/32`, `3fff::/20`), and 6to4
 * (`2002::/16`), which can carry a private IPv4 address.
 */
function isPublicIpv6(host: string): boolean {
  const [first = 0, second = 0] = host.split(':', 2).map(group => Number.parseInt(group || '0', 16))
  return (first & 0xE000) === 0x2000
    && !(first === 0x2001 && (second < 0x0200 || second === 0x0DB8))
    && first !== 0x2002
    && !(first === 0x3FFF && second < 0x1000)
}

/** The host as the policy reads it: no brackets, and no trailing root dot. */
function policyHost(url: URL): string {
  return url.hostname.replace(/^\[|\]$/g, '').replace(/\.+$/, '')
}

function isIpLiteral(host: string): boolean {
  return host.includes(':') || IPV4_LITERAL_RE.test(host)
}

/** The only way to turn untrusted text into a `PublicUrl`. */
export function parsePublicUrl(raw: string, options: ParsePublicUrlOptions = {}): PublicUrlResult {
  const url = toUrl(raw, options.base)
  if (!url)
    return refuse('invalid')
  if (url.protocol !== 'http:' && url.protocol !== 'https:')
    return refuse('scheme')
  if (url.username || url.password)
    return refuse('credentials')
  if (options.ports === 'default' && !['', '80', '443'].includes(url.port))
    return refuse('port')

  const host = policyHost(url)
  if (isIpLiteral(host)) {
    if (!(host.includes(':')
      ? isPublicIpv6(host)
      : isPublicIpv4(host))) {
      return refuse('private-address')
    }
  }
  else if (!host.includes('.') || INTERNAL_HOST_SUFFIXES.some(suffix => host.endsWith(suffix))) {
    return refuse('internal-host')
  }

  return { _tag: 'Ok', url: url.href as PublicUrl }
}

export type WebhookProvider = 'public' | 'slack' | 'discord'

export type WebhookUrlResult
  = | { readonly _tag: 'Ok', readonly url: PublicUrl }
    /** `reason` completes the sentence "This webhook URL ...". */
    | { readonly _tag: 'Err', readonly reason: string }

export const MAX_WEBHOOK_URL_LENGTH = 2048

const WEBHOOK_REFUSALS: Record<RefusedUrlReason, string> = {
  'invalid': 'is not a valid URL',
  'scheme': 'must use https',
  'credentials': 'must not include credentials',
  'port': 'must use the default https port',
  'internal-host': 'must use a public DNS name',
  'private-address': 'must use a public DNS name, not an IP address',
}

const WEBHOOK_PROVIDERS = {
  slack: { name: 'Slack', host: /^hooks\.slack(?:-gov)?\.com$/, path: '/services/' },
  discord: { name: 'Discord', host: /^(?:(?:canary|ptb)\.)?discord(?:app)?\.com$/, path: '/api/webhooks/' },
}

/**
 * Parse the delivery target of an outbound webhook. Stricter than
 * `parsePublicUrl`: a receiver has a DNS name and a certificate, so `http:` and
 * every IP literal are refused. The result has no fragment.
 *
 * Run it when you save the URL, and again when you send: a saved row can be
 * older than the rule.
 */
export function parseWebhookUrl(raw: string, provider: WebhookProvider): WebhookUrlResult {
  const trimmed = raw.trim()
  if (trimmed.length > MAX_WEBHOOK_URL_LENGTH)
    return { _tag: 'Err', reason: `must have ${MAX_WEBHOOK_URL_LENGTH} characters or less` }

  const parsed = parsePublicUrl(trimmed)
  if (parsed._tag === 'Err')
    return { _tag: 'Err', reason: WEBHOOK_REFUSALS[parsed.failure.reason] }

  const url = new URL(parsed.url)
  if (url.protocol !== 'https:')
    return { _tag: 'Err', reason: WEBHOOK_REFUSALS.scheme }
  if (isIpLiteral(policyHost(url)))
    return { _tag: 'Err', reason: WEBHOOK_REFUSALS['private-address'] }

  if (provider !== 'public') {
    if (url.port)
      return { _tag: 'Err', reason: WEBHOOK_REFUSALS.port }
    const { name, host, path } = WEBHOOK_PROVIDERS[provider]
    if (!host.test(url.hostname) || !url.pathname.startsWith(path))
      return { _tag: 'Err', reason: `must be a ${name} incoming webhook URL` }
  }

  url.hash = ''
  return { _tag: 'Ok', url: url.href as PublicUrl }
}
