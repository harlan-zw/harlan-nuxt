import type { Column, ColumnBaseConfig, ColumnType, GetColumnData, SQL } from 'drizzle-orm'
import { inArray, sql } from 'drizzle-orm'

/**
 * The longest list that binds one parameter per item.
 *
 * SQLite plans every `in (select …)` as 25 rows. Beside another indexed
 * condition that makes a list of one id lose its index, so a short list keeps
 * the exact plan of `inArray`. Above ten items the guess is close enough.
 */
const SHORT_LIST_LENGTH = 10

/** A column that stores text or numbers. JSON cannot carry the bytes of a blob. */
export type D1ListColumn = Column<ColumnBaseConfig<ColumnType> & { driverParam: string | number }>

function encodeListValue(column: D1ListColumn, value: unknown): string | number {
  const stored: unknown = column.mapToDriverValue(value)
  // D1 binds a lone surrogate as U+FFFD, and JSON would keep it.
  if (typeof stored === 'string')
    return stored.toWellFormed()
  if (typeof stored === 'number' && Number.isFinite(stored))
    return stored
  throw new TypeError(`[nuxt-cloudflare] A list for column "${column.name}" can hold text and finite numbers only`)
}

/**
 * Tests a column against a list of any length, in one statement.
 *
 * Use it in place of Drizzle's `inArray`, which binds one parameter per item
 * and fails above the D1 limit of 100. This binds 10 parameters at most.
 * An empty list matches no row. For the opposite, write `not(inD1List(…))`.
 */
export function inD1List<TColumn extends D1ListColumn>(
  column: TColumn,
  values: ReadonlyArray<GetColumnData<TColumn, 'raw'>>,
): SQL {
  const stored = values.map(value => encodeListValue(column, value))
  return stored.length <= SHORT_LIST_LENGTH
    ? inArray(column, values)
    : sql`${column} in (select value from json_each(${JSON.stringify(stored)}))`
}
