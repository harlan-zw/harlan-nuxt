import { describe, expect, it } from 'vitest'
import { parsePublicUrl, parseWebhookUrl } from '../src/public-url'

function refusal(raw: string, options?: Parameters<typeof parsePublicUrl>[1]): string {
  const result = parsePublicUrl(raw, options)
  return result._tag === 'Err'
    ? result.failure.reason
    : 'accepted'
}

describe('parsePublicUrl', () => {
  it.each([
    'https://example.com/a?b=c#d',
    'http://example.com:8080/',
    'https://8.8.8.8/',
    'https://192.0.78.230/',
    'https://172.32.0.1/',
    'https://100.128.0.1/',
    'https://[2606:4700:4700::1111]/',
    'https://[2001:4860:4860::8888]/',
  ])('accepts %s and keeps it whole', (raw) => {
    expect(parsePublicUrl(raw)).toEqual({ _tag: 'Ok', url: raw })
  })

  it.each([
    // Single labels, with and without the root dot.
    'https://intranet/',
    'https://localhost/',
    'https://LOCALHOST./',
    'https://localhost../',
    'http://metadata/',
    'https://%6c%6f%63alhost/',
    // Internal suffixes.
    'https://printer.lan/',
    'https://wiki.intranet/',
    'https://router.home.arpa/',
    'https://nas.home/',
    'https://ad.corp/',
    'https://localhost.localdomain/',
    'https://api.svc.cluster.local/',
    'http://metadata.google.internal/',
    'https://app.localhost/',
  ])('refuses the internal host %s', (raw) => {
    expect(refusal(raw)).toBe('internal-host')
  })

  it.each([
    'http://0.0.0.0/',
    'http://10.0.0.1/',
    'http://100.64.0.1/',
    'http://127.0.0.1/',
    'http://169.254.169.254/latest/meta-data/',
    'http://172.16.0.1/',
    'http://172.31.255.255/',
    'http://192.0.0.1/',
    'http://192.0.2.1/',
    'http://192.168.1.1/',
    'http://198.18.0.1/',
    'http://198.51.100.1/',
    'http://203.0.113.1/',
    'http://224.0.0.1/',
    'http://255.255.255.255/',
    // Every other spelling of an IPv4 address.
    'http://2130706433/',
    'http://0x7f000001/',
    'http://0177.0.0.1/',
    'http://127.1/',
    'http://127.0.0.1./',
    'http://１２７.0.0.1/',
  ])('refuses the private IPv4 address %s', (raw) => {
    expect(refusal(raw)).toBe('private-address')
  })

  it.each([
    ['unspecified', '::'],
    ['loopback', '::1'],
    ['IPv4-mapped loopback', '::ffff:127.0.0.1'],
    ['IPv4-mapped loopback in hex', '::ffff:7f00:1'],
    ['IPv4-mapped public', '::ffff:8.8.8.8'],
    ['IPv4-compatible', '::7f00:1'],
    ['NAT64', '64:ff9b::7f00:1'],
    ['discard', '100::1'],
    ['Teredo', '2001::1'],
    ['benchmarking', '2001:2::1'],
    ['documentation', '2001:db8::1'],
    ['6to4 of 127.0.0.1', '2002:7f00:1::'],
    ['6to4 of 8.8.8.8', '2002:808:808::'],
    ['second documentation block', '3fff::1'],
    ['unique local', 'fd12:3456::1'],
    ['link local', 'fe80::1'],
    ['site local', 'fec0::1'],
    ['multicast', 'ff02::1'],
  ])('refuses the %s IPv6 address %s', (_name, address) => {
    expect(refusal(`https://[${address}]/`)).toBe('private-address')
  })

  it.each([
    ['', 'invalid'],
    ['example.com', 'invalid'],
    ['https://', 'invalid'],
    ['https://[fe80::1%25eth0]/', 'invalid'],
    ['file:///etc/passwd', 'scheme'],
    ['ftp://example.com/', 'scheme'],

    ['javascript:alert(1)', 'scheme'],
    ['https://user@example.com/', 'credentials'],
    ['https://user:secret@example.com/', 'credentials'],
    ['https://example.com@127.0.0.1/', 'credentials'],
  ])('refuses %j as %s', (raw, reason) => {
    expect(refusal(raw)).toBe(reason)
  })

  it('accepts only ports 80 and 443 under the default port policy', () => {
    expect(refusal('https://example.com/', { ports: 'default' })).toBe('accepted')
    expect(refusal('http://example.com:443/', { ports: 'default' })).toBe('accepted')
    expect(refusal('https://example.com:8443/', { ports: 'default' })).toBe('port')
    expect(refusal('https://example.com:22/', { ports: 'default' })).toBe('port')
  })

  it('applies the policy to a relative URL after it joins the base', () => {
    const base = parsePublicUrl('https://example.com/a/b')
    if (base._tag === 'Err')
      throw new Error('expected a public base')
    expect(parsePublicUrl('../c', { base: base.url })).toEqual({ _tag: 'Ok', url: 'https://example.com/c' })
    expect(refusal('//127.0.0.1/', { base: base.url })).toBe('private-address')
  })
})

describe('parseWebhookUrl', () => {
  it('returns the URL to store: trimmed, serialized, and without a fragment', () => {
    expect(parseWebhookUrl(' https://Hooks.Example.com:8443/in?a=1#frag ', 'public'))
      .toEqual({ _tag: 'Ok', url: 'https://hooks.example.com:8443/in?a=1' })
  })

  it.each([
    'http://hooks.example.com/',
    'https://user:secret@hooks.example.com/',
    'https://8.8.8.8/',
    'https://[2606:4700:4700::1111]/',
    'https://2130706433/',
    'https://intranet/',
    'https://router.home.arpa/',
    'https://printer.lan/',
    'not a url',
    '',
    `https://hooks.example.com/${'a'.repeat(2048)}`,
  ])('refuses %s with a reason', (raw) => {
    expect(parseWebhookUrl(raw, 'public')).toEqual({
      _tag: 'Err',
      reason: expect.stringMatching(/^(?:must|is) /),
    })
  })

  it.each([
    ['slack', 'https://hooks.slack.com/services/T0/B0/x'],
    ['slack', 'https://hooks.slack-gov.com/services/T0/B0/x'],
    ['discord', 'https://discord.com/api/webhooks/1/x'],
    ['discord', 'https://canary.discordapp.com/api/webhooks/1/x'],
  ] as const)('accepts a %s webhook at %s', (provider, raw) => {
    expect(parseWebhookUrl(raw, provider)).toEqual({ _tag: 'Ok', url: raw })
  })

  it.each([
    ['slack', 'https://hooks.slack.com.example.com/services/T0/B0/x'],
    ['slack', 'https://hooks.slack.com/other'],
    ['slack', 'https://hooks.slack.com:8443/services/T0/B0/x'],
    ['discord', 'https://evil-discord.com/api/webhooks/1/x'],
    ['discord', 'https://hooks.slack.com/services/T0/B0/x'],
  ] as const)('refuses a %s webhook at %s', (provider, raw) => {
    expect(parseWebhookUrl(raw, provider)._tag).toBe('Err')
  })
})
