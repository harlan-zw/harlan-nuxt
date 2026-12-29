import type { ContainerBudgetStorage } from '../src/containers'
import { describe, expect, it } from 'vitest'
import {
  advanceContainerBudgetUsage,
  classifyContainerStartFailure,
  createContainerBudgetGuard,
  DEFAULT_CONTAINER_DAILY_AWAKE_MS,
  DEFAULT_CONTAINER_DAILY_FAILED_MS,
  readContainerBudgetSpentMs,
  resolveContainerBudgetConfig,
  utcBudgetDay,
} from '../src/containers'

function createMemoryStorage(): ContainerBudgetStorage {
  const store = new Map<string, unknown>()
  return {
    async get<T>(key: string) {
      return store.get(key) as T | undefined
    },
    async put<T>(key: string, value: T) {
      store.set(key, value)
    },
  }
}

describe('container budget pure math', () => {
  it('never double-counts overlapping awake windows on the same day or across UTC midnight', () => {
    const dayStart = Date.parse('2026-08-15T10:00:00.000Z')
    const first = advanceContainerBudgetUsage(undefined, {
      sinceMs: dayStart,
      nowMs: dayStart + 5_000,
      sleepAfterMs: 60_000,
    })
    expect(first).toEqual({
      day: '2026-08-15',
      ms: 65_000,
      until: dayStart + 65_000,
    })

    // Second query arrives 10s later while container is already awake until +65s.
    const second = advanceContainerBudgetUsage(first, {
      sinceMs: dayStart + 10_000,
      nowMs: dayStart + 15_000,
      sleepAfterMs: 60_000,
    })
    expect(second).toEqual({
      day: '2026-08-15',
      ms: 75_000,
      until: dayStart + 75_000,
    })

    // Cross UTC midnight while yesterday's sleep window overlaps 40s into today.
    const beforeMidnight = Date.parse('2026-08-15T23:59:50.000Z')
    const yesterday = advanceContainerBudgetUsage(undefined, {
      sinceMs: beforeMidnight - 5_000,
      nowMs: beforeMidnight,
      sleepAfterMs: 60_000,
    })
    const afterMidnight = Date.parse('2026-08-16T00:00:10.000Z')
    const nextDay = advanceContainerBudgetUsage(yesterday, {
      sinceMs: afterMidnight - 2_000,
      nowMs: afterMidnight,
      sleepAfterMs: 60_000,
    })
    expect(nextDay.day).toBe('2026-08-16')
    expect(nextDay.ms).toBe(20_000)
    expect(readContainerBudgetSpentMs(yesterday, afterMidnight)).toBe(0)
    expect(utcBudgetDay(afterMidnight)).toBe('2026-08-16')
  })

  it('classifies Cloudflare capacity and rate refusals as non-billable', () => {
    expect(classifyContainerStartFailure(new Error('No container instance available'))).toMatchObject({
      _tag: 'capacity-exhausted',
      billable: false,
    })
    expect(classifyContainerStartFailure(new Error('Too many containers per second'))).toMatchObject({
      _tag: 'rate-limited',
      billable: false,
    })
    expect(classifyContainerStartFailure(new Error('container crashed on /health'))).toMatchObject({
      _tag: 'container-fault',
      billable: true,
    })
  })

  it('rejects invalid budget configuration values', () => {
    expect(() => resolveContainerBudgetConfig({ maxSlots: 0 })).toThrow(TypeError)
    expect(() => resolveContainerBudgetConfig({ dailyAwakeMs: -1 })).toThrow(TypeError)
    expect(() => resolveContainerBudgetConfig({ dailyFailedMs: Number.NaN })).toThrow(TypeError)
  })
})

describe('createContainerBudgetGuard', () => {
  it('enforces max concurrent slots, reuses an existing slot, and prunes expired slots', async () => {
    let clock = Date.parse('2026-08-15T12:00:00.000Z')
    let nextId = 0
    const guard = createContainerBudgetGuard({
      storage: createMemoryStorage(),
      now: () => clock,
      createSlotId: () => `slot-${++nextId}`,
      maxSlots: 2,
      slotTtlMs: 90_000,
    })

    const s1 = await guard.acquireSlot()
    const s2 = await guard.acquireSlot()
    expect(s1).toEqual({
      _tag: 'Acquired',
      slot: 'slot-1',
      expiresAtMs: clock + 90_000,
      reused: false,
    })
    expect(s2).toEqual({
      _tag: 'Acquired',
      slot: 'slot-2',
      expiresAtMs: clock + 90_000,
      reused: false,
    })

    // Reusing an active slot succeeds even when at capacity.
    expect(await guard.acquireSlot('slot-1')).toEqual({
      _tag: 'Acquired',
      slot: 'slot-1',
      expiresAtMs: clock + 90_000,
      reused: true,
    })

    // Third distinct caller is rejected as busy.
    expect(await guard.acquireSlot()).toEqual({
      _tag: 'Rejected',
      reason: 'busy',
      activeSlots: 2,
      maxSlots: 2,
    })

    guard.setSlotStartMs('slot-1', 1_250)
    expect(guard.getSlotMeta('slot-1')?.startMs).toBe(1_250)

    // Advance past slot TTL; expired slots are reclaimed automatically.
    clock += 90_000
    expect(guard.activeSlotCount()).toBe(0)
    const s3 = await guard.acquireSlot()
    expect(s3).toMatchObject({ _tag: 'Acquired', slot: 'slot-3', reused: false })
    expect(guard.releaseSlot('slot-3')).toBe(true)
    expect(guard.activeSlotCount()).toBe(0)
  })

  it('enforces daily awake and failure budgets independently and resets at 00:00 UTC', async () => {
    let clock = Date.parse('2026-08-15T23:00:00.000Z')
    const guard = createContainerBudgetGuard({
      storage: createMemoryStorage(),
      now: () => clock,
      sleepAfterMs: 60_000,
    })

    // Exhaust the 15m failure budget: awake slots stay allowed, failure check rejects.
    await guard.recordUsage('failed', clock - DEFAULT_CONTAINER_DAILY_FAILED_MS)
    expect(await guard.checkFailureBudget()).toMatchObject({
      _tag: 'Rejected',
      reason: 'daily-failed-limit',
      limitMs: DEFAULT_CONTAINER_DAILY_FAILED_MS,
    })
    expect(await guard.getSpentMs('awake')).toBe(0)
    const slot = await guard.acquireSlot()
    expect(slot._tag).toBe('Acquired')
    if (slot._tag === 'Acquired')
      guard.releaseSlot(slot.slot)

    // Exhaust the 2h awake budget: slot acquisition rejects.
    await guard.recordUsage('awake', clock - DEFAULT_CONTAINER_DAILY_AWAKE_MS)
    expect(await guard.acquireSlot()).toMatchObject({
      _tag: 'Rejected',
      reason: 'daily-awake-limit',
      limitMs: DEFAULT_CONTAINER_DAILY_AWAKE_MS,
    })

    // Next UTC day resets both budgets.
    clock = Date.parse('2026-08-16T00:05:00.000Z')
    expect(await guard.checkFailureBudget()).toMatchObject({ _tag: 'Allowed', spentMs: 0 })
    expect((await guard.acquireSlot())._tag).toBe('Acquired')
  })

  it('serializes concurrent recordUsage() writes so parallel slots never drop billed time', async () => {
    const base = Date.parse('2026-08-15T14:00:00.000Z')
    let clock = base
    const store = new Map<string, unknown>()
    const delayedStorage: ContainerBudgetStorage = {
      async get<T>(key: string) {
        await Promise.resolve()
        return store.get(key) as T | undefined
      },
      async put<T>(key: string, value: T) {
        await Promise.resolve()
        store.set(key, value)
      },
    }

    const guard = createContainerBudgetGuard({
      storage: delayedStorage,
      now: () => clock,
      sleepAfterMs: 60_000,
    })

    // Fire two concurrent writes with advancing clock; serialized execution keeps both increments.
    const first = guard.recordUsage('awake', base - 10_000)
    clock = base + 30_000
    const second = guard.recordUsage('awake', base + 20_000)
    const [r1, r2] = await Promise.all([first, second])

    expect(r1.ms).toBe(70_000)
    expect(r2.ms).toBe(100_000)
    expect(await guard.getSpentMs('awake')).toBe(100_000)
    expect(() => guard.recordUsage('awake', 0)).toThrow(TypeError)
  })
})
