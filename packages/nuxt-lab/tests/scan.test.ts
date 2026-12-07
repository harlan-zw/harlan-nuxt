import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'pathe'
import { afterEach, describe, expect, it } from 'vitest'
import { analyzeVariantSource, ensureLabGitignore, parseVariantFilename, scanLabDirectory } from '../src/scan'
import { generateLabStyles, generateRegistryModule, injectUiCssSources, prependTailwindSources } from '../src/template'

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'nuxt-lab-test-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of tempDirs.splice(0))
    rmSync(dir, { recursive: true, force: true })
})

describe('parseVariantFilename', () => {
  it('parses baseline filenames as today with order 0', () => {
    expect(parseVariantFilename('today.vue')).toMatchObject({
      id: 'today',
      title: 'Today',
      isBaseline: true,
      order: 0,
    })
    expect(parseVariantFilename('00-baseline.vue')).toMatchObject({
      id: 'today',
      isBaseline: true,
      order: 0,
    })
  })

  it('parses letter and piece-letter filenames in stable order', () => {
    const a = parseVariantFilename('a-compact-row.vue')
    const b = parseVariantFilename('b-editorial.vue')
    const p1a = parseVariantFilename('1a-monolith.vue')
    const p2a = parseVariantFilename('2a-ticker.vue')

    expect(a).toMatchObject({ id: 'A', title: 'Compact Row', isBaseline: false })
    expect(b).toMatchObject({ id: 'B', title: 'Editorial', isBaseline: false })
    expect(p1a).toMatchObject({
      id: '1A',
      title: 'Monolith',
      isBaseline: false,
      piece: 1,
    })
    expect(p2a).toMatchObject({
      id: '2A',
      title: 'Ticker',
      isBaseline: false,
      piece: 2,
    })
    expect(a.order).toBeLessThan(b.order)
    expect(p1a.order).toBeLessThan(p2a.order)
  })
})

describe('analyzeVariantSource', () => {
  it('detects unscoped styles, variant metadata, and data-lab-changed markers', () => {
    const clean = analyzeVariantSource(`
      <script setup lang="ts">
      defineOptions({ lab: defineLabVariant({ id: 'A', summary: 'x', tradeoff: 'y' }) })
      </script>
      <template>
        <div data-lab-changed="Compact header" />
        <div data-lab-changed />
      </template>
      <style scoped>.x { color: red; }</style>
    `)
    expect(clean).toEqual({
      changedCount: 2,
      hasUnscopedStyle: false,
      hasVariantMeta: true,
      staticMeta: { id: 'A', summary: 'x', tradeoff: 'y' },
    })

    const leaky = analyzeVariantSource('<template><div /></template><style>.x { color: red; }</style>')
    expect(leaky).toEqual({
      changedCount: 0,
      hasUnscopedStyle: true,
      hasVariantMeta: false,
      staticMeta: undefined,
    })
  })
})

describe('scanLabDirectory', () => {
  it('returns empty array when lab directory does not exist', () => {
    const root = makeTempDir()
    expect(scanLabDirectory(join(root, 'app/lab'), root)).toEqual([])
  })

  it('discovers experiments, sorts baseline first, and clears guardrails when contract is met', () => {
    const root = makeTempDir()
    const expDir = join(root, 'app/lab/pricing-page')
    mkdirSync(join(expDir, 'variants'), { recursive: true })
    writeFileSync(join(expDir, 'lab.ts'), 'export default defineLab({ title: "Pricing Page", mode: "page" })\n')
    writeFileSync(join(expDir, 'variants/today.vue'), '<template><div /></template>\n')
    writeFileSync(join(expDir, 'variants/a-compact.vue'), `
      <script setup lang="ts">defineOptions({ lab: defineLabVariant({ id: 'A', summary: 's', tradeoff: 't' }) })</script>
      <template><div data-lab-changed="New header" /></template>
    `)
    writeFileSync(join(expDir, 'variants/b-bold.vue'), `
      <script setup lang="ts">defineOptions({ lab: defineLabVariant({ id: 'B', summary: 's', tradeoff: 't' }) })</script>
      <template><div data-lab-changed="Bold CTA" /></template>
    `)
    writeFileSync(join(expDir, 'variants/_SharedCard.vue'), '<template><div /></template>\n')

    const results = scanLabDirectory(join(root, 'app/lab'), root)
    expect(results).toHaveLength(1)
    expect(results[0]!.slug).toBe('pricing-page')
    expect(results[0]!.detectedMode).toBe('page')
    expect(results[0]!.variants.map(v => v.id)).toEqual(['today', 'A', 'B'])
    expect(results[0]!.warnings).toEqual([])
  })

  it('emits guardrail warnings for missing baseline, duplicate IDs, unscoped styles, missing meta, and missing changed markers', () => {
    const root = makeTempDir()
    const expDir = join(root, 'app/lab/pricing-page')
    mkdirSync(join(expDir, 'variants'), { recursive: true })
    writeFileSync(join(expDir, 'lab.ts'), 'export default defineLab({ mode: "page" })\n')
    writeFileSync(join(expDir, 'variants/a-one.vue'), '<template><div /></template><style>.x{}</style>\n')
    writeFileSync(join(expDir, 'variants/a-two.vue'), `
      <script setup lang="ts">defineOptions({ lab: defineLabVariant({ id: 'A', summary: 's', tradeoff: 't' }) })</script>
      <template><div data-lab-changed /></template>
    `)

    const results = scanLabDirectory(join(root, 'app/lab'), root)
    expect(results[0]!.warnings.map(w => w._tag)).toEqual([
      'MissingBaseline',
      'UnscopedStyle',
      'MissingVariantMeta',
      'MissingChangedMarker',
      'DuplicateVariantId',
    ])
  })

  it('generates registry module and standalone highlight CSS without Tailwind @source', () => {
    const root = makeTempDir()
    const expDir = join(root, 'app/lab/hero')
    mkdirSync(expDir, { recursive: true })
    writeFileSync(join(expDir, 'today.vue'), '<template><div /></template>\n')
    writeFileSync(join(expDir, 'a-minimal.vue'), '<template><div data-lab-changed="Hero" /></template>\n')

    const scanned = scanLabDirectory(join(root, 'app/lab'), root)
    const code = generateRegistryModule(scanned, '/_lab', 'app/lab')
    expect(code).toContain('export const routePrefix = "/_lab"')
    expect(code).toContain('loader: () => import(')
    expect(code).toContain('id: "today"')
    expect(code).toContain('id: "A"')
    expect(code).toContain('changedCount: 1')

    const css = generateLabStyles()
    expect(css).not.toContain('@source')
    expect(css).toContain('[data-lab-spotlight="all"] [data-lab-changed]')
  })

  it('prepends Tailwind @source directives into a Tailwind entry without duplicating existing entries', () => {
    const baseCss = '@source "/app";\n@layer base {\n  body { margin: 0; }\n}\n'
    const updated = prependTailwindSources(baseCss, [
      '/abs/runtime/app',
      '/app',
      '/abs/app/lab',
      '/abs/runtime/app',
      '',
    ])

    expect(updated).toBe(
      '@source "/abs/runtime/app";\n@source "/abs/app/lab";\n@source "/app";\n@layer base {\n  body { margin: 0; }\n}\n',
    )
    expect(prependTailwindSources(baseCss, ['/app'])).toBe(baseCss)
  })

  it('wraps @nuxt/ui ui.css template to inject runtime and lab Tailwind sources dynamically', async () => {
    const root = makeTempDir()
    const labDir = join(root, 'app/lab')
    const templates = [
      {
        filename: 'other.mjs',
        getContents: () => 'export default 1',
      },
      {
        filename: 'ui.css',
        getContents: async () => '@source "/host/app/**/*";\n@layer base {}\n',
      },
    ]

    const wrapped = injectUiCssSources(templates, () => (
      existsSync(labDir)
        ? ['/abs/nuxt-lab/runtime/app', labDir]
        : ['/abs/nuxt-lab/runtime/app']
    ))
    expect(wrapped).toBe(true)

    const beforeDir = await templates[1]!.getContents({} as never)
    expect(beforeDir).toContain('@source "/abs/nuxt-lab/runtime/app";')
    expect(beforeDir).not.toContain(`@source ${JSON.stringify(labDir)};`)

    mkdirSync(labDir, { recursive: true })
    const afterDir = await templates[1]!.getContents({} as never)
    expect(afterDir).toContain('@source "/abs/nuxt-lab/runtime/app";')
    expect(afterDir).toContain(`@source ${JSON.stringify(labDir)};`)
    expect(afterDir).toContain('@layer base {}')
  })

  it('returns false when no ui.css template is registered', () => {
    const wrapped = injectUiCssSources([
      {
        filename: 'other.css',
        getContents: () => '',
      },
    ], () => ['/abs/runtime/app'])
    expect(wrapped).toBe(false)
  })

  it('auto-writes app/lab/.gitignore with * so git status stays completely clean', () => {
    const root = makeTempDir()
    execFileSync('git', ['init', '-q'], { cwd: root })
    const labDir = join(root, 'app/lab')
    mkdirSync(join(labDir, 'demo/variants'), { recursive: true })
    writeFileSync(join(labDir, 'demo/variants/today.vue'), '<template><div /></template>\n')

    expect(ensureLabGitignore(labDir)).toBe(true)
    expect(ensureLabGitignore(labDir)).toBe(false)

    const status = execFileSync('git', ['status', '--porcelain'], { cwd: root, encoding: 'utf8' })
    expect(status.trim()).toBe('')
  })
})
