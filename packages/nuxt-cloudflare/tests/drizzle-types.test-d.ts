import type { SQL } from 'drizzle-orm'
import { blob, integer, sqliteTable, text } from 'drizzle-orm/sqlite-core'
import { inD1List } from '../src/drizzle'

const pages = sqliteTable('pages', {
  id: integer().primaryKey(),
  status: text({
    enum: ['active', 'held'],
  }),
  checkedAt: integer({ mode: 'timestamp' }),
  hash: blob({ mode: 'buffer' }),
})

export const conditions: SQL[] = [
  inD1List(pages.id, [1, 2] as readonly number[]),
  inD1List(pages.status, ['active']),
  inD1List(pages.checkedAt, [
    new Date(),
  ]),
  // @ts-expect-error The column stores numbers.
  inD1List(pages.id, ['1']),
  // @ts-expect-error The column has no such status.
  inD1List(pages.status, ['gone']),
  // @ts-expect-error NULL in a list matches nothing, and empties a NOT IN.
  inD1List(pages.status, [null]),
  // @ts-expect-error JSON cannot carry bytes.
  inD1List(pages.hash, [
    new Uint8Array(),
  ]),
]
