import { describe, expect, it } from 'vitest'
import { mcpGrantLifetime, stampMcpClientRegistration } from '../src/index'

const DAY = 24 * 60 * 60

describe('mcpGrantLifetime', () => {
  it('starts a grant with the same window that each refresh gives it', () => {
    expect(mcpGrantLifetime({ idleSeconds: 365 * DAY })).toMatchObject({
      refreshTokenTTL: 365 * DAY,
      refreshTokenIdleTTL: 365 * DAY,
    })
  })

  it.each([60, 30 * DAY, 365 * DAY])('never lets a registration end before a grant that idles for %i seconds', (idleSeconds) => {
    const { clientRegistrationTTL, refreshTokenIdleTTL } = mcpGrantLifetime({ idleSeconds })
    // The provider renews a registration only when a token request finds it past
    // half its life. The worst case is a last refresh just before that point.
    const leftAfterLastRefresh = clientRegistrationTTL / 2
    expect(leftAfterLastRefresh).toBeGreaterThan(refreshTokenIdleTTL)
  })

  it.each([
    0,
    59,
    1.5,
    -1,
    Number.NaN,
    Number.POSITIVE_INFINITY,
  ])('refuses %d idle seconds, which Workers KV cannot store', (idleSeconds) => {
    expect(() => mcpGrantLifetime({ idleSeconds })).toThrow(RangeError)
  })
})

describe('stampMcpClientRegistration', () => {
  const lifetime = mcpGrantLifetime({ idleSeconds: 30 * DAY })

  it('gives a record from an older provider the expiry that makes it renewable', () => {
    expect(stampMcpClientRegistration({ clientId: 'c1', clientName: 'ChatGPT' }, lifetime, 1_000)).toEqual({
      _tag: 'Stamp',
      record: { clientId: 'c1', clientName: 'ChatGPT', registrationExpiresAt: 1_000 + lifetime.clientRegistrationTTL },
      expirationTtl: lifetime.clientRegistrationTTL,
    })
  })

  it('leaves a stamped record to the provider', () => {
    expect(stampMcpClientRegistration({ clientId: 'c1', registrationExpiresAt: 5 }, lifetime, 1_000)).toEqual({ _tag: 'Current' })
  })

  it.each([null, undefined, 'text'])('reports %s as no stored record', (record) => {
    expect(stampMcpClientRegistration(record, lifetime, 1_000)).toEqual({ _tag: 'NotStored' })
  })
})
