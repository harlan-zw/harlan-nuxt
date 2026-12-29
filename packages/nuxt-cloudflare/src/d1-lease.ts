/**
 * Atomic compare-and-set lease for Cloudflare scheduled tasks backed by D1/SQLite.
 *
 * Works with any `D1Database`, `D1DatabaseSession`, or minimal `prepare()` runner
 * without requiring an ORM.
 */

/** Cloudflare's 15-minute wall for one scheduled invocation. */
export const D1_SCHEDULED_TASK_LEASE_MS = 900_000

/** Default SQLite table name for scheduled-task leases. */
export const DEFAULT_SCHEDULED_TASK_LEASES_TABLE = 'scheduled_task_leases'

const SQL_IDENTIFIER_RE = /^[a-z_]\w*$/i

export interface D1LeaseStatementLike {
  bind: (...values: never[]) => D1LeaseStatementLike
  first: (...args: never[]) => unknown
  run: (...args: never[]) => unknown
}

export interface D1LeaseDatabaseLike {
  prepare: (sql: string) => D1LeaseStatementLike
}

/** Outcome of requesting a scheduled-task lease. */
export type ScheduledTaskLease
  = | { readonly _tag: 'Acquired', readonly token: string, readonly expiresAtMs: number }
    | { readonly _tag: 'Held', readonly expiresAtMs: number | null }

export interface AcquireScheduledTaskLeaseInput {
  /** Stable identifier for the scheduled task. */
  task: string
  /** Current epoch time in milliseconds. Passed explicitly for deterministic tests. */
  nowMs: number
  /** Optional caller-supplied ownership token. Defaults to `crypto.randomUUID()`. */
  token?: string
  /** Lease duration in milliseconds. Defaults to `D1_SCHEDULED_TASK_LEASE_MS` (900,000 ms). */
  leaseMs?: number
  /** SQLite table name. Defaults to `'scheduled_task_leases'`. */
  table?: string
}

export interface ReleaseScheduledTaskLeaseInput {
  /** Stable identifier for the scheduled task. */
  task: string
  /** Ownership token returned when the lease was acquired. */
  token: string
  /** SQLite table name. Defaults to `'scheduled_task_leases'`. */
  table?: string
}

function validateTableName(table: string | undefined): string {
  const name = table ?? DEFAULT_SCHEDULED_TASK_LEASES_TABLE
  if (!SQL_IDENTIFIER_RE.test(name))
    throw new TypeError(`Invalid scheduled task lease table name: "${name}"`)
  return name
}

function validateNonEmptyString(label: string, value: string): string {
  if (typeof value !== 'string' || value.trim().length === 0)
    throw new TypeError(`Scheduled task lease ${label} must be a non-empty string`)
  return value
}

function validateFiniteNumber(label: string, value: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value))
    throw new TypeError(`Scheduled task lease ${label} must be a finite number`)
  return value
}

function validatePositiveDuration(value: number | undefined): number {
  const duration = value ?? D1_SCHEDULED_TASK_LEASE_MS
  if (typeof duration !== 'number' || !Number.isFinite(duration) || duration <= 0)
    throw new TypeError('Scheduled task lease leaseMs must be a positive finite number')
  return duration
}

function bindStatement(statement: D1LeaseStatementLike, values: readonly unknown[]): D1LeaseStatementLike {
  const bind = statement.bind as unknown as (...args: unknown[]) => D1LeaseStatementLike
  return bind.apply(statement, [...values])
}

/**
 * Returns the `CREATE TABLE IF NOT EXISTS` DDL for the scheduled-task lease table.
 */
export function scheduledTaskLeasesSchemaSql(table?: string): string {
  const tableName = validateTableName(table)
  return [
    `CREATE TABLE IF NOT EXISTS ${tableName} (`,
    '  task TEXT PRIMARY KEY NOT NULL,',
    '  token TEXT NOT NULL,',
    '  acquired_at_ms INTEGER NOT NULL,',
    '  expires_at_ms INTEGER NOT NULL',
    ')',
  ].join('\n')
}

/**
 * Atomically takes a task's lease or reports that another invocation still holds it.
 *
 * Uses one SQLite compare-and-set upsert (`ON CONFLICT(task) DO UPDATE ... WHERE expires_at_ms <= ? RETURNING ...`)
 * so overlapping cron invocations never race.
 */
export async function acquireScheduledTaskLease(
  database: D1LeaseDatabaseLike,
  input: AcquireScheduledTaskLeaseInput,
): Promise<ScheduledTaskLease> {
  const table = validateTableName(input.table)
  const task = validateNonEmptyString('task', input.task)
  const nowMs = validateFiniteNumber('nowMs', input.nowMs)
  const leaseMs = validatePositiveDuration(input.leaseMs)
  const token = input.token === undefined
    ? crypto.randomUUID()
    : validateNonEmptyString('token', input.token)
  const expiresAtMs = nowMs + leaseMs

  const upsertSql = `INSERT INTO ${table} (task, token, acquired_at_ms, expires_at_ms)
VALUES (?, ?, ?, ?)
ON CONFLICT(task) DO UPDATE SET
  token = excluded.token,
  acquired_at_ms = excluded.acquired_at_ms,
  expires_at_ms = excluded.expires_at_ms
WHERE ${table}.expires_at_ms <= ?
RETURNING token, expires_at_ms AS expiresAtMs`

  const upsert = bindStatement(database.prepare(upsertSql), [task, token, nowMs, expiresAtMs, nowMs])
  const row = await Promise.resolve((upsert.first as unknown as () => unknown)()) as { token?: unknown, expiresAtMs?: unknown } | null | undefined

  if (row?.token === token) {
    return {
      _tag: 'Acquired',
      token,
      expiresAtMs: Number(row.expiresAtMs),
    }
  }

  const selectSql = `SELECT expires_at_ms AS expiresAtMs FROM ${table} WHERE task = ?`
  const select = bindStatement(database.prepare(selectSql), [task])
  const held = await Promise.resolve((select.first as unknown as () => unknown)()) as { expiresAtMs?: unknown } | null | undefined

  return {
    _tag: 'Held',
    expiresAtMs: held?.expiresAtMs != null
      ? Number(held.expiresAtMs)
      : null,
  }
}

/**
 * Releases a task lease only if the caller's ownership token still holds it.
 */
export async function releaseScheduledTaskLease(
  database: D1LeaseDatabaseLike,
  input: ReleaseScheduledTaskLeaseInput,
): Promise<void> {
  const table = validateTableName(input.table)
  const task = validateNonEmptyString('task', input.task)
  const token = validateNonEmptyString('token', input.token)

  const deleteSql = `DELETE FROM ${table} WHERE task = ? AND token = ?`
  const statement = bindStatement(database.prepare(deleteSql), [task, token])
  await Promise.resolve((statement.run as unknown as () => unknown)())
}
