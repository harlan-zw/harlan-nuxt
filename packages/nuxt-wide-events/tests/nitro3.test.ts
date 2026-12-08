import { describe, expect, it, vi } from 'vitest'
import { addWideEventFields, captureWideEventError, emitWideEvent, getActiveWideEventRequestId, startWideEvent } from '../src/runtime/server'

type HookHandler = (...args: any[]) => unknown

const registeredHooks = new Map<string, HookHandler[]>()

vi.mock('nitro', () => ({
  definePlugin: (setup: () => void) => setup,
}))

vi.mock('nitro/app', () => ({
  useNitroHooks: () => ({
    hook(name: string, handler: HookHandler) {
      const list = registeredHooks.get(name) ?? []
      list.push(handler)
      registeredHooks.set(name, list)
    },
    async callHook(name: string, ...args: unknown[]) {
      for (const handler of registeredHooks.get(name) ?? [])
        await handler(...args)
    },
  }),
}))

describe('nitro 3 hook adapter', () => {
  it('shares Wide Event state across per-hook proxies and route handlers, while isolating spread dispatches', async () => {
    registeredHooks.clear()
    const { useNitroApp } = await import('../src/runtime/server/nitro3')
    const app = useNitroApp()
    const emitted: Array<ReturnType<typeof emitWideEvent>> = []

    app.hooks.hook('request', (event: any) => {
      startWideEvent(event, event.req.headers.get('x-req-id') ?? undefined, 10)
    })
    app.hooks.hook('error', (error: unknown, ctx: any) => {
      if (!ctx.event)
        return
      captureWideEventError(ctx.event, error)
      const record = emitWideEvent(ctx.event, 500, 'app', ctx.event.context.matchedRoute?.path, 15, 'now')
      if (record)
        emitted.push(record)
    })
    app.hooks.hook('response', (response: any, event: any) => {
      const record = emitWideEvent(event, response.status, 'app', event.context.matchedRoute?.path, 20, 'now')
      if (record)
        emitted.push(record)
    })

    // First dispatch: request hook -> route handler on raw req.context -> error hook -> response hook.
    const rawContext: Record<string, unknown> = {
      matchedRoute: { route: '/api/items' },
    }
    const firstEvent = {
      req: {
        url: 'https://example.com/api/items',
        method: 'GET',
        headers: new Headers({ 'x-req-id': 'req_first' }),
        context: rawContext,
      },
    }
    for (const handler of registeredHooks.get('request') ?? [])
      await handler(firstEvent)

    // Route handler writes directly onto the raw Nitro 3 req.context (no hook proxy).
    const handlerEvent = { method: 'GET', context: rawContext }
    expect(getActiveWideEventRequestId(handlerEvent)).toBe('req_first')
    addWideEventFields(handlerEvent, { 'user.id': 'u_1' } as never)

    for (const handler of registeredHooks.get('error') ?? []) {
      await handler(new Error('boom'), {
        event: firstEvent,
        tags: ['request'],
      })
    }
    for (const handler of registeredHooks.get('response') ?? [])
      await handler({ status: 500 }, firstEvent)

    expect(emitted).toHaveLength(1)
    expect(emitted[0]).toMatchObject({
      'kind': 'request',
      'level': 'error',
      'path': '/api/items',
      'requestId': 'req_first',
      'status': 500,
      'user.id': 'u_1',
    })

    // Second dispatch on the same Request: Nitro 3 `serverFetch` spreads `req.context = { ...req.context }`.
    const spreadContext: Record<string, unknown> = { ...rawContext }
    const secondEvent = {
      req: {
        url: 'https://example.com/api/items',
        method: 'GET',
        headers: new Headers({ 'x-req-id': 'req_second' }),
        context: spreadContext,
      },
    }
    for (const handler of registeredHooks.get('request') ?? [])
      await handler(secondEvent)

    const secondHandlerEvent = { method: 'GET', context: spreadContext }
    expect(getActiveWideEventRequestId(secondHandlerEvent)).toBe('req_second')
    addWideEventFields(secondHandlerEvent, { 'user.id': 'u_2' } as never)

    for (const handler of registeredHooks.get('response') ?? [])
      await handler({ status: 200 }, secondEvent)

    expect(emitted).toHaveLength(2)
    expect(emitted[1]).toMatchObject({
      'kind': 'request',
      'level': 'info',
      'path': '/api/items',
      'requestId': 'req_second',
      'status': 200,
      'user.id': 'u_2',
    })
  })

  it('keeps overlapping dispatches isolated when a shared Request replaces req.context', async () => {
    registeredHooks.clear()
    const { useNitroApp } = await import('../src/runtime/server/nitro3')
    const app = useNitroApp()
    const emitted: Array<ReturnType<typeof emitWideEvent>> = []

    app.hooks.hook('request', (event: any) => {
      startWideEvent(event, event.req.headers.get('x-req-id') ?? undefined, 10)
    })
    app.hooks.hook('response', (response: any, event: any) => {
      const record = emitWideEvent(event, response.status, 'app', event.context.matchedRoute?.path, 20, 'now')
      if (record)
        emitted.push(record)
    })

    const parentContext: Record<string, unknown> = {
      matchedRoute: { route: '/api/parent' },
    }
    const sharedReq = {
      url: 'https://example.com/api/parent',
      method: 'GET',
      headers: new Headers({ 'x-req-id': 'req_parent' }),
      context: parentContext,
    }
    const parentEvent = { req: sharedReq, context: parentContext }
    for (const handler of registeredHooks.get('request') ?? [])
      await handler(parentEvent)
    addWideEventFields({ method: 'GET', context: parentContext }, { 'user.id': 'u_parent' } as never)

    // Overlapping child dispatch mutates sharedReq.context to a spread copy.
    const childContext: Record<string, unknown> = {
      ...parentContext,
      matchedRoute: { route: '/api/child' },
    }
    sharedReq.context = childContext
    sharedReq.headers = new Headers({ 'x-req-id': 'req_child' })
    const childEvent = { req: sharedReq, context: childContext }
    for (const handler of registeredHooks.get('request') ?? [])
      await handler(childEvent)
    addWideEventFields({ method: 'GET', context: childContext }, { 'user.id': 'u_child' } as never)

    for (const handler of registeredHooks.get('response') ?? [])
      await handler({ status: 200 }, childEvent)
    for (const handler of registeredHooks.get('response') ?? [])
      await handler({ status: 200 }, parentEvent)

    expect(emitted).toHaveLength(2)
    expect(emitted[0]).toMatchObject({
      'path': '/api/child',
      'requestId': 'req_child',
      'user.id': 'u_child',
    })
    expect(emitted[1]).toMatchObject({
      'path': '/api/parent',
      'requestId': 'req_parent',
      'user.id': 'u_parent',
    })
  })
})
