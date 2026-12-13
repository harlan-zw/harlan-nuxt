import { captureException, getIsolationScope, setTag } from '@sentry/cloudflare'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { sentryCloudflareNitroPlugin } from '../src/runtime/server/cloudflare-sdk'
import { withSentryTask } from '../src/runtime/server/task'

const hooks = vi.hoisted(() => ({
  error: undefined as undefined | ((error: unknown) => void),
}))

vi.mock('nitro/app', () => ({
  useNitroHooks: () => ({
    hook: (name: string, handler: (error: unknown) => void) => {
      if (name === 'error')
        hooks.error = handler
    },
  }),
}))

beforeEach(() => {
  hooks.error = undefined
})

function deferred() {
  let release!: () => void
  const promise = new Promise<void>((resolve) => {
    release = resolve
  })
  return {
    promise,
    resolve: () => release(),
  }
}

describe('cloudflare SDK request boundary', () => {
  it('keeps the incoming request metadata after a local subrequest', async () => {
    const app = {
      fetch: async (request: Request): Promise<Response> => {
        if (new URL(request.url).pathname === '/outer')
          await app.fetch(new Request('https://example.test/inner'))
        return Response.json(getIsolationScope().getScopeData().sdkProcessingMetadata.normalizedRequest)
      },
    }
    sentryCloudflareNitroPlugin({ enabled: false, tracesSampleRate: 0 })(app as never)
    const response = await app.fetch(new Request('https://example.test/outer'))
    expect(await response.json()).toEqual(expect.objectContaining({ url: 'https://example.test/outer' }))
  })
  it('keeps concurrent request tags isolated after an await', async () => {
    const first = deferred()
    const second = deferred()
    const app = {
      fetch: async (request: Request) => {
        const id = request.headers.get('x-request-id')!
        setTag('request-id', id)
        if (id === 'first') {
          first.resolve()
          await second.promise
        }
        else {
          second.resolve()
          await Promise.resolve()
        }
        return new Response(String(getIsolationScope().getScopeData().tags['request-id']))
      },
    }
    sentryCloudflareNitroPlugin({ enabled: false, tracesSampleRate: 0 })(app as never)
    const pending = app.fetch(new Request('https://example.test/first', {
      headers: { 'x-request-id': 'first' },
    }))
    await first.promise
    const other = await app.fetch(new Request('https://example.test/second', {
      headers: { 'x-request-id': 'second' },
    }))
    expect(await (await pending).text()).toBe('first')
    expect(await other.text()).toBe('second')
  })
  it('runs a native request through the installed SDK without changing its response', async () => {
    const handler = vi.fn(async (request: Request) => new Response(request.url, { status: 202 }))
    const app = { fetch: handler }
    const pending: Promise<unknown>[] = []
    const request = Object.assign(new Request('https://example.test/api/query'), {
      runtime: {
        cloudflare: {
          context: {
            waitUntil: (promise: Promise<unknown>) => pending.push(promise),
          },
        },
      },
    })
    // Disable delivery while exercising the SDK's real request isolation wrapper.
    sentryCloudflareNitroPlugin({ enabled: false, tracesSampleRate: 0 })(app as never)
    const response = await app.fetch(request)
    expect(response.status).toBe(202)
    expect(await response.text()).toBe(request.url)
    expect(handler).toHaveBeenCalledWith(request)
    await Promise.all(pending)
  })

  it('does not double-capture a wrapped error after captureException ran in the request', async () => {
    const beforeSend = vi.fn(() => null)
    const app = {
      fetch: async (_request: Request) => {
        const original = new Error('Upstream D1 failure')
        captureException(original)
        const wrapped = Object.assign(new Error('Request failed', { cause: original }), { status: 500 })
        hooks.error?.(wrapped)
        return new Response('err', { status: 500 })
      },
    }
    const pending: Promise<unknown>[] = []
    const request = Object.assign(new Request('https://example.test/api/fail'), {
      runtime: {
        cloudflare: {
          context: {
            waitUntil: (promise: Promise<unknown>) => pending.push(promise),
          },
        },
      },
    })

    sentryCloudflareNitroPlugin({
      dsn: 'https://public@example.test/1',
      tracesSampleRate: 0,
      cacheClient: false,
      beforeSend,
    })(app as never)

    await app.fetch(request)
    await Promise.all(pending)

    expect(beforeSend).toHaveBeenCalledTimes(1)
  })

  it('does not double-capture a wrapped cause in withSentryTask', async () => {
    const beforeSend = vi.fn(() => null)
    const wrapped = Object.assign(new Error('Task failed'), {
      cause: new Error('Inner task failure'),
    })
    const task = withSentryTask({
      meta: { name: 'sync:index' },
      async run() {
        captureException(wrapped.cause)
        throw wrapped
      },
    })
    const app = {
      fetch: async (_request: Request) => {
        await expect(task.run()).rejects.toBe(wrapped)
        return new Response('ok')
      },
    }
    const pending: Promise<unknown>[] = []
    const request = Object.assign(new Request('https://example.test/cron'), {
      runtime: {
        cloudflare: {
          context: {
            waitUntil: (promise: Promise<unknown>) => pending.push(promise),
          },
        },
      },
    })

    sentryCloudflareNitroPlugin({
      dsn: 'https://public@example.test/1',
      tracesSampleRate: 0,
      cacheClient: false,
      beforeSend,
    })(app as never)

    await app.fetch(request)
    await Promise.all(pending)

    expect(beforeSend).toHaveBeenCalledTimes(1)
  })
})
