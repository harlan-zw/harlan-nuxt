import { createQueryCache } from '@harlan-zw/nuxt-use-query/cache'
import { NUXT_USE_QUERY_TELEMETRY_HOOKS } from '@harlan-zw/nuxt-use-query/telemetry'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ref } from 'vue'

// Unit tests for the `useNuxtQuery` composable. The module runtime uses
// explicit imports (no auto-imports), so we mock the Nuxt-side modules
// (`#app`, `@vueuse/core`) and the cache resolver to inject deterministic
// stand-ins. Real Vue runtime is used for reactivity.

let fetchState: { data: any, status: any, refresh: any }
let lastUseFetchOpts: any
let lastIntervalFn: any
let callHook: any
let runtimeConfig: any
const cache = createQueryCache()

vi.mock('#app', () => ({
  useFetch: (_url: any, opts: any) => {
    lastUseFetchOpts = opts
    return fetchState
  },
  useNuxtApp: () => ({
    hooks: { callHook },
  }),
  useRuntimeConfig: () => {
    if (runtimeConfig instanceof Error)
      throw runtimeConfig
    return runtimeConfig
  },
  clearNuxtData: vi.fn(),
}))

vi.mock('@vueuse/core', () => ({
  createSharedComposable: (composable: (...args: any[]) => unknown) => composable,
  useDocumentVisibility: () => ref('visible'),
  useEventListener: vi.fn(),
  useIntervalFn: (fn: any, interval: any) => {
    lastIntervalFn = {
      fn,
      interval,
      pause: vi.fn(),
      resume: vi.fn(),
    }
    return { pause: lastIntervalFn.pause, resume: lastIntervalFn.resume }
  },
  useOnline: () => ref(true),
}))

vi.mock('../src/runtime/composables/useQueryCache', async () => {
  const real = await vi.importActual<typeof import('../src/runtime/composables/useQueryCache')>(
    '../src/runtime/composables/useQueryCache',
  )
  return {
    ...real,
    useQueryCache: () => cache,
  }
})

const { useNuxtQuery } = await import('@harlan-zw/nuxt-use-query/query')

beforeEach(async () => {
  const { nextTick } = await import('vue')
  cache.lastFetched.clear()
  cache.refCounts.clear()
  for (const t of cache.gcTimers.values()) clearTimeout(t)
  cache.gcTimers.clear()
  fetchState = {
    data: ref<any>(undefined),
    status: ref('idle'),
    refresh: vi.fn(() => Promise.resolve()),
  }
  callHook = vi.fn(() => Promise.resolve())
  runtimeConfig = {
    public: {
      nuxtUseQuery: {
        telemetry: { enabled: false },
      },
    },
  }
  void nextTick
})

async function tick() {
  const { nextTick } = await import('vue')
  await nextTick()
}

describe('useNuxtQuery keepPreviousData', () => {
  it('treats an enabled idle query without data as pending', () => {
    const query = useNuxtQuery('/api/x', { key: 'q' })

    expect(query.isPending.value).toBe(true)
  })

  it('holds the previous result while a new key loads, flagging isPlaceholderData', async () => {
    const { displayData, isPlaceholderData } = useNuxtQuery<{ n: number }>('/api/x', { key: 'q' })

    expect(displayData.value).toBeUndefined()
    expect(isPlaceholderData.value).toBe(false)

    fetchState.data.value = { n: 1 }
    await tick()
    expect(displayData.value).toEqual({ n: 1 })

    fetchState.data.value = undefined
    await tick()
    expect(displayData.value).toEqual({ n: 1 })
    expect(isPlaceholderData.value).toBe(true)

    fetchState.data.value = { n: 2 }
    await tick()
    expect(displayData.value).toEqual({ n: 2 })
    expect(isPlaceholderData.value).toBe(false)
  })

  it('does not retain previous data when keepPreviousData is false', async () => {
    const { displayData } = useNuxtQuery<{ n: number }>('/api/x', { key: 'q', keepPreviousData: false })
    fetchState.data.value = { n: 1 }
    await tick()
    fetchState.data.value = undefined
    await tick()
    expect(displayData.value).toBeUndefined()
  })

  it('treats null as resolved data, not as an empty placeholder', async () => {
    const query = useNuxtQuery<null>('/api/x', { key: 'q' })

    fetchState.data.value = null
    fetchState.status.value = 'success'
    await tick()
    fetchState.status.value = 'pending'

    expect(query.displayData.value).toBeNull()
    expect(query.isPlaceholderData.value).toBe(false)
    expect(query.isPending.value).toBe(false)
    expect(query.isFetching.value).toBe(true)
  })
})

describe('useNuxtQuery server deadline', () => {
  it('enables server fetching when a server deadline is configured', () => {
    useNuxtQuery('/api/x', {
      key: 'q',
      server: { deadline: 50 },
    })

    expect(lastUseFetchOpts.server).toBe(true)
  })

  it('rejects an invalid server deadline', () => {
    expect(() => useNuxtQuery('/api/x', {
      key: 'q',
      server: { deadline: 0 },
    }))
      .toThrow('Query server deadline must be a positive number or a function.')
  })
})

describe('useNuxtQuery runtime config', () => {
  it('surfaces runtime config failures', () => {
    const error = new Error('runtime config unavailable')
    runtimeConfig = error

    expect(() => useNuxtQuery('/api/x', { key: 'q' })).toThrow(error)
  })
})

describe('useNuxtQuery fetch stamping', () => {
  it('records a fetch only on a real pending → success transition', async () => {
    useNuxtQuery('/api/x', { key: 'q' })
    expect(cache.lastFetched.has('q')).toBe(false)
    fetchState.status.value = 'pending'
    await tick()
    fetchState.status.value = 'success'
    await tick()
    expect(cache.lastFetched.has('q')).toBe(true)
  })

  it('emits Nuxt app telemetry hooks for query start and finish', async () => {
    runtimeConfig.public.nuxtUseQuery.telemetry.enabled = true
    useNuxtQuery('/api/x', { key: 'q' })

    await lastUseFetchOpts.onRequest({})
    await lastUseFetchOpts.onResponse({})

    expect(callHook).toHaveBeenCalledWith(
      NUXT_USE_QUERY_TELEMETRY_HOOKS.queryStart,
      expect.objectContaining({
        key: 'q',
        request: '/api/x',
      }),
    )
    expect(callHook).toHaveBeenCalledWith(
      NUXT_USE_QUERY_TELEMETRY_HOOKS.queryFinish,
      expect.objectContaining({
        key: 'q',
        request: '/api/x',
        status: 'success',
      }),
    )
  })

  it('does not install transport interceptors when telemetry is disabled', () => {
    useNuxtQuery('/api/x', { key: 'q' })

    expect(lastUseFetchOpts).not.toHaveProperty('onRequest')
    expect(lastUseFetchOpts).not.toHaveProperty('onRequestError')
    expect(lastUseFetchOpts).not.toHaveProperty('onResponse')
    expect(lastUseFetchOpts).not.toHaveProperty('onResponseError')
    expect(callHook).not.toHaveBeenCalled()
  })

  it('does not emit a success finish before an HTTP response error', async () => {
    runtimeConfig.public.nuxtUseQuery.telemetry.enabled = true
    useNuxtQuery('/api/x', { key: 'q' })

    const error = new Error('server failed')
    const context = {
      error,
      response: { ok: false, status: 500 },
    }
    await lastUseFetchOpts.onRequest(context)
    await lastUseFetchOpts.onResponse(context)
    await lastUseFetchOpts.onResponseError(context)

    const finishes = callHook.mock.calls.filter(([name]: [string]) => name === NUXT_USE_QUERY_TELEMETRY_HOOKS.queryFinish)
    expect(finishes).toHaveLength(1)
    expect(finishes[0][1]).toEqual(expect.objectContaining({
      error,
      status: 'error',
    }))
  })

  it('emits success for ignored HTTP response errors', async () => {
    runtimeConfig.public.nuxtUseQuery.telemetry.enabled = true
    useNuxtQuery('/api/x', { ignoreResponseError: true, key: 'q' })

    const context = {
      response: { ok: false, status: 404 },
    }
    await lastUseFetchOpts.onRequest(context)
    await lastUseFetchOpts.onResponse(context)

    expect(callHook).toHaveBeenCalledWith(
      NUXT_USE_QUERY_TELEMETRY_HOOKS.queryFinish,
      expect.objectContaining({
        key: 'q',
        status: 'success',
      }),
    )
  })

  it('reports a thrown response hook as a single error finish', async () => {
    runtimeConfig.public.nuxtUseQuery.telemetry.enabled = true
    const error = new Error('hook failed')
    useNuxtQuery('/api/x', {
      key: 'q',
      onResponse: () => {
        throw error
      },
    })

    const context = {}
    await lastUseFetchOpts.onRequest(context)
    await expect(lastUseFetchOpts.onResponse(context)).rejects.toThrow(error)
    await lastUseFetchOpts.onResponseError(context)

    const finishes = callHook.mock.calls.filter(([name]: [string]) => name === NUXT_USE_QUERY_TELEMETRY_HOOKS.queryFinish)
    expect(finishes).toHaveLength(1)
    expect(finishes[0][1]).toEqual(expect.objectContaining({
      error,
      status: 'error',
    }))
  })

  it('keeps the started query key and request for reactive inputs', async () => {
    runtimeConfig.public.nuxtUseQuery.telemetry.enabled = true
    const key = ref('first')
    const request = ref('/api/first')
    useNuxtQuery(request, { key })

    const context = {}
    await lastUseFetchOpts.onRequest(context)
    key.value = 'second'
    request.value = '/api/second'
    await lastUseFetchOpts.onResponse(context)

    expect(callHook).toHaveBeenCalledWith(
      NUXT_USE_QUERY_TELEMETRY_HOOKS.queryFinish,
      expect.objectContaining({
        key: 'first',
        request: '/api/first',
        status: 'success',
      }),
    )
  })
})

describe('useNuxtQuery enabled gate', () => {
  it('passes the reactive gate and immediate: false to useFetch when initially disabled', () => {
    const enabled = ref(false)
    useNuxtQuery('/api/x', { key: 'q', enabled })
    expect(lastUseFetchOpts.enabled.value).toBe(false)
    expect(lastUseFetchOpts.immediate).toBe(false)

    enabled.value = true
    expect(lastUseFetchOpts.enabled.value).toBe(true)
  })

  it('passes immediate: true (default) when enabled', () => {
    useNuxtQuery('/api/x', { key: 'q' })
    expect(lastUseFetchOpts.enabled.value).toBe(true)
    expect(lastUseFetchOpts.immediate).toBe(true)
  })

  it('refreshes once when enabled flips false → true', async () => {
    const enabled = ref(false)
    useNuxtQuery('/api/x', { key: 'q', enabled, staleTime: 60_000 })
    expect(fetchState.refresh).not.toHaveBeenCalled()

    enabled.value = true
    await tick()
    expect(fetchState.refresh).toHaveBeenCalledOnce()

    cache.lastFetched.set('q', Date.now())
    enabled.value = false
    await tick()
    enabled.value = true
    await tick()
    expect(fetchState.refresh).toHaveBeenCalledOnce()
  })

  it('refreshes when enabled flips for never-fetched immutable queries', async () => {
    const enabled = ref(false)
    useNuxtQuery('/api/x', { key: 'q', enabled, staleTime: Number.POSITIVE_INFINITY })

    enabled.value = true
    await tick()

    expect(fetchState.refresh).toHaveBeenCalledOnce()
  })
})

describe('useNuxtQuery TanStack-style refetch aliases', () => {
  it('exposes isPending and isFetching flags', () => {
    const query = useNuxtQuery('/api/x', { key: 'q' })
    fetchState.status.value = 'pending'

    expect(query.isPending.value).toBe(true)
    expect(query.isFetching.value).toBe(true)

    fetchState.data.value = { n: 1 }
    expect(query.isPending.value).toBe(false)
    expect(query.isFetching.value).toBe(true)
  })

  it('accepts static staleTime', () => {
    useNuxtQuery('/api/x', { key: 'q', staleTime: 'static' })
    expect(lastUseFetchOpts.key.value).toBe('q')
  })
})

describe('useNuxtQuery staleTime default', () => {
  // Regression: an earlier change bumped this to 30_000 to "dedupe sibling
  // mounts", but Nuxt's useAsyncData already dedupes concurrent fetches by
  // key. The documented default (README) is 0, matching TanStack v5.
  it('defaults staleTime to 0 so getCachedData treats any prior fetch as stale', () => {
    useNuxtQuery('/api/x', { key: 'q' })
    cache.lastFetched.set('q', Date.now())
    const cached = lastUseFetchOpts.getCachedData('q', {}, { cause: 'initial' })
    expect(cached).toBeUndefined()
  })

  it('returns cached data when staleTime is explicitly non-zero and within window', () => {
    const nuxtApp: any = {
      payload: {
        data: {
          q: { hit: true },
        },
      },
    }
    useNuxtQuery('/api/x', { key: 'q', staleTime: 60_000 })
    cache.lastFetched.set('q', Date.now())
    const cached = lastUseFetchOpts.getCachedData('q', nuxtApp, { cause: 'initial' })
    expect(cached).toEqual({ hit: true })
  })
})

describe('useNuxtQuery refetchInterval', () => {
  it('does not start polling when refetchInterval is undefined', () => {
    lastIntervalFn = undefined
    useNuxtQuery('/api/x', { key: 'q' })
    expect(lastIntervalFn).toBeUndefined()
  })

  it('does not start polling when refetchInterval is false', () => {
    lastIntervalFn = undefined
    useNuxtQuery('/api/x', { key: 'q', refetchInterval: false })
    expect(lastIntervalFn).toBeUndefined()
  })

  it('invokes refresh when the interval fn fires and enabled is true', () => {
    useNuxtQuery('/api/x', { key: 'q', refetchInterval: 30_000 })
    expect(lastIntervalFn.resume).toHaveBeenCalledOnce()
    expect(lastIntervalFn.interval.value).toBe(30_000)
    expect(fetchState.refresh).not.toHaveBeenCalled()
    lastIntervalFn.fn()
    expect(fetchState.refresh).toHaveBeenCalledOnce()
  })

  it('polls only after cached data becomes stale', () => {
    cache.lastFetched.set('q', Date.now())
    useNuxtQuery('/api/x', { key: 'q', staleTime: 30_000, refetchInterval: 10_000 })
    lastIntervalFn.fn()
    expect(fetchState.refresh).not.toHaveBeenCalled()

    cache.lastFetched.set('q', Date.now() - 30_001)
    lastIntervalFn.fn()
    expect(fetchState.refresh).toHaveBeenCalledOnce()
  })

  it('does not fire the polled refresh when enabled is false', () => {
    useNuxtQuery('/api/x', { key: 'q', refetchInterval: 30_000, enabled: false })
    lastIntervalFn.fn()
    expect(fetchState.refresh).not.toHaveBeenCalled()
  })

  it('pauses and resumes polling for reactive falsey intervals', async () => {
    const interval = ref<number | false>(false)
    useNuxtQuery('/api/x', { key: 'q', refetchInterval: interval })

    expect(lastIntervalFn.pause).toHaveBeenCalledOnce()
    expect(lastIntervalFn.interval.value).toBe(0)

    interval.value = 1_000
    await tick()
    expect(lastIntervalFn.resume).toHaveBeenCalledOnce()
    expect(lastIntervalFn.interval.value).toBe(1_000)

    lastIntervalFn.fn()
    expect(fetchState.refresh).toHaveBeenCalledOnce()

    interval.value = false
    await tick()
    expect(lastIntervalFn.pause).toHaveBeenCalledTimes(2)
    expect(lastIntervalFn.interval.value).toBe(0)

    lastIntervalFn.fn()
    expect(fetchState.refresh).toHaveBeenCalledOnce()
  })
})

describe('shouldRefetchOnMount', () => {
  it('refetches stale resolved data in the browser', async () => {
    const { shouldRefetchOnMount } = await import('../src/runtime/query-lifecycle')
    cache.lastFetched.set('q', Date.now() - 10_000)

    expect(shouldRefetchOnMount({
      cache,
      data: { n: 1 },
      isServerRender: false,
      key: 'q',
      option: true,
      staleTime: 1,
      status: 'success',
    })).toBe(true)
  })

  it('never refetches during server rendering', async () => {
    const { shouldRefetchOnMount } = await import('../src/runtime/query-lifecycle')
    cache.lastFetched.set('q', Date.now() - 10_000)

    expect(shouldRefetchOnMount({
      cache,
      data: { n: 1 },
      isServerRender: true,
      key: 'q',
      option: true,
      staleTime: 1,
      status: 'success',
    })).toBe(false)
  })

  it('never refetches during server rendering with refetchOnMount always', async () => {
    const { shouldRefetchOnMount } = await import('../src/runtime/query-lifecycle')

    expect(shouldRefetchOnMount({
      cache,
      data: { n: 1 },
      isServerRender: true,
      key: 'q',
      option: 'always',
      staleTime: 0,
      status: 'success',
    })).toBe(false)
  })
})

describe('useNuxtQuery refetchOnMount', () => {
  it('refreshes stale resolved data on mount when refetchOnMount is true', () => {
    fetchState.data.value = { n: 1 }
    fetchState.status.value = 'success'
    cache.lastFetched.set('q', Date.now() - 10_000)

    useNuxtQuery('/api/x', { key: 'q', staleTime: 1 })

    expect(fetchState.refresh).toHaveBeenCalledOnce()
  })

  it('does not double-refresh the initial pending fetch', () => {
    fetchState.status.value = 'pending'

    useNuxtQuery('/api/x', { key: 'q' })

    expect(fetchState.refresh).not.toHaveBeenCalled()
  })
})

describe('useNuxtQuery SSR deferred sentinel isolation', () => {
  it('hides the internal ssr-deferred payload from sync watchers before status flips to success', async () => {
    const { effectScope, watch } = await import('vue')
    const { createQuerySsrDeferredPayload } = await import('../src/runtime/query-server-option')
    const rawData = fetchState.data
    fetchState.status.value = 'pending'

    const scope = effectScope()
    try {
      const seen: unknown[] = []
      const query = scope.run(() => {
        const q = useNuxtQuery<{ user: { id: string } }>('/api/caller', { key: 'caller' })
        watch(q.data, (value) => {
          seen.push(value)
          if (value)
            void value.user.id
        }, { flush: 'sync', immediate: true })
        return q
      })!

      // Nuxt's useAsyncData writes `data.value = transformResult` before flipping `status.value = 'success'`.
      expect(() => {
        rawData.value = createQuerySsrDeferredPayload()
      }).not.toThrow()
      expect(query.data.value).toBeUndefined()
      expect(query.displayData.value).toBeUndefined()
      expect(seen).toEqual([undefined])

      const resolved = {
        user: { id: 'u_1' },
      }
      rawData.value = resolved
      expect(query.data.value).toEqual(resolved)
      expect(seen).toEqual([undefined, resolved])

      const updated = {
        user: { id: 'u_2' },
      }
      query.data.value = updated
      expect(rawData.value).toEqual(updated)
      expect(query.data.value).toEqual(updated)
    }
    finally {
      scope.stop()
    }
  })

  it('preserves shallow ref triggerRef notifications on query.data and raw data', async () => {
    const { effectScope, isShallow, shallowRef, triggerRef, watch } = await import('vue')
    const rawData = shallowRef<{ count: number } | undefined>({ count: 0 })
    fetchState.data = rawData
    fetchState.status.value = 'success'

    const scope = effectScope()
    try {
      const counts: Array<number | undefined> = []
      const query = scope.run(() => {
        const q = useNuxtQuery<{ count: number }>('/api/counter', { key: 'counter' })
        watch(q.data, (value) => {
          counts.push(value?.count)
        }, { flush: 'sync' })
        return q
      })!

      expect(isShallow(query.data)).toBe(true)

      query.data.value!.count = 1
      triggerRef(query.data)
      expect(counts).toEqual([1])

      rawData.value!.count = 2
      triggerRef(rawData)
      expect(counts).toEqual([1, 2])
    }
    finally {
      scope.stop()
    }
  })

  it('applies pick inside transform so SSR-deferred sentinels are not stripped by Nuxt', async () => {
    const { isQuerySsrDeferredPayload, runWithQuerySsrDeadline } = await import('../src/runtime/query-server-option')
    useNuxtQuery<{ title: string, secret: string }>('/api/doc', {
      key: 'doc',
      pick: ['title'],
    })

    expect(lastUseFetchOpts.pick).toBeUndefined()
    expect(lastUseFetchOpts.transform({ title: 'Hello', secret: 'drop' })).toEqual({ title: 'Hello' })

    const deferred = await runWithQuerySsrDeadline({
      deadline: 0,
      onDeferred: () => {},
      run: () => Promise.resolve({ title: 'Late', secret: 'drop' }),
      signal: new AbortController().signal,
    })
    const transformed = lastUseFetchOpts.transform(deferred)
    expect(isQuerySsrDeferredPayload(transformed)).toBe(true)
  })

  it('does not trigger shallow data watchers during SSR-deferred sentinel set and clear', async () => {
    const { effectScope, shallowRef, watch } = await import('vue')
    const { createQuerySsrDeferredPayload } = await import('../src/runtime/query-server-option')
    const rawData = shallowRef<unknown>(undefined)
    fetchState.data = rawData
    fetchState.status.value = 'pending'

    const scope = effectScope()
    try {
      const seen: unknown[] = []
      const query = scope.run(() => {
        const q = useNuxtQuery<{ id: string }>('/api/shallow-deferred', { key: 'shallow-deferred' })
        watch(q.data, (value) => {
          seen.push(value)
        }, { flush: 'sync' })
        return q
      })!

      rawData.value = createQuerySsrDeferredPayload()
      rawData.value = undefined
      expect(seen).toEqual([])

      const resolved = { id: 'u_1' }
      rawData.value = resolved
      expect(query.data.value).toEqual(resolved)
      expect(seen).toEqual([resolved])
    }
    finally {
      scope.stop()
    }
  })

  it('preserves inherited getters when applying pick inside transform', () => {
    useNuxtQuery<{ title: string, secret: string }>('/api/doc-getter', {
      key: 'doc-getter',
      pick: ['title'],
    })

    const payload = Object.create({
      get title() {
        return 'Inherited title'
      },
    })
    payload.secret = 'drop'

    expect(lastUseFetchOpts.transform(payload)).toEqual({ title: 'Inherited title' })
  })
})
