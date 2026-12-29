import { ASCII_BY_CONFUSABLE } from './confusables'

/**
 * Normalisation, which is where both of this package's real defects lived.
 *
 * A rule that compares an attacker-supplied string against a known value is
 * only as good as the normalisation in front of it. Two separate bugs came
 * from skipping it: a path compared with `===` classified `/mcp/` as "not the
 * protected resource" while the downstream router served it as one, and a
 * brand name compared with `\s*` between the words let `Acme-Cloud` through.
 * Both are the same mistake, so both normalisers live here.
 */

/**
 * Collapse a request path to the form a router will route on.
 *
 * Deliberately AGGRESSIVE. Over-classifying a path as a protocol endpoint
 * costs a bearer check on a request that then 404s. Under-classifying skips
 * the bearer check on a request the router still delivers, which is an
 * authentication bypass. Those outcomes are not symmetric, so every variant a
 * router might fold onto an endpoint must fold here too:
 *
 *   /mcp/  //mcp  /./mcp  /a/../mcp  /mcp%2F  /mcp;x
 *
 * Percent-decoding runs first, because `%2F` is a slash to some routers and a
 * literal to others, and the safe reading is the one that matches.
 */
export function normalizeMcpPath(path: string): string {
  // Query and fragment go FIRST, before decoding, so a percent-encoded `?`
  // inside a real path segment cannot truncate the path. `event.path` in h3
  // and a raw request target both carry the query string, so an adopter who
  // passes either one straight in would otherwise have `/mcp?x=1` classify as
  // Ignore: the same bypass class this normaliser exists to close.
  const withoutQuery = path.split(/[?#]/)[0] ?? ''
  let decoded = withoutQuery
  try {
    decoded = decodeURIComponent(withoutQuery)
  }
  catch {
    // A malformed escape is not a reason to skip normalisation; the rest of
    // the pipeline still has to run against something. The raw path is the
    // honest fallback and it cannot match an endpoint by accident.
  }
  // A NUL or control character never appears in a legitimate path and is a
  // classic truncation trick against whatever parses the value next.
  // Control characters are STRIPPED rather than treated as terminators. No JS
  // router truncates on NUL, so `/mcp%00x` normalises to `/mcpx` and is
  // correctly not the endpoint. A runtime that did truncate would serve `/mcp`,
  // and this module's own asymmetry doctrine would then want the truncating
  // reading; the choice is recorded here rather than left implicit.
  // eslint-disable-next-line no-control-regex
  const cleaned = decoded.replaceAll(/[\0-\x1F\x7F]/g, '')
  const segments: string[] = []
  // A backslash is a segment separator to WHATWG `new URL()` for special
  // schemes, so a caller passing a raw request target must fold it here to
  // agree with a caller passing `new URL(req.url).pathname`.
  for (const segment of cleaned.replaceAll('\\', '/').split('/')) {
    // `;x` is a path parameter, which some routers strip before matching.
    // A path parameter (`;jsessionid=…`) is stripped by some routers before
    // matching. Surrounding whitespace is trimmed by others.
    const bare = (segment.split(';')[0] ?? '').trim()
    if (bare === '' || bare === '.')
      continue
    if (bare === '..') {
      segments.pop()
      continue
    }
    segments.push(bare)
  }
  return `/${segments.join('/')}`
}

/**
 * Reduce a name to a comparison skeleton.
 *
 * Compare two results. Never show one: `Acme Cloud` becomes `acrnecloud`,
 * because `rn` looks like `m`. These all reduce to that same skeleton:
 * `Acme-Cloud`, `Acme_Cloud`, `Acme.Cloud`, `Acme|Cloud`, the full-width
 * spelling, a zero-width space between the words, an accented `A`, a Cyrillic
 * `\u0430`, and `Acme C1oud`. The steps, in order and each load-bearing:
 *
 * 1. Characters that look like ASCII become ASCII (Unicode UTS #39 data).
 * 2. NFKD folds compatibility forms onto ASCII, and splits a precomposed
 *    letter into its base plus a combining mark (NFKC would leave `A-acute`
 *    whole, so the mark strip below would find nothing).
 * 3. Combining marks (`\p{M}`), format and control characters (`\p{Cf}`,
 *    `\p{Cc}`) go: a diacritic is no disguise, and a zero-width space, word
 *    joiner or bidi override is invisible on a consent page.
 * 4. Case folds, with the lookalikes folded before and after it. A Greek
 *    capital Nu looks like `N`, but a small nu looks like `v`.
 * 5. Everything that is not a letter or a number goes, which covers the
 *    separators that a `\s*` join misses.
 * 6. `i` becomes `l`, as a capital `I` did in step 1. Without it a brand in
 *    capitals would differ from the same brand in lower case.
 */
export function mcpNameSkeleton(value: string): string {
  const plain = foldConfusables(value)
    .normalize('NFKD')
    .replaceAll(/[\p{M}\p{Cf}\p{Cc}]/gu, '')
  return foldConfusables(foldConfusables(plain).toLowerCase())
    .replaceAll(/[^\p{L}\p{N}]/gu, '')
    .replaceAll('i', 'l')
}

function foldConfusables(value: string): string {
  return Array.from(value, character => ASCII_BY_CONFUSABLE.get(character) ?? character).join('')
}

/**
 * True when `host` is `root` or a subdomain of it.
 *
 * Anchored on a dot on purpose. The obvious `host.endsWith(root)` gives
 * `evilclaude.ai` the `claude.ai` treatment, and that predicate is the one an
 * adopter is most likely to write by hand, which is why it ships here.
 */
export function isMcpHostOwnedBy(host: string, roots: readonly string[]): boolean {
  const normalized = normalizeHost(host)
  return roots.some((root) => {
    const owner = normalizeHost(root)
    // A blank root would match every host, including the empty hostname a
    // non-special client id such as `urn:foo:bar` parses to, which then read
    // as first-party. Same mistake `assessMcpClientName` guards for a blank
    // reserved name.
    if (owner === '')
      return false
    return normalized === owner || normalized.endsWith(`.${owner}`)
  })
}

/**
 * Lower-case, and drop the dots that carry no meaning at either end.
 *
 * A leading dot is the natural way to write a wildcard root (`.example.com`),
 * and without stripping it `ownedHosts` written that way is dead config: every
 * first-party client silently reads as unverified.
 */
function normalizeHost(value: string): string {
  return value.trim().toLowerCase().replace(/^\.+/, '').replace(/\.+$/, '')
}
