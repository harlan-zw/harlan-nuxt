import type { D1DatabaseLike, D1PreparedStatementLike } from '#cf-jobs/server'
import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it } from 'vitest'
import {
  createD1DurableJobRepository,
  DURABLE_JOB_FAILURE_EVIDENCE_LIMIT,
  parseDurableJobFailureEvidence,
  prepareDurableJob,
} from '#cf-jobs/server'

// Counts statements that reach the database, so a test can assert the claim
// costs one round trip without reading its SQL.
function createSqliteD1(): D1DatabaseLike & { _db: DatabaseSync, executed: number } {
  const db = new DatabaseSync(':memory:')
  const d1 = {
    _db: db,
    executed: 0,
    async exec(query: string) {
      db.exec(query)
    },
    prepare<T = unknown>(query: string): D1PreparedStatementLike<T> {
      const stmt = db.prepare(query)
      let bound: unknown[] = []
      const api: D1PreparedStatementLike<T> = {
        bind(...values: unknown[]) {
          bound = values
          return api
        },
        async run() {
          d1.executed++
          return {
            success: true,
            meta: {
              changes: Number(stmt.run(...(bound as never[])).changes),
            },
          }
        },
        async first<Result = T>() {
          d1.executed++
          return (stmt.get(...(bound as never[])) ?? null) as Result | null
        },
        async all<Result = T>() {
          d1.executed++
          return {
            results: stmt.all(...(bound as never[])) as Result[],
          }
        },
      }
      return api
    },
  }
  return d1
}

const LEASE = 300

async function setup() {
  const d1 = createSqliteD1()
  const repo = createD1DurableJobRepository(d1, { reclaimAfterSeconds: LEASE })
  await repo.migrate()
  const rec = await prepareDurableJob({
    name: 'x',
    payload: {},
    route: { queue: 'q', jobType: 'x' },
  })
  await repo.insertJob(rec)
  const evidence = () => parseDurableJobFailureEvidence(
    (d1._db.prepare('SELECT retry_reasons FROM jobs WHERE id = ?').get(rec.id) as { retry_reasons: string | null }).retry_reasons,
  )
  // Age the current reservation past the lease, as a dead attempt leaves it.
  const expire = (reservedAt: number) => d1._db.prepare('UPDATE jobs SET reserved_at = ? WHERE id = ?').run(reservedAt, rec.id)
  return {
    d1,
    repo,
    id: rec.id,
    evidence,
    expire,
  }
}

const now = () => Math.floor(Date.now() / 1000)

describe('claimJob reclaim evidence', () => {
  it('records nothing on a fresh claim', async () => {
    const { repo, id, evidence } = await setup()

    expect(await repo.claimJob(id)).not.toBeNull()
    expect(evidence()).toEqual([])
  })

  it('records one reclaimed entry with the expired reservation', async () => {
    const { repo, id, evidence, expire } = await setup()
    await repo.claimJob(id)
    const previousReservedAt = now() - LEASE - 60
    expire(previousReservedAt)

    const job = await repo.claimJob(id)

    expect(job?.attempts).toBe(2)
    const entries = evidence()
    expect(entries).toHaveLength(1)
    expect(entries[0]).toMatchObject({ _tag: 'reclaimed', previousReservedAt, attempt: 2 })
    expect(entries[0]).not.toHaveProperty('previousSettlement')
    expect(entries[0]!.at).toBeGreaterThanOrEqual(previousReservedAt + LEASE)
    expect(entries[0]!.description).toContain('possible isolate termination')
    expect(entries[0]!.description).toMatch(/^reclaimed@\d+: attempt 2 /)
  })

  it('records nothing when a live reservation blocks the claim', async () => {
    const { repo, id, evidence } = await setup()
    await repo.claimJob(id)

    expect(await repo.claimJob(id)).toBeNull()
    expect(evidence()).toEqual([])
  })

  it('accumulates repeated reclaims within the evidence limit', async () => {
    const { repo, id, evidence, expire } = await setup()
    await repo.claimJob(id)
    const reclaims = DURABLE_JOB_FAILURE_EVIDENCE_LIMIT + 2
    for (let i = 0; i < reclaims; i++) {
      expire(now() - LEASE - 1 - i)
      expect(await repo.claimJob(id)).not.toBeNull()
    }

    const entries = evidence()
    expect(entries).toHaveLength(DURABLE_JOB_FAILURE_EVIDENCE_LIMIT)
    expect(entries.every(entry => entry._tag === 'reclaimed')).toBe(true)
    // The oldest entries drop; the newest is the latest claim.
    expect(entries.map(entry => entry._tag === 'reclaimed' && entry.attempt)).toEqual(
      Array.from({ length: DURABLE_JOB_FAILURE_EVIDENCE_LIMIT }, (_, i) => reclaims + 1 - DURABLE_JOB_FAILURE_EVIDENCE_LIMIT + 1 + i),
    )
  })

  it('keeps every transient release when reclaims fill the log', async () => {
    const { repo, id, evidence, expire } = await setup()
    const releases = 6
    for (let i = 0; i < releases; i++) {
      const job = await repo.claimJob(id)
      await repo.releaseJob(job!, { error: `transient ${i}` })
    }
    await repo.claimJob(id)
    const reclaims = DURABLE_JOB_FAILURE_EVIDENCE_LIMIT * 2
    for (let i = 0; i < reclaims; i++) {
      expire(now() - LEASE - 1 - i)
      expect(await repo.claimJob(id)).not.toBeNull()
    }

    const entries = evidence()
    expect(entries).toHaveLength(DURABLE_JOB_FAILURE_EVIDENCE_LIMIT)
    expect(entries.filter(entry => entry._tag === 'release').map(entry => entry._tag === 'release' && entry.error))
      .toEqual(Array.from({ length: releases }, (_, i) => `transient ${i}`))
    // The newest reclaims fill the remaining slots, in order.
    expect(entries.filter(entry => entry._tag === 'reclaimed').map(entry => entry._tag === 'reclaimed' && entry.attempt))
      .toEqual([releases + reclaims, releases + reclaims + 1])
  })

  it('keeps release evidence and adds no reclaim after a released row is claimed again', async () => {
    const { repo, id, evidence } = await setup()
    const job = await repo.claimJob(id)
    await repo.releaseJob(job!, { error: 'boom' })

    expect(await repo.claimJob(id)).not.toBeNull()
    expect(evidence()).toEqual([
      expect.objectContaining({ _tag: 'release', error: 'boom' }),
    ])
  })

  it('names the settle the lost attempt reached when the delivery carries its marker', async () => {
    const { repo, id, evidence, expire } = await setup()
    await repo.claimJob(id)
    expire(now() - LEASE - 1)

    await repo.claimJob(id, {
      pendingSettlement: { status: 'completed', attempts: 1 },
    })

    expect(evidence()).toEqual([
      expect.objectContaining({ _tag: 'reclaimed', attempt: 2, previousSettlement: 'completed' }),
    ])
  })

  it('ignores a marker for a different attempt', async () => {
    const { repo, id, evidence, expire } = await setup()
    await repo.claimJob(id)
    expire(now() - LEASE - 1)

    await repo.claimJob(id, {
      pendingSettlement: { status: 'completed', attempts: 7 },
    })

    expect(evidence()[0]).not.toHaveProperty('previousSettlement')
  })

  it('reclaims in a single statement', async () => {
    const { d1, repo, id, expire } = await setup()
    await repo.claimJob(id)
    expire(now() - LEASE - 1)
    d1.executed = 0

    expect(await repo.claimJob(id)).not.toBeNull()
    expect(d1.executed).toBe(1)
  })
})

describe('parseDurableJobFailureEvidence', () => {
  it('reads no evidence from empty, legacy or malformed values', () => {
    expect(parseDurableJobFailureEvidence(null)).toEqual([])
    expect(parseDurableJobFailureEvidence('not json')).toEqual([])
    expect(parseDurableJobFailureEvidence('{"_tag":"release"}')).toEqual([])
    expect(parseDurableJobFailureEvidence(JSON.stringify([
      { _tag: 'unknown', at: 1, description: 'x' },
      'text',
    ]))).toEqual([])
  })
})
