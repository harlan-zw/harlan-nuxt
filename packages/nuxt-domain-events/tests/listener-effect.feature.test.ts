import type { ModuleOptions } from '../src/types'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { generateEventRegistryTemplate } from '../src/build/registry'

async function buildRegistry(listeners: Record<string, string>, options: ModuleOptions = {}): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'nuxt-domain-events-effect-'))
  await Promise.all([
    mkdir(join(root, 'server/events'), { recursive: true }),
    mkdir(join(root, 'server/listeners'), { recursive: true }),
  ])
  await Promise.all([
    writeFile(join(root, 'server/events/event.ts'), `export default defineEvent({ name: 'test:event', transport: { _tag: 'local' }, input: { parse: input => input } })`),
    ...Object.entries(listeners).map(([name, fields]) => writeFile(
      join(root, `server/listeners/${name}.ts`),
      `export default defineListener({ name: '${name}', event: 'test:event', ${fields} handle: () => {} })`,
    )),
  ])
  return generateEventRegistryTemplate(options, {
    rootDir: root,
    layerRoots: [root],
  }, join(root, '.nuxt/domain-events'))
}

const ISOLATE = `execution: { _tag: 'sync', failure: 'isolate' },`
const DEFERRED = `execution: { _tag: 'deferred', failure: 'isolate' },`

describe('listener effect', () => {
  // The types reject these too. A cast or an untyped source file must not get past the build.
  it.each([
    ['a durable listener that isolates', `effect: 'durable', ${ISOLATE}`, /durable listener cannot isolate its failure/],
    ['a durable listener that defers', `effect: 'durable', ${DEFERRED}`, /durable listener cannot isolate its failure/],
    ['a best-effort listener that propagates by default', `effect: 'best-effort', recovery: 'daily task',`, /best-effort listener must isolate its failure/],
    ['a best-effort listener with no recovery', `effect: 'best-effort', ${ISOLATE}`, /best-effort listener must declare recovery/],
    ['a collector that defers', `effect: 'collector', ${DEFERRED}`, /collector listener must use sync execution/],
    ['recovery on a durable listener', `effect: 'durable', recovery: 'daily task',`, /only best-effort listeners may declare recovery/],
    ['recovery with no effect', `recovery: 'daily task',`, /only best-effort listeners may declare recovery/],
    ['an unknown effect', `effect: 'important',`, /listener effect must be "durable", "best-effort", "collector", "telemetry"/],
    ['an effect the build cannot read', `effect: EFFECT,`, /listener effect must be/],
  ])('fails the build for %s', async (_case, fields, message) => {
    await expect(buildRegistry({ probe: fields })).rejects.toThrow(message)
  })

  it('registers every allowed effect and execution pair, and a listener with no effect', async () => {
    const registry = await buildRegistry({
      'durable': `effect: 'durable',`,
      'best-effort': `effect: 'best-effort', recovery: 'daily task', ${DEFERRED}`,
      'collector': `effect: 'collector', ${ISOLATE}`,
      'telemetry': `effect: 'telemetry', ${DEFERRED}`,
      'unclassified': ISOLATE,
    })

    for (const name of [
      'durable',
      'best-effort',
      'collector',
      'telemetry',
      'unclassified',
    ])
      expect(registry).toContain(`name: "${name}"`)
  })

  it('names each unclassified listener when the site requires an effect', async () => {
    const listeners = {
      ready: `effect: 'durable',`,
      first: ISOLATE,
      second: '',
    }

    await expect(buildRegistry(listeners, { requireListenerEffect: true }))
      .rejects
      .toThrow(/declare no effect: first \(.*first\.ts\), second \(.*second\.ts\)$/)
    await expect(buildRegistry({ ready: listeners.ready }, { requireListenerEffect: true })).resolves.toContain('name: "ready"')
  })
})
