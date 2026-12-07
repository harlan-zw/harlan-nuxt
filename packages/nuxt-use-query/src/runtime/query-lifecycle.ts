import type { ComputedRef, Ref } from 'vue'
import type { QueryStaleTime } from './cache'
import type { useQueryCache } from './composables/useQueryCache'
import { useIntervalFn } from '@vueuse/core'
import { computed, customRef, getCurrentScope, isShallow, onScopeDispose, shallowRef, toValue, watch } from 'vue'
import { clearNuxtData } from '#app'
import { isQueryStale, markQueryFetched, retainQuery } from './cache'
import { useSharedQueryDocumentVisibility, useSharedQueryReconnectSignal } from './query-browser-state'
import { isQuerySsrDeferredPayload } from './query-server-option'

// The post-fetch lifecycle shared by every query primitive, regardless of how
// the underlying request is made (`useFetch` URL or `useAsyncData` handler).
// It only touches the `AsyncData` surface (`data` / `status` / `refresh`), so
// both `useNuxtQuery` and `useNuxtAsyncQuery` wire identical SWR, GC, and
// refetch-trigger behaviour by handing their query object to this function.

/** The minimal `AsyncData` surface this lifecycle reads/extends. */
export interface LifecycleQuery {
  data: Ref<any>
  status: Ref<string>
  refresh: () => Promise<void>
  displayData?: ComputedRef<any>
  isPlaceholderData?: ComputedRef<boolean>
  isPending?: ComputedRef<boolean>
  isFetching?: ComputedRef<boolean>
}

export interface QueryLifecycleOptions {
  cache: ReturnType<typeof useQueryCache>
  key: ComputedRef<string>
  enabled: ComputedRef<boolean>
  gcTime: number
  staleTime: QueryStaleTime
  ssrDeferred: Ref<boolean>
  keepPreviousData: boolean
  refetchInterval?: import('vue').MaybeRefOrGetter<number | false | null | undefined>
  refetchOnMount: boolean | 'always'
  refetchOnWindowFocus: boolean | 'always'
  refetchOnReconnect: boolean | 'always'
}

export function applyQueryLifecycle<TQuery extends LifecycleQuery>(
  query: TQuery,
  opts: QueryLifecycleOptions,
) {
  const {
    cache,
    enabled,
    gcTime,
    key,
    keepPreviousData,
    refetchInterval,
    refetchOnMount,
    refetchOnReconnect,
    refetchOnWindowFocus,
    staleTime,
    ssrDeferred,
  } = opts

  // Hide the internal SSR-deferred sentinel before Nuxt flips `status` to `success`,
  // so synchronous watchers never observe it as resolved response data, while
  // preserving shallow `triggerRef` notifications from `query.data` and `rawData`.
  const rawData = query.data
  let rawWasSentinel = isQuerySsrDeferredPayload(rawData.value)
  let hadVisibleValue = !rawWasSentinel && rawData.value !== undefined
  const data = customRef((track, trigger) => {
    watch(rawData, (next) => {
      const isSentinel = isQuerySsrDeferredPayload(next)
      const suppress = (isSentinel && !hadVisibleValue) || (rawWasSentinel && next === undefined)
      rawWasSentinel = isSentinel
      hadVisibleValue = !isSentinel && next !== undefined
      if (!suppress)
        trigger()
    }, { flush: 'sync' })
    return {
      get() {
        track()
        return isQuerySsrDeferredPayload(rawData.value)
          ? undefined
          : rawData.value
      },
      set(value) {
        rawData.value = value
      },
    }
  })
  if (isShallow(rawData)) {
    Object.defineProperty(data, '__v_isShallow', {
      value: true,
    })
  }

  const previousData = shallowRef()
  watch(data, (value) => {
    if (!ssrDeferred.value && value !== undefined)
      previousData.value = value
  }, { immediate: true })
  const isPlaceholderData = computed(() => {
    return keepPreviousData && data.value === undefined && previousData.value !== undefined
  })
  const displayData = computed(() => {
    return isPlaceholderData.value ? previousData.value : data.value
  })

  watch([ssrDeferred, query.status], ([deferred, status]) => {
    if (deferred && status === 'success') {
      rawData.value = undefined
      query.status.value = 'idle'
    }
  }, { flush: 'sync' })

  const isPending = computed(() => ssrDeferred.value || (enabled.value && data.value === undefined && query.status.value !== 'error' && query.status.value !== 'success'))
  const isFetching = computed(() => query.status.value === 'pending')

  let release: (() => void) | undefined
  watch(key, (next) => {
    release?.()
    release = retainQuery(cache, next, gcTime, () => clearNuxtData(next))
  }, { immediate: true })
  if (getCurrentScope())
    onScopeDispose(() => release?.())

  watch(query.status, (status, previous) => {
    if (previous === 'pending' && status === 'success')
      markQueryFetched(cache, key.value)
  })

  watch(enabled, (next, previous) => {
    if (next && previous === false && isQueryStale(cache, key.value, staleTime))
      void query.refresh()
  })

  if (enabled.value && shouldRefetchOnMount({
    cache,
    data: data.value,
    isServerRender: import.meta.server,
    key: key.value,
    option: refetchOnMount,
    staleTime,
    status: query.status.value,
  })) {
    void query.refresh()
  }

  if (import.meta.client) {
    if (refetchOnWindowFocus) {
      const visibility = useSharedQueryDocumentVisibility()
      watch(visibility, (state) => {
        if (state === 'visible')
          refetchIfAllowed(query, enabled.value, key.value, cache, staleTime, refetchOnWindowFocus)
      })
    }

    if (refetchOnReconnect) {
      const reconnectSignal = useSharedQueryReconnectSignal()
      watch(reconnectSignal, () => {
        refetchIfAllowed(query, enabled.value, key.value, cache, staleTime, refetchOnReconnect)
      })
    }
  }

  if (refetchInterval !== false && refetchInterval != null) {
    const intervalMs = computed(() => normalizeRefetchInterval(toValue(refetchInterval)))
    const interval = useIntervalFn(() => {
      if (enabled.value && intervalMs.value > 0 && isQueryStale(cache, key.value, staleTime))
        void query.refresh()
    }, intervalMs, { immediate: false })
    watch(intervalMs, (ms) => {
      if (ms > 0)
        interval.resume()
      else
        interval.pause()
    }, { immediate: true })
  }

  return Object.assign(query, {
    data,
    displayData,
    isPlaceholderData,
    isPending,
    isFetching,
  })
}

function normalizeRefetchInterval(value: number | false | null | undefined): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? value
    : 0
}

export interface RefetchOnMountInput {
  cache: ReturnType<typeof useQueryCache>
  data: unknown
  /**
   * Refetch on mount is a browser behaviour. During server rendering the data
   * was fetched moments ago in the same render, so a sibling mount that
   * refetches only doubles the upstream load and races the response.
   */
  isServerRender: boolean
  key: string
  option: boolean | 'always'
  staleTime: QueryStaleTime
  status: string
}

export function shouldRefetchOnMount(input: RefetchOnMountInput): boolean {
  if (input.isServerRender || !input.option || input.status === 'pending')
    return false
  if (input.option === 'always')
    return true
  return hasResolvedQueryData(input) && isQueryStale(input.cache, input.key, input.staleTime)
}

function hasResolvedQueryData(input: Pick<RefetchOnMountInput, 'data' | 'status'>): boolean {
  return input.status === 'success' || input.data !== undefined
}

function refetchIfAllowed(
  query: { refresh: () => Promise<void> },
  enabled: boolean,
  key: string,
  cache: ReturnType<typeof useQueryCache>,
  staleTime: QueryStaleTime,
  option: boolean | 'always',
) {
  if (!enabled || !option)
    return
  if (option === 'always' || isQueryStale(cache, key, staleTime))
    void query.refresh()
}
