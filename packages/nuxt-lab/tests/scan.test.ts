import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'pathe'
import { afterEach, describe, expect, it } from 'vitest'
import { parseVariantFilename, scanLabDirectory } from '../src/scan'
import { generateRegistryModule } from '../src/template'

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
    expect(p1a).toMatchObject({ id: '1A', title: 'Monolith', isBaseline: false })
    expect(p2a).toMatchObject({ id: '2A', title: 'Ticker', isBaseline: false })
    expect(a.order).toBeLessThan(b.order)
    expect(p1a.order).toBeLessThan(p2a.order)
  })
})

describe('scanLabDirectory', () => {
  it('returns empty array when lab directory does not exist', () => {
    const root = makeTempDir()
    expect(scanLabDirectory(join(root, 'app/lab'), root)).toEqual([])
  })

  it('discovers experiments, sorts baseline first, and ignores helper files', () => {
    const root = makeTempDir()
    const expDir = join(root, 'app/lab/pricing-page')
    mkdirSync(join(expDir, 'variants'), { recursive: true })
    writeFileSync(join(expDir, 'lab.ts'), 'export default { title: "Pricing Page", mode: "page" }\n')
    writeFileSync(join(expDir, 'variants/b-bold.vue'), '<template><div /></template>\n')
    writeFileSync(join(expDir, 'variants/today.vue'), '<template><div /></template>\n')
    writeFileSync(join(expDir, 'variants/a-compact.vue'), '<template><div /></template>\n')
    writeFileSync(join(expDir, 'variants/_SharedCard.vue'), '<template><div /></template>\n')

    const results = scanLabDirectory(join(root, 'app/lab'), root)
    expect(results).toHaveLength(1)
    expect(results[0]!.slug).toBe('pricing-page')
    expect(results[0]!.configPath).toBe(join(expDir, 'lab.ts'))
    expect(results[0]!.variants.map(v => v.id)).toEqual(['today', 'A', 'B'])
    expect(results[0]!.warnings).toEqual([])
  })

  it('emits guardrail warnings for missing baseline and duplicate variant IDs', () => {
    const root = makeTempDir()
    const expDir = join(root, 'app/lab/skill-cards')
    mkdirSync(join(expDir, 'variants'), { recursive: true })
    writeFileSync(join(expDir, 'variants/a-one.vue'), '<template><div /></template>\n')
    writeFileSync(join(expDir, 'variants/a-two.vue'), '<template><div /></template>\n')

    const results = scanLabDirectory(join(root, 'app/lab'), root)
    expect(results[0]!.warnings.map(w => w._tag)).toEqual(['MissingBaseline', 'DuplicateVariantId'])
  })

  it('generates a registry module with lazy loaders', () => {
    const root = makeTempDir()
    const expDir = join(root, 'app/lab/hero')
    mkdirSync(expDir, { recursive: true })
    writeFileSync(join(expDir, 'today.vue'), '<template><div /></template>\n')
    writeFileSync(join(expDir, 'a-minimal.vue'), '<template><div /></template>\n')

    const scanned = scanLabDirectory(join(root, 'app/lab'), root)
    const code = generateRegistryModule(scanned, '/_lab', 'app/lab')
    expect(code).toContain('export const routePrefix = "/_lab"')
    expect(code).toContain('loader: () => import(')
    expect(code).toContain('id: "today"')
    expect(code).toContain('id: "A"')
  })
})
