import type { AddressInfo } from 'node:net'
import type { PublicFetchOptions, PublicTransport, PublicUrl } from '../src/egress'
import { createServer } from 'node:http'
import { gzipSync } from 'node:zlib'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  cancelResponseBody,
  parsePublicUrl,
  PublicEgressError,
  publicFetch,
  readCappedBytes,
  readCappedText,
} from '../src/egress'

const dns = vi.hoisted(() => ({
  resolve4: vi.fn(),
  resolve6: vi.fn(),
}))
const network = vi.hoisted(() => ({ dialled: [] as string[] }))
const worker = vi.hoisted(() => ({ env: {} as Record<string, unknown> }))

vi.mock('node:dns/promises', () => dns)
vi.mock('cloudflare:workers', () => worker)
// A fake network: record the address that the socket dials, then route it to the local server.
vi.mock('node:http', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:http')>()
  return {
    ...actual,
    request: (url: URL, options: import('node:http').RequestOptions, onResponse: (response: import('node:http').IncomingMessage) => void) =>
      actual.request(url, {
        ...options,
        lookup: (hostname, lookupOptions, callback) => options.lookup!(hostname, lookupOptions, (error, address) => {
          network.dialled.push(String(address))
          callback(error, '127.0.0.1', 4)
        }),
      }, onResponse),
  }
})

const PUBLIC_IP = '93.184.216.34'

function publicUrl(raw: string): PublicUrl {
  const parsed = parsePublicUrl(raw)
  if (parsed._tag === 'Err')
    throw new Error(`${raw} is not public: ${parsed.failure.reason}`)
  return parsed.url
}

function run(raw: string, transport: PublicTransport, options: PublicFetchOptions = {}) {
  return publicFetch(publicUrl(raw), {
    resolveHostname: async () => [PUBLIC_IP],
    transport: () => transport,
    ...options,
  })
}

function redirectTo(location: string, status = 302): Response {
  return new Response(null, {
    status,
    headers: { location },
  })
}

async function* endless(chunk: Uint8Array): AsyncGenerator<Uint8Array> {
  while (true)
    yield chunk
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.resetAllMocks()
  network.dialled.length = 0
})

describe('dns answers', () => {
  it.each([
    '127.0.0.1',
    '10.0.0.1',
    '169.254.169.254',
    '192.0.2.1',
    '::1',
    '::ffff:127.0.0.1',
    '2002:7f00:1::',
    'fd00::1',
  ])('refuses a host when one of its answers is %s', async (address) => {
    const transport = vi.fn<PublicTransport>()
    expect(await run('https://customer.example/', transport, {
      resolveHostname: async () => [PUBLIC_IP, address],
    }))
      .toEqual({
        _tag: 'Err',
        failure: { _tag: 'RefusedUrl', reason: 'private-address' },
      })
    expect(transport).not.toHaveBeenCalled()
  })

  it('ignores the CNAME names that Workers put among the answers', async () => {
    dns.resolve4.mockResolvedValue(['alias.example.', '192.0.78.230'])
    dns.resolve6.mockResolvedValue(['alias.example.'])
    const transport = vi.fn<PublicTransport>(async () => new Response('ok'))
    const result = await publicFetch(publicUrl('https://customer.example/'), {
      transport: () => transport,
    })
    expect(result._tag).toBe('Ok')
    expect(transport).toHaveBeenCalledWith('https://customer.example/', expect.anything(), { address: '192.0.78.230', family: 4 })
  })

  it('connects to an IPv6 literal without a DNS query', async () => {
    const transport = vi.fn<PublicTransport>(async () => new Response('ok'))
    await publicFetch(publicUrl('https://[2606:4700:4700::1111]/'), {
      transport: () => transport,
    })
    expect(transport).toHaveBeenCalledWith('https://[2606:4700:4700::1111]/', expect.anything(), { address: '2606:4700:4700::1111', family: 6 })
    expect(dns.resolve6).not.toHaveBeenCalled()
  })

  it('still refuses a private answer behind a CNAME', async () => {
    dns.resolve4.mockResolvedValue(['alias.example.', PUBLIC_IP])
    dns.resolve6.mockResolvedValue(['alias.example.', '::1'])
    const transport = vi.fn<PublicTransport>()
    expect(await publicFetch(publicUrl('https://customer.example/'), {
      transport: () => transport,
    }))
      .toEqual({
        _tag: 'Err',
        failure: { _tag: 'RefusedUrl', reason: 'private-address' },
      })
    expect(transport).not.toHaveBeenCalled()
  })

  it.each([
    [
      'only aliases',
      () => dns.resolve4.mockResolvedValue(['alias.example.', 'not-an-address']),
    ],
    [
      'no such name',
      () => dns.resolve4.mockRejectedValue(Object.assign(new Error('missing'), { code: 'ENOTFOUND' })),
    ],
  ])('reports a host with %s as not found', async (_name, arrange) => {
    arrange()
    dns.resolve6.mockRejectedValue(Object.assign(new Error('no record'), { code: 'ENODATA' }))
    expect(await publicFetch(publicUrl('https://customer.example/')))
      .toEqual({
        _tag: 'Err',
        failure: { _tag: 'HostNotFound', host: 'customer.example' },
      })
  })

  it('does not fetch when one address family fails to resolve', async () => {
    const failure = Object.assign(new Error('resolver down'), { code: 'ETIMEOUT' })
    dns.resolve4.mockResolvedValue([PUBLIC_IP])
    dns.resolve6.mockRejectedValue(failure)
    const transport = vi.fn<PublicTransport>()
    expect(await publicFetch(publicUrl('https://customer.example/'), {
      transport: () => transport,
    }))
      .toEqual({
        _tag: 'Err',
        failure: { _tag: 'Transport', cause: failure },
      })
    expect(transport).not.toHaveBeenCalled()
  })

  it('refuses a cast string that the parser never saw', async () => {
    const transport = vi.fn<PublicTransport>()
    expect(await publicFetch('http://169.254.169.254/' as PublicUrl, {
      transport: () => transport,
    }))
      .toEqual({
        _tag: 'Err',
        failure: { _tag: 'RefusedUrl', reason: 'private-address' },
      })
    expect(transport).not.toHaveBeenCalled()
  })
})

describe('redirects', () => {
  it('follows redirects and reports the URL that answered', async () => {
    const result = await run('http://customer.example/a', async url => url === 'http://customer.example/a'
      ? redirectTo('https://www.customer.example/b')
      : url.endsWith('/b')
        ? redirectTo('c', 308)
        : new Response('done'))
    expect(result).toMatchObject({ _tag: 'Ok', finalUrl: 'https://www.customer.example/c' })
  })

  it.each([
    ['http://127.0.0.1/', 'private-address'],
    ['http://[::ffff:10.0.0.1]/', 'private-address'],
    ['//localhost/', 'internal-host'],
    ['https://user:secret@example.com/', 'credentials'],
    ['file:///etc/passwd', 'scheme'],
    ['https://', 'invalid'],
  ])('refuses a redirect to %s and releases the redirect body', async (location, reason) => {
    const cancelled = vi.fn()
    const transport = vi.fn<PublicTransport>(async () =>
      new Response(new ReadableStream({ cancel: cancelled }), {
        status: 302,
        headers: { location },
      }))
    expect(await run('https://customer.example/', transport))
      .toEqual({
        _tag: 'Err',
        failure: { _tag: 'RefusedUrl', reason },
      })
    expect(transport).toHaveBeenCalledTimes(1)
    expect(cancelled).toHaveBeenCalledTimes(1)
  })

  it('refuses a redirect to a public name with a private address', async () => {
    const transport = vi.fn<PublicTransport>(async () => redirectTo('https://rebind.example/'))
    expect(await run('https://customer.example/', transport, {
      resolveHostname: async host => host === 'customer.example'
        ? [PUBLIC_IP]
        : ['169.254.169.254'],
    })).toEqual({
      _tag: 'Err',
      failure: { _tag: 'RefusedUrl', reason: 'private-address' },
    })
    expect(transport).toHaveBeenCalledTimes(1)
  })

  it('stops at the redirect limit', async () => {
    const transport = vi.fn<PublicTransport>(async () => redirectTo('/again'))
    expect(await run('https://customer.example/', transport, {
      redirects: { max: 2 },
    }))
      .toEqual({
        _tag: 'Err',
        failure: { _tag: 'TooManyRedirects', limit: 2 },
      })
    expect(transport).toHaveBeenCalledTimes(3)
  })

  it('returns the redirect itself in manual mode', async () => {
    const result = await run('https://customer.example/', async () => redirectTo('http://127.0.0.1/', 301), { redirects: 'manual' })
    if (result._tag === 'Err')
      throw new Error('expected a response')
    expect(result.response.status).toBe(301)
    expect(result.response.headers.get('location')).toBe('http://127.0.0.1/')
    expect(result.finalUrl).toBe('https://customer.example/')
  })

  it('applies the port policy to each hop', async () => {
    expect(await run('https://customer.example/', async () => redirectTo('https://customer.example:6379/'), { ports: 'default' }))
      .toEqual({
        _tag: 'Err',
        failure: { _tag: 'RefusedUrl', reason: 'port' },
      })
  })

  it('does not follow a status that is no redirect', async () => {
    expect(await run('https://customer.example/', async () => redirectTo('https://other.example/', 300)))
      .toMatchObject({ _tag: 'Ok', finalUrl: 'https://customer.example/' })
  })

  it('keeps credentials on the first origin, also after a redirect back', async () => {
    const seen: Array<[string, string | null, string | null]> = []
    const hops: Record<string, string> = {
      'https://customer.example/': '/same-origin',
      'https://customer.example/same-origin': 'https://other.example/',
      'https://other.example/': 'https://customer.example/back',
      'https://customer.example/back': '/end',
    }
    await run('https://customer.example/', async (url, init) => {
      seen.push([
        url,
        init.headers.get('authorization'),
        init.headers.get('accept'),
      ])
      return hops[url]
        ? redirectTo(hops[url])
        : new Response('done')
    }, {
      headers: { authorization: 'Bearer secret', accept: 'text/html' },
    })
    expect(seen).toEqual([
      ['https://customer.example/', 'Bearer secret', 'text/html'],
      ['https://customer.example/same-origin', 'Bearer secret', 'text/html'],
      ['https://other.example/', null, 'text/html'],
      ['https://customer.example/back', null, 'text/html'],
      ['https://customer.example/end', null, 'text/html'],
    ])
  })

  it('resolves headers for each hop', async () => {
    const seen: Array<string | null> = []
    await run('https://customer.example/', async (url, init) => {
      seen.push(init.headers.get('signature'))
      return url === 'https://customer.example/'
        ? redirectTo('https://cdn.example/')
        : new Response('done')
    }, {
      headers: async url => ({ signature: `signed:${new URL(url).host}` }),
    })
    expect(seen).toEqual(['signed:customer.example', 'signed:cdn.example'])
  })
})

describe('response limits', () => {
  async function read(response: Response, options: PublicFetchOptions = {}) {
    const result = await run('https://customer.example/', async () => response, options)
    if (result._tag === 'Err')
      throw new Error(`expected a response: ${result.failure._tag}`)
    return result.response
  }

  it('stops a body without a length at the limit and releases the connection', async () => {
    const cancelled = vi.fn()
    const source = endless(new Uint8Array(600))
    const response = await read(new Response(new ReadableStream({
      pull: async controller => controller.enqueue((await source.next()).value),
      cancel: cancelled,
    })), { maxBytes: 1000 })
    expect(response.status).toBe(200)
    expect(await readCappedText(response, 5000)).toEqual({
      _tag: 'Err',
      failure: { _tag: 'BodyTooLarge', maxBytes: 1000 },
    })
    expect(cancelled).toHaveBeenCalledTimes(1)
  })

  it('keeps the status of a response that declares too many bytes', async () => {
    const tooLarge = () => new Response('x', {
      status: 203,
      headers: { 'content-length': '9000000' },
    })
    const response = await read(tooLarge())
    expect(response.status).toBe(203)
    expect(await readCappedBytes(response, 100)).toEqual({
      _tag: 'Err',
      failure: { _tag: 'BodyTooLarge', maxBytes: 100 },
    })
    await expect((await read(tooLarge())).text()).rejects.toMatchObject({
      failure: { _tag: 'BodyTooLarge' },
    })
  })

  it('limits a caller that reads the response directly', async () => {
    const response = await read(new Response('long body'), { maxBytes: 4 })
    await expect(response.text()).rejects.toBeInstanceOf(PublicEgressError)
  })

  it('reads text and bytes under the limit', async () => {
    expect(await readCappedText(await read(new Response('héllo')), 100)).toEqual({ _tag: 'Ok', value: 'héllo' })
    expect(await readCappedBytes(await read(new Response(new Uint8Array([1, 2, 3]))), 3)).toEqual({
      _tag: 'Ok',
      value: new Uint8Array([1, 2, 3]),
    })
    expect(await readCappedText(await read(new Response(null, { status: 204 })), 1)).toEqual({ _tag: 'Ok', value: '' })
  })

  it('reports a connection that breaks in the body', async () => {
    const cause = new TypeError('connection lost')
    const response = await read(new Response(new ReadableStream({
      pull: controller => controller.error(cause),
    })))
    expect(await readCappedText(response, 100)).toEqual({
      _tag: 'Err',
      failure: { _tag: 'Transport', cause },
    })
  })

  it('refuses a media type outside the list and accepts a missing one', async () => {
    const options: PublicFetchOptions = {
      contentTypes: ['text/html'],
    }
    const cancelled = vi.fn()
    expect(await run('https://customer.example/', async () =>
      new Response(new ReadableStream({ cancel: cancelled }), {
        headers: { 'content-type': 'image/png' },
      }), options))
      .toEqual({
        _tag: 'Err',
        failure: { _tag: 'ContentType', value: 'image/png' },
      })
    expect(cancelled).toHaveBeenCalledTimes(1)
    expect((await run('https://customer.example/', async () =>
      new Response('x', {
        headers: { 'content-type': 'Text/HTML; charset=utf-8' },
      }), options))._tag).toBe('Ok')
    expect((await run('https://customer.example/', async () => new Response(new Uint8Array(1)), options))._tag).toBe('Ok')
  })
})

describe('timeouts', () => {
  const never = () => new Promise<never>(() => {})

  it('covers the resolver, which takes no signal', async () => {
    const transport = vi.fn<PublicTransport>()
    expect(await run('https://customer.example/', transport, {
      resolveHostname: never,
      signal: AbortSignal.timeout(5),
    }))
      .toEqual({
        _tag: 'Err',
        failure: { _tag: 'Timeout' },
      })
    expect(transport).not.toHaveBeenCalled()
  })

  it('covers the connection', async () => {
    expect(await run('https://customer.example/', never, {
      signal: AbortSignal.timeout(5),
    }))
      .toEqual({
        _tag: 'Err',
        failure: { _tag: 'Timeout' },
      })
  })

  it('covers a body that stalls after the headers', async () => {
    const result = await run('https://customer.example/', async () => new Response(new ReadableStream({ pull: never })), {
      signal: AbortSignal.timeout(5),
    })
    if (result._tag === 'Err')
      throw new Error('expected a response')
    expect(await readCappedText(result.response, 100)).toEqual({
      _tag: 'Err',
      failure: { _tag: 'Timeout' },
    })
  })

  it('gives a caller its own reason when it cancels', async () => {
    const reason = new Error('request closed')
    await expect(run('https://customer.example/', never, {
      signal: AbortSignal.abort(reason),
    })).rejects.toBe(reason)
  })
})

describe('callbacks', () => {
  it('throws a fault in a caller callback instead of blaming the target', async () => {
    const fault = new Error('signing key missing')
    await expect(run('https://customer.example/', async () => new Response('ok'), {
      headers: () => Promise.reject(fault),
    })).rejects.toBe(fault)
  })

  it('reports a transport that rejects', async () => {
    const cause = new TypeError('fetch failed')
    expect(await run('https://customer.example/', () => Promise.reject(cause)))
      .toEqual({
        _tag: 'Err',
        failure: { _tag: 'Transport', cause },
      })
  })
})

describe('the Node transport', () => {
  const requests: Array<{ url?: string, method?: string, headers: Record<string, unknown>, body: string }> = []
  const server = createServer((request, response) => {
    let body = ''
    request.on('data', (chunk) => {
      body += chunk
    })
    request.on('end', () => {
      requests.push({
        url: request.url,
        method: request.method,
        headers: request.headers,
        body,
      })
      if (request.url === '/gzip')
        response.setHeader('content-encoding', 'gzip').end(gzipSync('decoded'))
      else if (request.url === '/bomb')
        response.setHeader('content-encoding', 'gzip').end(gzipSync(new Uint8Array(1_000_000)))
      else if (request.url === '/999')
        response.writeHead(999).end('odd')
      else if (request.url === '/cookies')
        response.setHeader('set-cookie', ['a=1', 'b=2']).end('ok')
      else if (request.url !== '/hang')
        response.end('plain')
    })
  })
  let origin: string

  beforeAll(async () => {
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    origin = `http://customer.example:${(server.address() as AddressInfo).port}`
  })
  beforeEach(() => {
    requests.length = 0
    dns.resolve6.mockRejectedValue(Object.assign(new Error('no record'), { code: 'ENODATA' }))
  })
  afterAll(async () => {
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
  })

  async function read(path: string, options: PublicFetchOptions = {}) {
    dns.resolve4.mockResolvedValue([PUBLIC_IP])
    const result = await publicFetch(publicUrl(`${origin}${path}`), options)
    return result._tag === 'Ok'
      ? readCappedText(result.response, 10_000)
      : result
  }

  it('dials the checked address when DNS rebinds after the check', async () => {
    dns.resolve4.mockResolvedValueOnce([PUBLIC_IP]).mockResolvedValue(['127.0.0.1'])
    expect((await publicFetch(publicUrl(`${origin}/`)))._tag).toBe('Ok')
    expect(network.dialled).toEqual([PUBLIC_IP])
    expect(dns.resolve4).toHaveBeenCalledTimes(1)
  })

  it('sets the host itself, whatever the caller sends', async () => {
    await read('/', {
      headers: { 'Host': 'internal.example', 'Content-Length': '999', 'x-kept': 'yes' },
    })
    expect(requests[0]!.headers).toMatchObject({ 'host': new URL(origin).host, 'x-kept': 'yes' })
    expect(requests[0]!.headers['content-length']).toBeUndefined()
  })

  it('sends a POST body once', async () => {
    expect(await read('/', {
      method: 'POST',
      body: '{"é":1}',
      redirects: 'manual',
      headers: { 'content-type': 'application/json' },
    }))
      .toEqual({ _tag: 'Ok', value: 'plain' })
    expect(requests).toMatchObject([
      {
        method: 'POST',
        body: '{"é":1}',
        headers: { 'content-type': 'application/json' },
      },
    ])
  })

  it('decodes a compressed body and limits the decoded size', async () => {
    expect(await read('/gzip')).toEqual({ _tag: 'Ok', value: 'decoded' })
    expect(await read('/bomb')).toEqual({
      _tag: 'Err',
      failure: { _tag: 'BodyTooLarge', maxBytes: 10_000 },
    })
  })

  it('returns no body for HEAD and keeps repeated headers', async () => {
    expect(await read('/', { method: 'HEAD' })).toEqual({ _tag: 'Ok', value: '' })
    dns.resolve4.mockResolvedValue([PUBLIC_IP])
    const result = await publicFetch(publicUrl(`${origin}/cookies`))
    if (result._tag === 'Err')
      throw new Error('expected a response')
    expect(result.response.headers.getSetCookie()).toEqual(['a=1', 'b=2'])
    await cancelResponseBody(result.response)
  })

  it('reports a status that no Response can carry', async () => {
    expect(await read('/999')).toEqual({
      _tag: 'Err',
      failure: {
        _tag: 'Transport',
        cause: expect.any(RangeError),
      },
    })
  })

  it('reports a server that never answers as a timeout', async () => {
    expect(await read('/hang', {
      signal: AbortSignal.timeout(100),
    })).toEqual({
      _tag: 'Err',
      failure: { _tag: 'Timeout' },
    })
  })
})

describe('the Workers transport', () => {
  const RELEASE_TAG = `public-egress-v1-${'a'.repeat(40)}`

  function deploy(input: { flag?: boolean, tag?: string }) {
    const send = vi.fn(async () => new Response('ok'))
    vi.stubGlobal('navigator', { userAgent: 'Cloudflare-Workers' })
    vi.stubGlobal('Cloudflare', {
      compatibilityFlags: { global_fetch_strictly_public: input.flag ?? false },
    })
    vi.stubGlobal('fetch', send)
    worker.env = input.tag === undefined
      ? {}
      : {
          CF_VERSION_METADATA: { id: 'v1', tag: input.tag },
        }
    dns.resolve4.mockResolvedValue([PUBLIC_IP])
    dns.resolve6.mockResolvedValue([])
    return send
  }

  it('fetches from a tagged release that allows public peers only', async () => {
    const send = deploy({ flag: true, tag: RELEASE_TAG })
    expect((await publicFetch(publicUrl('https://customer.example/')))._tag).toBe('Ok')
    expect(send).toHaveBeenCalledWith('https://customer.example/', expect.objectContaining({ method: 'GET', redirect: 'manual' }))
  })

  it.each([
    [
      'no version metadata',
      { flag: true },
      'untagged-version',
    ],
    [
      'the empty tag of Miniflare',
      { flag: true, tag: '' },
      'untagged-version',
    ],
    [
      'another tag',
      { flag: true, tag: 'v1.2.3' },
      'untagged-version',
    ],
    [
      'the flag off',
      { flag: false, tag: RELEASE_TAG },
      'private-network-allowed',
    ],
  ])('reports %s as our own fault, before it looks at the target', async (_name, deployment, reason) => {
    const send = deploy(deployment)
    expect(await publicFetch(publicUrl('https://customer.example/')))
      .toEqual({
        _tag: 'Err',
        failure: { _tag: 'OwnDeployment', reason },
      })
    expect(dns.resolve4).not.toHaveBeenCalled()
    expect(send).not.toHaveBeenCalled()
  })
})
