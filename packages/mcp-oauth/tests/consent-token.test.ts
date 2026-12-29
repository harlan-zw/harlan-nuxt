import type { McpConsentRequest } from '../src/index'
import { describe, expect, it } from 'vitest'
import { createMcpConsentToken, verifyMcpConsentToken } from '../src/index'

const secret = 'a-session-password-of-32-letters'
const request: McpConsentRequest = {
  userId: 'u_1',
  clientId: 'client-1',
  redirectUri: 'https://claude.ai/api/mcp/auth_callback',
  authorizationQuery: 'client_id=client-1&scope=mcp%3Aread',
  reviewed: ['team_1', 'https://example.com/'],
}
const expiresAtSeconds = 1000
const token = await createMcpConsentToken({ secret, request, expiresAtSeconds })

function verify(changes: Partial<Parameters<typeof verifyMcpConsentToken>[0]> = {}) {
  return verifyMcpConsentToken({
    secret,
    request,
    token,
    nowSeconds: 999,
    ...changes,
  })
}

describe('consent token', () => {
  it('accepts the request that the person reviewed, until it expires', async () => {
    expect(await verify()).toEqual({ _tag: 'Ok' })
    expect(await verify({ nowSeconds: 1000 })).toEqual({ _tag: 'Err', reason: 'expired' })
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
      { authorizationQuery: 'client_id=client-1&scope=mcp%3Awrite' },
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
        reviewed: [...request.reviewed, 'https://b.example/'],
      },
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
      token: token.replace('1000', '9000'),
      nowSeconds: 1500,
    })).toEqual({ _tag: 'Err', reason: 'mismatch' })
    expect(await verify({ secret: 'another-session-password-32-lett' })).toEqual({ _tag: 'Err', reason: 'mismatch' })
  })

  it.each([undefined, null, ''])('names a missing token: %j', async (missing) => {
    expect(await verify({ token: missing })).toEqual({ _tag: 'Err', reason: 'missing' })
  })

  it.each([
    '1000',
    '1000.',
    '.abc',
    `${token}=`,
    `-${token}`,
    `1e3.${token.slice(5)}`,
    `${'9'.repeat(17)}.${token.slice(5)}`,
  ])('names a malformed token: %s', async (malformed) => {
    expect(await verify({ token: malformed })).toEqual({ _tag: 'Err', reason: 'malformed' })
  })

  it('needs no escaping in a form field', () => {
    expect(token).toMatch(/^[\w.-]+$/)
  })

  it.each(['', 'short'])('refuses to sign or verify with the secret %j', async (weak) => {
    await expect(createMcpConsentToken({ secret: weak, request, expiresAtSeconds })).rejects.toThrow(RangeError)
    await expect(verify({ secret: weak })).rejects.toThrow(RangeError)
  })
})
