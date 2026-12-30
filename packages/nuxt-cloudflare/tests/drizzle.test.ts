import type { SQL } from 'drizzle-orm'
import type { PlatformProxy } from 'wrangler'
import { and, eq, inArray, not } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/d1'
import { index, integer, real, sqliteTable, text } from 'drizzle-orm/sqlite-core'
import { resolve } from 'pathe'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { getPlatformProxy } from 'wrangler'
import { inD1List } from '../src/drizzle'

const pages = sqliteTable('pages', {
  id: integer().primaryKey(),
  publicId: text().notNull().unique(),
  teamId: integer().notNull(),
  status: text({
    enum: ['active', 'held'],
  }).notNull(),
  checkedAt: integer({ mode: 'timestamp_ms' }).notNull(),
  indexed: integer({ mode: 'boolean' }).notNull(),
  score: real().notNull(),
}, table => [
  index('pages_team').on(table.teamId),
  index('pages_status').on(table.status),
])

type Page = typeof pages.$inferSelect

const PAGE_COUNT = 3000
const ids = (count: number): number[] => Array.from({ length: count }, (_, position) => position + 1)
function page(id: number): Page {
  return {
    id,
    publicId: `page_${id}`,
    teamId: id % 300,
    status: 'active',
    checkedAt: new Date(id * 1000),
    indexed: true,
    score: id / 3,
  }
}

let proxy: PlatformProxy<{ DB: D1Database }>
let db: ReturnType<typeof drizzle>

beforeAll(async () => {
  proxy = await getPlatformProxy<{ DB: D1Database }>({
    configPath: resolve(import.meta.dirname, 'fixtures/d1/wrangler.jsonc'),
    persist: false,
  })
  db = drizzle(proxy.env.DB)
  await proxy.env.DB.batch([
    proxy.env.DB.prepare('CREATE TABLE pages (id INTEGER PRIMARY KEY, publicId TEXT NOT NULL UNIQUE, teamId INTEGER NOT NULL, status TEXT NOT NULL, checkedAt INTEGER NOT NULL, indexed INTEGER NOT NULL, score REAL NOT NULL)'),
    proxy.env.DB.prepare('CREATE INDEX pages_team ON pages(teamId)'),
    proxy.env.DB.prepare('CREATE INDEX pages_status ON pages(status)'),
    proxy.env.DB.prepare(`INSERT INTO pages WITH RECURSIVE n(id) AS (SELECT 1 UNION ALL SELECT id + 1 FROM n WHERE id < ${PAGE_COUNT}) SELECT id, 'page_' || id, id % 300, 'active', id * 1000, 1, id / 3.0 FROM n`),
  ])
}, 60_000)

afterAll(() => proxy.dispose())

async function matching(where: SQL): Promise<number[]> {
  const rows = await db.select({ id: pages.id }).from(pages).where(where).orderBy(pages.id)
  return rows.map(row => row.id)
}

async function plan(where: SQL): Promise<string[]> {
  const { sql, params } = db.select().from(pages).where(where).toSQL()
  const { results } = await proxy.env.DB.prepare(`EXPLAIN QUERY PLAN ${sql}`).bind(...params).all<{ detail: string }>()
  return results.map(row => row.detail)
}

describe('inD1List', () => {
  it('reads a list that is too long for inArray', async () => {
    await expect(matching(inArray(pages.id, ids(101)))).rejects.toThrow()
    expect(await matching(inD1List(pages.id, ids(101)))).toEqual(ids(101))
    expect(await matching(inD1List(pages.id, ids(2500)))).toEqual(ids(2500))
  })

  it.each([1, 10, 11, 100])('selects the same rows as inArray for %i items', async (count) => {
    const list = ids(count).map(id => `page_${id * 7}`)
    expect(await matching(inD1List(pages.publicId, list))).toEqual(await matching(inArray(pages.publicId, list)))
  })

  it.each([1, 40])('converts each value the way that its column stores it, %i items', async (count) => {
    const wanted = ids(count).map(page)
    expect(await matching(inD1List(pages.checkedAt, wanted.map(row => row.checkedAt)))).toEqual(ids(count))
    expect(await matching(inD1List(pages.score, wanted.map(row => row.score)))).toEqual(ids(count))
    expect(await matching(inD1List(pages.indexed, wanted.map(() => false)))).toEqual([])
    expect(await matching(inD1List(pages.status, wanted.map(() => 'held' as const)))).toEqual([])
  })

  it.each([0, 40])('matches text that JSON must escape, beside %i other items', async (others) => {
    const names = [
      '"quoted"',
      'back\\slash',
      'null',
      '',
      'é😀',
      'nul\0byte',
      'cut\uD83D',
    ]
    await db.insert(pages).values(names.map((publicId, position) => ({
      ...page(9000 + position),
      publicId,
    })))
    const list = [
      ...names,
      ...ids(others).map(id => `absent_${id}`),
    ]
    const found = await matching(inD1List(pages.publicId, list))
    await db.delete(pages).where(inD1List(pages.id, found))
    expect(found).toEqual(names.map((_, position) => 9000 + position))
    expect(await matching(eq(pages.id, 9000))).toEqual([])
  })

  it('selects no row for an empty list, and every row for its opposite', async () => {
    expect(await matching(inD1List(pages.id, []))).toEqual([])
    expect(await matching(not(inD1List(pages.id, [])))).toHaveLength(PAGE_COUNT)
    expect(await matching(not(inD1List(pages.id, ids(PAGE_COUNT - 1))))).toEqual([PAGE_COUNT])
  })

  it('changes a long list in one statement', async () => {
    const updated = await db.update(pages).set({ status: 'held' }).where(inD1List(pages.id, ids(250)))
    expect(updated.meta.changes).toBe(250)
    const restored = await db.update(pages).set({ status: 'active' }).where(eq(pages.status, 'held'))
    expect(restored.meta.changes).toBe(250)
  })

  it('searches the index of the column for a long list', async () => {
    expect(await plan(inD1List(pages.teamId, ids(200)))).toContain('SEARCH pages USING INDEX pages_team (teamId=?)')
    expect(await plan(inD1List(pages.id, ids(200)))).toContain('SEARCH pages USING INTEGER PRIMARY KEY (rowid=?)')
  })

  it('keeps the plan of inArray for a short list beside another indexed column', async () => {
    const active = eq(pages.status, 'active')
    const short = await plan(and(active, inD1List(pages.publicId, ['page_1']))!)
    expect(short).toEqual(await plan(and(active, inArray(pages.publicId, ['page_1']))!))
    expect(short).toEqual(['SEARCH pages USING INDEX sqlite_autoindex_pages_1 (publicId=?)'])
  })

  it.each([1, 40])('refuses a number that SQLite would read as NULL, beside %i other items', (others) => {
    expect(() => inD1List(pages.teamId, [
      ...ids(others),
      Number.NaN,
    ])).toThrow(TypeError)
  })
})
