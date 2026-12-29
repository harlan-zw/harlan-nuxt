import type { D1LeaseDatabaseLike } from '../src/d1'
import { describe, expect, it } from 'vitest'
import {
  acquireScheduledTaskLease,
  D1_SCHEDULED_TASK_LEASE_MS,
  releaseScheduledTaskLease,
  scheduledTaskLeasesSchemaSql,
} from '../src/d1'

interface LeaseRow {
  task: string
  token: string
  acquiredAtMs: number
  expiresAtMs: number
}

/** In-memory SQLite-faithful CAS implementation for testing the lease SQL contract. */
function createInMemoryLeaseDb(): { db: D1LeaseDatabaseLike, rows: Map<string, LeaseRow> } {
  const rows = new Map<string, LeaseRow>()

  function prepare(sql: string) {
    let params: unknown[] = []
    const statement = {
      bind(...values: unknown[]) {
        params = values
        return statement
      },
      async first() {
        if (/^\s*INSERT INTO\b/i.test(sql)) {
          const [task, token, acquiredAtMs, expiresAtMs, nowMs] = params as [string, string, number, number, number]
          const existing = rows.get(task)
          if (!existing || existing.expiresAtMs <= nowMs) {
            rows.set(task, {
              task,
              token,
              acquiredAtMs,
              expiresAtMs,
            })
            return { token, expiresAtMs }
          }
          return null
        }
        if (/^\s*SELECT\b/i.test(sql)) {
          const [task] = params as [string]
          const existing = rows.get(task)
          return existing
            ? { expiresAtMs: existing.expiresAtMs }
            : null
        }
        throw new Error(`Unexpected SQL in first(): ${sql}`)
      },
      async run() {
        if (/^\s*DELETE FROM\b/i.test(sql)) {
          const [task, token] = params as [string, string]
          const existing = rows.get(task)
          if (existing && existing.token === token)
            rows.delete(task)
          return { success: true }
        }
        throw new Error(`Unexpected SQL in run(): ${sql}`)
      },
    }
    return statement
  }

  return {
    db: { prepare } as unknown as D1LeaseDatabaseLike,
    rows,
  }
}

describe('scheduled task lease', () => {
  it('acquires an unheld lease, blocks overlapping runs, and hands over once expired', async () => {
    const { db } = createInMemoryLeaseDb()

    const first = await acquireScheduledTaskLease(db, {
      task: 'gsc-sync',
      nowMs: 1_000,
      token: 'run-1',
    })
    expect(first).toEqual({
      _tag: 'Acquired',
      token: 'run-1',
      expiresAtMs: 1_000 + D1_SCHEDULED_TASK_LEASE_MS,
    })

    const overlapping = await acquireScheduledTaskLease(db, {
      task: 'gsc-sync',
      nowMs: 2_000,
      token: 'run-2',
    })
    expect(overlapping).toEqual({
      _tag: 'Held',
      expiresAtMs: 1_000 + D1_SCHEDULED_TASK_LEASE_MS,
    })

    // Exact expiry boundary (`expires_at_ms <= nowMs`) allows takeover.
    const takeover = await acquireScheduledTaskLease(db, {
      task: 'gsc-sync',
      nowMs: 1_000 + D1_SCHEDULED_TASK_LEASE_MS,
      token: 'run-3',
      leaseMs: 60_000,
    })
    expect(takeover).toEqual({
      _tag: 'Acquired',
      token: 'run-3',
      expiresAtMs: 1_000 + D1_SCHEDULED_TASK_LEASE_MS + 60_000,
    })
  })

  it('releases only when the caller token still owns the lease', async () => {
    const { db, rows } = createInMemoryLeaseDb()

    await acquireScheduledTaskLease(db, {
      task: 'cleanup',
      nowMs: 100,
      token: 'owner-1',
      leaseMs: 5_000,
    })
    await releaseScheduledTaskLease(db, { task: 'cleanup', token: 'wrong-token' })
    expect(rows.has('cleanup')).toBe(true)

    await releaseScheduledTaskLease(db, { task: 'cleanup', token: 'owner-1' })
    expect(rows.has('cleanup')).toBe(false)

    const reacquired = await acquireScheduledTaskLease(db, {
      task: 'cleanup',
      nowMs: 200,
      token: 'owner-2',
      leaseMs: 5_000,
    })
    expect(reacquired._tag).toBe('Acquired')
  })

  it('rejects invalid table identifiers and malformed lease arguments', async () => {
    const { db } = createInMemoryLeaseDb()

    await expect(acquireScheduledTaskLease(db, {
      task: 'sync',
      nowMs: 100,
      table: 'leases; DROP TABLE users',
    })).rejects.toThrow(TypeError)

    await expect(acquireScheduledTaskLease(db, {
      task: '   ',
      nowMs: 100,
    })).rejects.toThrow(TypeError)

    await expect(acquireScheduledTaskLease(db, {
      task: 'sync',
      nowMs: 100,
      leaseMs: 0,
    })).rejects.toThrow(TypeError)

    expect(scheduledTaskLeasesSchemaSql()).toContain('CREATE TABLE IF NOT EXISTS scheduled_task_leases')
    expect(scheduledTaskLeasesSchemaSql('custom_leases')).toContain('CREATE TABLE IF NOT EXISTS custom_leases')
    expect(() => scheduledTaskLeasesSchemaSql('1bad')).toThrow(TypeError)
  })
})
