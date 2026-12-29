/**
 * Zero-dependency per-tenant daily awake/failure budget and concurrent slot
 * accounting for Cloudflare Containers.
 *
 * Caps tenant container spend with two separate UTC daily budgets (default 2h
 * awake, 15m failure) so platform/container faults never consume a tenant's
 * productive budget, plus an in-memory concurrent slot pool with TTL pruning.
 */

/** Default productive daily awake budget per tenant: 2 hours. */
export const DEFAULT_CONTAINER_DAILY_AWAKE_MS = 2 * 60 * 60_000
/** Default daily failure budget per tenant: 15 minutes. */
export const DEFAULT_CONTAINER_DAILY_FAILED_MS = 15 * 60_000
/** Default idle sleep timeout accounted onto each container wake window: 60 seconds. */
export const DEFAULT_CONTAINER_SLEEP_AFTER_MS = 60_000
/** Default maximum concurrent in-flight slots per tenant. */
export const DEFAULT_CONTAINER_MAX_SLOTS = 2
/** Default maximum slot hold duration before stale-slot reclamation: 90 seconds. */
export const DEFAULT_CONTAINER_SLOT_TTL_MS = 90_000

const CAPACITY_EXHAUSTED_RE = /no container instance/i
const RATE_LIMITED_RE = /too many containers per second/i

export type ContainerBudgetKind = 'awake' | 'failed'

/** Persisted UTC daily usage window for one budget kind. */
export interface ContainerBudgetUsage {
  /** UTC day in `YYYY-MM-DD` format. */
  readonly day: string
  /** Cumulative billed milliseconds recorded for `day`. */
  readonly ms: number
  /** Epoch ms when the container is projected to go back to sleep. */
  readonly until: number
}

export interface ContainerBudgetConfig {
  readonly dailyAwakeMs: number
  readonly dailyFailedMs: number
  readonly sleepAfterMs: number
  readonly maxSlots: number
  readonly slotTtlMs: number
}

export interface ContainerBudgetStorage {
  get: <T = unknown>(key: string) => Promise<T | undefined>
  put: <T = unknown>(key: string, value: T) => Promise<void>
}

export interface ContainerSlotMetadata {
  readonly until: number
  startMs: number
}

export type ContainerSlotDecision
  = | { readonly _tag: 'Acquired', readonly slot: string, readonly expiresAtMs: number, readonly reused: boolean }
    | { readonly _tag: 'Rejected', readonly reason: 'daily-awake-limit', readonly spentMs: number, readonly limitMs: number }
    | { readonly _tag: 'Rejected', readonly reason: 'busy', readonly activeSlots: number, readonly maxSlots: number }

export type ContainerFailureBudgetDecision
  = | { readonly _tag: 'Allowed', readonly spentMs: number, readonly limitMs: number }
    | { readonly _tag: 'Rejected', readonly reason: 'daily-failed-limit', readonly spentMs: number, readonly limitMs: number }

export type ContainerStartFailureClass
  = | { readonly _tag: 'capacity-exhausted', readonly billable: false, readonly message: string }
    | { readonly _tag: 'rate-limited', readonly billable: false, readonly message: string }
    | { readonly _tag: 'container-fault', readonly billable: true, readonly message: string }

export interface ContainerBudgetGuardOptions extends Partial<ContainerBudgetConfig> {
  storage: ContainerBudgetStorage
  now?: () => number
  createSlotId?: () => string
  /** Optional prefix for storage keys (`<prefix>awake` and `<prefix>failed`). Defaults to `''`. */
  storagePrefix?: string
}

export interface ContainerBudgetGuard {
  readonly config: Readonly<ContainerBudgetConfig>
  acquireSlot: (existingSlot?: string | null) => Promise<ContainerSlotDecision>
  releaseSlot: (slot: string) => boolean
  activeSlotCount: () => number
  getSlotMeta: (slot: string) => ContainerSlotMetadata | undefined
  setSlotStartMs: (slot: string, startMs: number) => void
  checkFailureBudget: () => Promise<ContainerFailureBudgetDecision>
  getSpentMs: (budget: ContainerBudgetKind) => Promise<number>
  recordUsage: (budget: ContainerBudgetKind, sinceMs: number) => Promise<ContainerBudgetUsage>
}

function parsePositiveFinite(name: string, value: number | undefined, fallback: number): number {
  const resolved = value ?? fallback
  if (typeof resolved !== 'number' || !Number.isFinite(resolved) || resolved <= 0)
    throw new TypeError(`Container budget ${name} must be a positive finite number`)
  return resolved
}

function parsePositiveInteger(name: string, value: number | undefined, fallback: number): number {
  const resolved = value ?? fallback
  if (typeof resolved !== 'number' || !Number.isSafeInteger(resolved) || resolved < 1)
    throw new TypeError(`Container budget ${name} must be a positive integer`)
  return resolved
}

/** Validates and fills default container budget thresholds. */
export function resolveContainerBudgetConfig(
  options: Partial<ContainerBudgetConfig> = {},
): Readonly<ContainerBudgetConfig> {
  return Object.freeze({
    dailyAwakeMs: parsePositiveFinite('dailyAwakeMs', options.dailyAwakeMs, DEFAULT_CONTAINER_DAILY_AWAKE_MS),
    dailyFailedMs: parsePositiveFinite('dailyFailedMs', options.dailyFailedMs, DEFAULT_CONTAINER_DAILY_FAILED_MS),
    sleepAfterMs: parsePositiveFinite('sleepAfterMs', options.sleepAfterMs, DEFAULT_CONTAINER_SLEEP_AFTER_MS),
    maxSlots: parsePositiveInteger('maxSlots', options.maxSlots, DEFAULT_CONTAINER_MAX_SLOTS),
    slotTtlMs: parsePositiveFinite('slotTtlMs', options.slotTtlMs, DEFAULT_CONTAINER_SLOT_TTL_MS),
  })
}

/** Formats an epoch timestamp as its UTC calendar day (`YYYY-MM-DD`). */
export function utcBudgetDay(nowMs: number): string {
  return new Date(nowMs).toISOString().slice(0, 10)
}

/** Reads today's spent milliseconds from a saved usage record, resetting to `0` on a new UTC day. */
export function readContainerBudgetSpentMs(
  saved: ContainerBudgetUsage | undefined,
  nowMs: number,
): number {
  return saved?.day === utcBudgetDay(nowMs)
    ? saved.ms
    : 0
}

/**
 * Adds the awake or failed duration since `sinceMs` plus the projected idle
 * `sleepAfterMs` tail without double-counting overlapping windows.
 */
export function advanceContainerBudgetUsage(
  saved: ContainerBudgetUsage | undefined,
  input: { sinceMs: number, nowMs: number, sleepAfterMs: number },
): ContainerBudgetUsage {
  const day = utcBudgetDay(input.nowMs)
  const until = input.nowMs + input.sleepAfterMs
  const priorMs = saved?.day === day
    ? saved.ms
    : 0
  // Keep `saved.until` even across midnight so a sleep window already billed to
  // yesterday's final call is not billed a second time after 00:00 UTC.
  const addedMs = Math.max(0, until - Math.max(input.sinceMs, saved?.until ?? 0))
  return {
    day,
    ms: priorMs + addedMs,
    until: Math.max(until, saved?.until ?? 0),
  }
}

/**
 * Classifies a container start error to decide whether a container actually
 * ran (`billable: true`) or Cloudflare refused before starting one (`billable: false`).
 */
export function classifyContainerStartFailure(error: unknown): ContainerStartFailureClass {
  const message = error instanceof Error
    ? error.message
    : String(error)
  if (CAPACITY_EXHAUSTED_RE.test(message))
    return { _tag: 'capacity-exhausted', billable: false, message }
  if (RATE_LIMITED_RE.test(message))
    return { _tag: 'rate-limited', billable: false, message }
  return { _tag: 'container-fault', billable: true, message }
}

/**
 * Creates a per-tenant container budget and slot guard backed by Durable Object
 * storage (or any compatible key-value store).
 */
export function createContainerBudgetGuard(options: ContainerBudgetGuardOptions): ContainerBudgetGuard {
  const config = resolveContainerBudgetConfig(options)
  const now = options.now ?? (() => Date.now())
  const createSlotId = options.createSlotId ?? (() => crypto.randomUUID())
  const prefix = options.storagePrefix ?? ''
  const slots = new Map<string, ContainerSlotMetadata>()
  const usageQueues = new Map<ContainerBudgetKind, Promise<unknown>>()

  const storageKey = (budget: ContainerBudgetKind): string => `${prefix}${budget}`

  const pruneExpiredSlots = (currentMs: number): void => {
    for (const [slot, meta] of slots) {
      if (meta.until <= currentMs)
        slots.delete(slot)
    }
  }

  const getSpentMs = async (budget: ContainerBudgetKind): Promise<number> => {
    const saved = await options.storage.get<ContainerBudgetUsage>(storageKey(budget))
    return readContainerBudgetSpentMs(saved, now())
  }

  return {
    config,

    async acquireSlot(existingSlot?: string | null): Promise<ContainerSlotDecision> {
      const currentMs = now()
      pruneExpiredSlots(currentMs)

      if (existingSlot && slots.has(existingSlot)) {
        const held = slots.get(existingSlot)!
        return {
          _tag: 'Acquired',
          slot: existingSlot,
          expiresAtMs: held.until,
          reused: true,
        }
      }

      const spentMs = await getSpentMs('awake')
      if (spentMs >= config.dailyAwakeMs) {
        return {
          _tag: 'Rejected',
          reason: 'daily-awake-limit',
          spentMs,
          limitMs: config.dailyAwakeMs,
        }
      }

      if (slots.size >= config.maxSlots) {
        return {
          _tag: 'Rejected',
          reason: 'busy',
          activeSlots: slots.size,
          maxSlots: config.maxSlots,
        }
      }

      const slot = createSlotId()
      const expiresAtMs = currentMs + config.slotTtlMs
      slots.set(slot, { until: expiresAtMs, startMs: 0 })
      return {
        _tag: 'Acquired',
        slot,
        expiresAtMs,
        reused: false,
      }
    },

    releaseSlot(slot: string): boolean {
      return slots.delete(slot)
    },

    activeSlotCount(): number {
      pruneExpiredSlots(now())
      return slots.size
    },

    getSlotMeta(slot: string): ContainerSlotMetadata | undefined {
      pruneExpiredSlots(now())
      return slots.get(slot)
    },

    setSlotStartMs(slot: string, startMs: number): void {
      const held = slots.get(slot)
      if (held && startMs > 0)
        held.startMs = startMs
    },

    async checkFailureBudget(): Promise<ContainerFailureBudgetDecision> {
      const spentMs = await getSpentMs('failed')
      if (spentMs >= config.dailyFailedMs) {
        return {
          _tag: 'Rejected',
          reason: 'daily-failed-limit',
          spentMs,
          limitMs: config.dailyFailedMs,
        }
      }
      return { _tag: 'Allowed', spentMs, limitMs: config.dailyFailedMs }
    },

    getSpentMs,

    recordUsage(budget: ContainerBudgetKind, sinceMs: number): Promise<ContainerBudgetUsage> {
      if (typeof sinceMs !== 'number' || !Number.isFinite(sinceMs) || sinceMs <= 0)
        throw new TypeError('Container budget sinceMs must be a positive finite timestamp')

      // Capture the caller's completion timestamp before awaiting the queue.
      const recordedAtMs = now()
      const previous = usageQueues.get(budget) ?? Promise.resolve()
      const task = previous
        .catch(() => {
          // A prior storage failure must not permanently stall later budget writes.
        })
        .then(async () => {
          const key = storageKey(budget)
          const saved = await options.storage.get<ContainerBudgetUsage>(key)
          const next = advanceContainerBudgetUsage(saved, {
            sinceMs,
            nowMs: recordedAtMs,
            sleepAfterMs: config.sleepAfterMs,
          })
          await options.storage.put(key, next)
          return next
        })
      usageQueues.set(budget, task)
      return task
    },
  }
}
