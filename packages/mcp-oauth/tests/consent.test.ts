import { describe, expect, it } from 'vitest'
import { createMcpConsentCacheControl, createMcpConsentFormAction } from '../src/index'

describe('createMcpConsentFormAction', () => {
  it.each([
    'https://chatgpt.com/connector/oauth/x',
    'https://example.com:8443/a/b?d=e',
    'https://[2001:db8::1]/cb',
  ])('allows every https hop after the web callback %s', (uri) => {
    // Chrome checks `form-action` on each redirect hop, and chatgpt.com relays
    // the code to platform.openai.com. An origin here blocks that hop.
    expect(createMcpConsentFormAction(uri)).toEqual({ _tag: 'Ok', formAction: '\'self\' https:' })
  })

  it('allows a loopback callback and the https page that it redirects to', () => {
    expect(createMcpConsentFormAction('http://127.0.0.1:33418/callback'))
      .toEqual({ _tag: 'Ok', formAction: '\'self\' http://127.0.0.1:33418 https:' })
  })

  it.each([
    ['cursor://anysphere.cursor-mcp/oauth/callback', 'cursor:'],
    ['com.example.app:/oauth', 'com.example.app:'],
  ])('allows only the own scheme of the native callback %s', (uri, scheme) => {
    expect(createMcpConsentFormAction(uri)).toEqual({ _tag: 'Ok', formAction: `'self' ${scheme}` })
  })

  it.each([
    'javascript:alert(1)',
    'data:text/html,x',
    'vbscript:x',
    'file:///etc/passwd',
    'mailto:a@example.com',
    'blob:https://example.com/x',
  ])('refuses to widen form-action for %s', (uri) => {
    // A registrant who picks `javascript:` would make every javascript: target
    // a legal form destination, exactly when an injected form needs it.
    expect(createMcpConsentFormAction(uri)).toEqual({ _tag: 'Ok', formAction: '\'self\'' })
  })

  it('returns a decision instead of throwing on an unparseable callback', () => {
    // It used to throw a bare TypeError out of the consent-page renderer, so
    // a malformed registered redirect_uri produced a 500 where the page
    // should have been.
    expect(createMcpConsentFormAction('not a url'))
      .toEqual({ _tag: 'Err', reason: 'unparseable_redirect_uri' })
    expect(createMcpConsentFormAction('')).toEqual({ _tag: 'Err', reason: 'unparseable_redirect_uri' })
  })

  it.each(['http://a%22%2Cx.com/cb', 'http://a%22x.com/cb', 'http://a%2Cx.com/cb'])('never puts the host of %s in the header', (uri) => {
    // WHATWG permits `"` and `,` in a host, and a comma splits a CSP value into
    // two policies, so the allowance would silently stop applying.
    expect(createMcpConsentFormAction(uri)).toEqual({ _tag: 'Ok', formAction: '\'self\'' })
  })
})

describe('createMcpConsentCacheControl', () => {
  it('keeps the page out of every shared cache', () => {
    expect(createMcpConsentCacheControl()).toBe('private, no-store, no-transform')
  })
})
