import { readFile } from 'node:fs/promises'
import { describe, expect, it } from 'vitest'

/**
 * Hosts list `jobs/deliver-listener` in their generated cf-jobs registry. A default
 * export declared as `any` widens every job name there, so each `prepareJob()`
 * payload in the host resolves to `never`. 0.2.2 shipped that declaration.
 */
describe('published job types', () => {
  it('declares the deliver-listener job with its name, payload and queue', async () => {
    const declaration = await readFile(new URL('../dist/runtime/server/jobs/deliver-listener.d.ts', import.meta.url), 'utf8')

    expect(declaration).not.toMatch(/:\s*any\b/)
    expect(declaration).toMatch(/JobDefinition<["']events\/deliver-listener["'], EventListenerEnvelope, ["']maintenance["']/)
  })
})
