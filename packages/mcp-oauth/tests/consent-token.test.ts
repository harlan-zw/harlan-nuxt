import type { McpConsentRequest } from '../src/index'
import { describe, expect, it } from 'vitest'
import { createMcpConsentToken, verifyMcpConsentToken } from '../src/index'

const secret = 'a-session-password-of-32-letters'
const request: McpConsentRequest = {
  userId: 'u_1',
  clientId: 'client-1',
  redirectUri: 'https://claude.ai/api/mcp/auth_callback',
  authorizationUrl: new URL('https://acme.example/oauth/authorize?client_id=client-1&scope=mcp%3Aread&state=s1'),
  reviewed: ['team_1', 'https://example.com/'],
}
const expiresAtSeconds = 1_800_000_000
const token = await createMcpConsentToken({ secret, request, expiresAtSeconds })

function authorize(query: string): URL {
  return new URL(`https://acme.example/oauth/authorize?${query}`)
}

function verify(changes: Partial<Parameters<typeof verifyMcpConsentToken>[0]> = {}) {
  return verifyMcpConsentToken({
    secret,
    request,
    token,
    nowSeconds: expiresAtSeconds - 1,
    ...changes,
  })
}

describe('consent token', () => {
  it('accepts the request that the person reviewed, until it expires', async () => {
    expect(await verify()).toEqual({ _tag: 'Ok' })
    expect(await verify({ nowSeconds: expiresAtSeconds })).toEqual({ _tag: 'Err', reason: 'expired' })
  })

  it.each<[string, Partial<McpConsentRequest>]>([
    [
      'another person',
      { userId: 'u_2' },
    ],
    [
      'another client',
      { clientId: 'client-2' },
    ],
    [
      'another callback',
      { redirectUri: 'https://evil.example/cb' },
    ],
    [
      'a wider scope',
      {
        authorizationUrl: authorize('client_id=client-1&scope=mcp%3Awrite&state=s1'),
      },
    ],
    [
      'another state',
      {
        authorizationUrl: authorize('client_id=client-1&scope=mcp%3Aread&state=s2'),
      },
    ],
    [
      'one more parameter',
      {
        authorizationUrl: authorize('client_id=client-1&scope=mcp%3Aread&state=s1&resource=x'),
      },
    ],
    [
      'another Team',
      {
        reviewed: ['team_2', 'https://example.com/'],
      },
    ],
    [
      'one more Site',
      {
        reviewed: ['team_1', 'https://example.com/', 'https://b.example/'],
      },
    ],
    [
      'nothing else to review',
      { reviewed: 'none' },
    ],
    [
      'the same text in other fields',
      {
        reviewed: ['team_1https://example.com/', ''],
      },
    ],
    [
      'text moved between fields',
      { userId: 'u_', clientId: '1client-1' },
    ],
  ])('refuses %s', async (_label, changes) => {
    expect(await verify({
      request: {
        ...request,
        ...changes,
      },
    })).toEqual({ _tag: 'Err', reason: 'mismatch' })
  })

  it('refuses a token with a later expiry, and a token from another server', async () => {
    expect(await verify({
      token: token.replace('18', '19'),
      nowSeconds: expiresAtSeconds + 1,
    })).toEqual({ _tag: 'Err', reason: 'mismatch' })
    expect(await verify({ secret: 'another-session-password-32-lett' })).toEqual({ _tag: 'Err', reason: 'mismatch' })
  })

  it.each([undefined, null, ''])('names a missing token: %j', async (missing) => {
    expect(await verify({ token: missing })).toEqual({ _tag: 'Err', reason: 'missing' })
  })

  it.each([
    '1800000000',
    '1800000000.',
    '.abc',
    `${token}=`,
    `-${token}`,
    // A second text of one token would pass a rule that claims each token once.
    `0${token}`,
    `1e9.${token.slice(11)}`,
    // Milliseconds in place of seconds: the token would live for 50,000 years.
    `1800000000000.${token.slice(11)}`,
  ])('names a malformed token: %s', async (malformed) => {
    expect(await verify({ token: malformed })).toEqual({ _tag: 'Err', reason: 'malformed' })
  })

  it('needs no escaping in a form field', () => {
    expect(token).toMatch(/^[\w.-]+$/)
  })

  it('reads the parameters of the URL in any order', async () => {
    expect(await verify({
      request: {
        ...request,
        authorizationUrl: authorize('state=s1&scope=mcp%3Aread&client_id=client-1'),
      },
    })).toEqual({ _tag: 'Ok' })
  })

  it.each([Number.NaN, undefined, Number.POSITIVE_INFINITY])('never accepts a token when the clock reads %j', async (clock) => {
    expect(await verify({ nowSeconds: clock as number })).toEqual({ _tag: 'Err', reason: 'expired' })
  })

  it.each([
    expiresAtSeconds * 1000,
    0,
    -1,
    1.5,
    Number.NaN,
  ])('refuses to sign with the expiry %j', async (wrong) => {
    await expect(createMcpConsentToken({ secret, request, expiresAtSeconds: wrong })).rejects.toThrow(RangeError)
  })

  it.each(['', 'client_id=client-2'])('refuses to sign a URL that is not the request of this client: %j', async (query) => {
    await expect(createMcpConsentToken({
      secret,
      request: {
        ...request,
        authorizationUrl: authorize(query),
      },
      expiresAtSeconds,
    })).rejects.toThrow(TypeError)
  })

  it('keeps the token format, so a deploy does not void open consent pages', () => {
    expect(token).toBe('1800000000.idgzM2YcT4xZWVKpuTcltIkddUgupPxtXtNrODjRJGE')
  })

  it.each(['', 'a-session-password-of-31-letter'])('refuses to sign or verify with the secret %j', async (weak) => {
    await expect(createMcpConsentToken({ secret: weak, request, expiresAtSeconds })).rejects.toThrow(RangeError)
    await expect(verify({ secret: weak })).rejects.toThrow(RangeError)
  })
})
