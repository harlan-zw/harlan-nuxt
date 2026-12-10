import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import process from 'node:process'
import { pathToFileURL } from 'node:url'
import { join, resolve } from 'pathe'
import { afterEach, describe, expect, it } from 'vitest'
import { generateRegistryModule } from '../src/template'

const tempDirs: string[] = []
afterEach(() => {
  for (const dir of tempDirs.splice(0))
    rmSync(dir, { recursive: true, force: true })
})

// The module `defineLab` and `defineLabVariant` auto-import from. A lab.ts
// calls `defineLab`, and the registry imports every lab.ts, so this module
// must not import the registry back: when an edit hot-reloads a lab.ts first,
// that cycle evaluates the registry before the lab.ts default exists.
// Vitest runs from the package directory.
const DEFINE_MODULE = resolve(process.cwd(), 'src/runtime/app/composables/define.ts')

describe('lab config registry', () => {
  it('resolves a lab.ts config when the lab.ts is evaluated before the registry', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'nuxt-lab-cycle-'))
    tempDirs.push(dir)
    const labPath = join(dir, 'lab.mjs')
    writeFileSync(labPath, `import { defineLab } from ${JSON.stringify(pathToFileURL(DEFINE_MODULE).href)}\nexport default defineLab({ title: 'Hero', mode: 'page' })\n`)
    const registryPath = join(dir, 'registry.mjs')
    writeFileSync(registryPath, generateRegistryModule([
      {
        slug: 'hero',
        title: 'Hero',
        configPath: pathToFileURL(labPath).href,
        warnings: [],
        variants: [],
      },
    ] as never, '/_lab', 'app/lab'))

    // Hot reload order: the edited lab.ts first, then the registry.
    const lab = await import(pathToFileURL(labPath).href)
    const registry = await import(pathToFileURL(registryPath).href)
    expect(lab.default).toEqual({ title: 'Hero', mode: 'page' })
    expect(registry.experiments[0].config).toEqual({ title: 'Hero', mode: 'page' })
  })
})
