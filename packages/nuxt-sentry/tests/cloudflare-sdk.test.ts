import { beforeEach, describe, expect, it, vi } from 'vitest'
import { sentryCloudflareNitroPlugin } from '../src/runtime/server/cloudflare-sdk'

const mocks = vi.hoisted(() => ({
  scope: {},
  captureException: vi.fn(),
  wrapRequestHandler: vi.fn(async (_options: unknown, handler: () => Promise<Response>) => handler()),
  error: undefined as undefined | ((error: Error) => void),
}))
vi.mock('@sentry/cloudflare', () => ({
  captureException: mocks.captureException,
  getDefaultIntegrations: () => [],
  getIsolationScope: () => mocks.scope,
  setAsyncLocalStorageAsyncContextStrategy: vi.fn(),
}))
vi.mock('@sentry/cloudflare/request', () => ({ wrapRequestHandler: mocks.wrapRequestHandler }))
vi.mock('nitro/app', () => ({
  useNitroHooks: () => ({
    hook: (_name: string, handler: (error: Error) => void) => {
      mocks.error = handler
    },
  }),
}))

beforeEach(() => vi.clearAllMocks())

describe('nitro 3 Cloudflare instrumentation', () => {
  it('wraps the native fetch and passes its request execution context', async () => {
    const app = {
      fetch: async (_request: Request) => new Response('instrumented'),
    }
    const context = {
      waitUntil: vi.fn(),
    }
    const request = Object.assign(new Request('https://example.test/api/query'), {
      runtime: {
        cloudflare: { context },
      },
    })
    sentryCloudflareNitroPlugin({ dsn: 'https://public@example.test/1' })(app as never)
    const response = await app.fetch(request as never)
    expect(await response.text()).toBe('instrumented')
    expect(mocks.wrapRequestHandler).toHaveBeenCalledWith(expect.objectContaining({ request, context, captureErrors: false }), expect.any(Function))
  })

  it('reports a server failure and leaves expected client errors to the handler', () => {
    const app = {
      fetch: async (_request: Request) => new Response(),
    }
    sentryCloudflareNitroPlugin({})(app as never)
    const serverError = Object.assign(new Error('DB unavailable'), { status: 500 })
    mocks.error?.(serverError)
    mocks.error?.(Object.assign(new Error('Not found'), { status: 404 }))
    expect(mocks.captureException).toHaveBeenCalledTimes(1)
    expect(mocks.captureException).toHaveBeenCalledWith(serverError, expect.objectContaining({
      mechanism: { handled: false, type: 'auto.function.nuxt.nitro' },
    }))
  })

  it('skips an error already marked as captured by Sentry', () => {
    const app = {
      fetch: async () => new Response(),
    }
    sentryCloudflareNitroPlugin({})(app as never)
    const direct = new Error('DB unavailable')
    Object.defineProperty(direct, '__sentry_captured__', { value: true, enumerable: false })

    mocks.error?.(direct)

    expect(mocks.captureException).not.toHaveBeenCalled()
  })

  it('skips a wrapped H3 error whose cause was already captured', () => {
    const app = {
      fetch: async () => new Response(),
    }
    sentryCloudflareNitroPlugin({})(app as never)
    const original = Object.assign(new Error('Upstream failed'), { __sentry_captured__: true })
    const wrapped = Object.assign(new Error('Internal Server Error', { cause: original }), { statusCode: 500 })

    mocks.error?.(wrapped)

    expect(mocks.captureException).not.toHaveBeenCalled()
  })

  it('skips a deeply wrapped error whose nested cause was already captured', () => {
    const app = {
      fetch: async () => new Response(),
    }
    sentryCloudflareNitroPlugin({})(app as never)
    const root = Object.assign(new Error('Root failure'), { __sentry_captured__: true })
    const middle = new Error('Service failed', { cause: root })
    const outer = Object.assign(new Error('Request failed', { cause: middle }), { status: 500 })

    mocks.error?.(outer)

    expect(mocks.captureException).not.toHaveBeenCalled()
  })

  it('terminates on cyclic cause chains', () => {
    const app = {
      fetch: async () => new Response(),
    }
    sentryCloudflareNitroPlugin({})(app as never)

    const uncapturedLoop = new Error('Cyclic uncaptured') as Error & { cause?: unknown }
    uncapturedLoop.cause = uncapturedLoop
    mocks.error?.(uncapturedLoop)

    const capturedNode = Object.assign(new Error('Captured cycle member'), { __sentry_captured__: true }) as Error & { cause?: unknown }
    const outerCycle = new Error('Outer cycle', { cause: capturedNode }) as Error & { cause?: unknown }
    capturedNode.cause = outerCycle
    mocks.error?.(outerCycle)

    expect(mocks.captureException).toHaveBeenCalledTimes(1)
    expect(mocks.captureException).toHaveBeenCalledWith(uncapturedLoop, expect.objectContaining({
      mechanism: { handled: false, type: 'auto.function.nuxt.nitro' },
    }))
  })

  it('captures an error whose __sentry_captured__ flag is false', () => {
    const app = {
      fetch: async () => new Response(),
    }
    sentryCloudflareNitroPlugin({})(app as never)
    const error = Object.assign(new Error('Not yet captured'), { __sentry_captured__: false })

    mocks.error?.(error)

    expect(mocks.captureException).toHaveBeenCalledTimes(1)
    expect(mocks.captureException).toHaveBeenCalledWith(error, expect.objectContaining({
      mechanism: { handled: false, type: 'auto.function.nuxt.nitro' },
    }))
  })
})
