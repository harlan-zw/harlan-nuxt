import type { D1DatabaseLike, D1PreparedStatementLike } from '#cf-jobs/server'
import { DatabaseSync } from 'node:sqlite'

/** In-memory D1 with a transactional `batch`, which atomic settlement needs. */
export function createSqliteD1(): D1DatabaseLike & { db: DatabaseSync } {
  const db = new DatabaseSync(':memory:')
  return {
    db,
    async exec(query) { db.exec(query) },
    async batch(statements) {
      db.exec('BEGIN')
      try {
        const results = []
        for (const statement of statements)
          results.push(await statement.run())
        db.exec('COMMIT')
        return results
      }
      catch (error) {
        db.exec('ROLLBACK')
        throw error
      }
    },
    prepare<T = unknown>(query: string): D1PreparedStatementLike<T> {
      const statement = db.prepare(query)
      let bound: never[] = []
      const api: D1PreparedStatementLike<T> = {
        bind(...values) {
          bound = values as never[]
          return api
        },
        async run() {
          if (statement.columns().length > 0) {
            const results = statement.all(...bound) as T[]
            return {
              success: true,
              meta: { changes: results.length },
              results,
            }
          }
          return {
            success: true,
            meta: {
              changes: Number(statement.run(...bound).changes),
            },
          }
        },
        async first<R = T>() { return (statement.get(...bound) ?? null) as R | null },
        async all<R = T>() {
          return {
            results: statement.all(...bound) as R[],
          }
        },
      }
      return api
    },
  }
}
