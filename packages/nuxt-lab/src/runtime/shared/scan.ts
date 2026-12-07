import type { LabMode, LabVariantMeta, LabWarning, ScannedExperiment, ScannedVariant } from './types'
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { basename, extname, join, relative } from 'pathe'

const BASELINE_STEMS = new Set([
  'today',
  '00-today',
  'baseline',
  '00-baseline',
  'current',
])
const PIECE_LETTER_RE = /^(\d+)([a-z])(?:[-_](.+))?$/i
const SINGLE_LETTER_RE = /^([a-z])(?:[-_](.+))?$/i
const CONFIG_CANDIDATES = [
  'lab.ts',
  'lab.mts',
  'lab.mjs',
  'lab.js',
] as const
const STYLE_TAG_RE = /<style\b([^>]*)>/gi
const CHANGED_ATTR_RE = /\bdata-lab-changed\b/g
const VARIANT_META_RE = /\bdefineLabVariant\s*\(|\blab\s*:\s*\{/
const CONFIG_MODE_RE = /\bmode\s*:\s*['"](page|component|brand)['"]/

export function titleizeSlug(slug: string): string {
  return slug
    .replace(/[-_]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/\b\w/g, char => char.toUpperCase())
}

export interface ParsedVariantFilename {
  id: string
  slug: string
  title: string
  isBaseline: boolean
  order: number
  piece?: number
}

/**
 * Pure filename parser for lab variant `.vue` files.
 */
export function parseVariantFilename(filename: string): ParsedVariantFilename {
  const stem = basename(filename, extname(filename))
  const lower = stem.toLowerCase()

  if (BASELINE_STEMS.has(lower)) {
    return {
      id: 'today',
      slug: lower,
      title: 'Today',
      isBaseline: true,
      order: 0,
    }
  }

  const pieceMatch = PIECE_LETTER_RE.exec(stem)
  if (pieceMatch) {
    const piece = Number.parseInt(pieceMatch[1]!, 10)
    const letter = pieceMatch[2]!.toUpperCase()
    const rest = pieceMatch[3]
    const letterOffset = letter.charCodeAt(0) - 64
    return {
      id: `${piece}${letter}`,
      slug: lower,
      title: rest
        ? titleizeSlug(rest)
        : `Variant ${piece}${letter}`,
      isBaseline: false,
      order: piece * 100 + letterOffset,
      piece,
    }
  }

  const letterMatch = SINGLE_LETTER_RE.exec(stem)
  if (letterMatch) {
    const letter = letterMatch[1]!.toUpperCase()
    const rest = letterMatch[2]
    const letterOffset = letter.charCodeAt(0) - 64
    return {
      id: letter,
      slug: lower,
      title: rest
        ? titleizeSlug(rest)
        : `Variant ${letter}`,
      isBaseline: false,
      order: letterOffset,
    }
  }

  return {
    id: stem,
    slug: lower,
    title: titleizeSlug(stem),
    isBaseline: false,
    order: 1000,
  }
}

export interface VariantSourceAnalysis {
  changedCount: number
  hasUnscopedStyle: boolean
  hasVariantMeta: boolean
  staticMeta?: LabVariantMeta
}

function readStaticStringProp(block: string, key: string): string | undefined {
  const re = new RegExp(`\\b${key}\\s*:\\s*(['"\`])((?:\\\\.|(?!\\1)[\\s\\S])*)\\1`)
  const match = re.exec(block)
  return match
    ? match[2]!.replace(/\\(['"`\\])/g, '$1')
    : undefined
}

function readStaticBooleanProp(block: string, key: string): boolean | undefined {
  const re = new RegExp(`\\b${key}\\s*:\\s*(true|false)\\b`)
  const match = re.exec(block)
  return match
    ? match[1] === 'true'
    : undefined
}

/** Extracts literal fields from `defineLabVariant({ ... })` so SSR renders groups and notes with zero async flicker. */
export function extractStaticVariantMeta(source: string): LabVariantMeta | undefined {
  const match = /defineLabVariant\s*\(\s*\{([\s\S]*?)\}\s*\)/.exec(source)
  if (!match)
    return undefined
  const block = match[1]!
  const meta: LabVariantMeta = {}
  const id = readStaticStringProp(block, 'id')
  const title = readStaticStringProp(block, 'title')
  const summary = readStaticStringProp(block, 'summary')
  const tradeoff = readStaticStringProp(block, 'tradeoff')
  const author = readStaticStringProp(block, 'author')
  const group = readStaticStringProp(block, 'group')
  const pick = readStaticBooleanProp(block, 'pick')
  if (id !== undefined)
    meta.id = id
  if (title !== undefined)
    meta.title = title
  if (summary !== undefined)
    meta.summary = summary
  if (tradeoff !== undefined)
    meta.tradeoff = tradeoff
  if (author !== undefined)
    meta.author = author
  if (group !== undefined)
    meta.group = group
  if (pick !== undefined)
    meta.pick = pick
  return Object.keys(meta).length > 0
    ? meta
    : undefined
}

/** Pure static analysis of a variant `.vue` file for agent guardrails. */
export function analyzeVariantSource(source: string): VariantSourceAnalysis {
  let hasUnscopedStyle = false
  for (const match of source.matchAll(STYLE_TAG_RE)) {
    const attrs = match[1] ?? ''
    if (!/\bscoped\b/i.test(attrs) && !/\bmodule\b/i.test(attrs)) {
      hasUnscopedStyle = true
      break
    }
  }

  const changedCount = [
    ...source.matchAll(CHANGED_ATTR_RE),
  ].length
  const hasVariantMeta = VARIANT_META_RE.test(source)
  const staticMeta = extractStaticVariantMeta(source)

  return {
    changedCount,
    hasUnscopedStyle,
    hasVariantMeta,
    staticMeta,
  }
}

export function detectLabMode(configSource: string): LabMode | undefined {
  const match = CONFIG_MODE_RE.exec(configSource)
  return match ? (match[1] as LabMode) : undefined
}

export function validateExperimentVariants(
  slug: string,
  variants: ScannedVariant[],
  mode?: LabMode,
): LabWarning[] {
  const warnings: LabWarning[] = []
  if (variants.length === 0) {
    warnings.push({
      _tag: 'EmptyExperiment',
      slug,
      message: `No variant .vue files found in "${slug}". Add variants/today.vue and variants/a-<name>.vue.`,
    })
    return warnings
  }

  if (!variants.some(v => v.isBaseline)) {
    warnings.push({
      _tag: 'MissingBaseline',
      slug,
      message: `Experiment "${slug}" has no baseline variant (today.vue). Add variants/today.vue so changes compare against current UI.`,
    })
  }

  const byId = new Map<string, string[]>()
  for (const variant of variants) {
    const key = variant.id.toLowerCase()
    const list = byId.get(key) ?? []
    list.push(variant.relativePath)
    byId.set(key, list)

    if (variant.hasUnscopedStyle) {
      warnings.push({
        _tag: 'UnscopedStyle',
        slug,
        variantId: variant.id,
        file: variant.relativePath,
        message: `Variant "${variant.id}" (${variant.relativePath}) has an unscoped <style> block. Add "scoped" so CSS cannot leak into other variants.`,
      })
    }

    if (!variant.isBaseline && !variant.hasVariantMeta) {
      warnings.push({
        _tag: 'MissingVariantMeta',
        slug,
        variantId: variant.id,
        file: variant.relativePath,
        message: `Variant "${variant.id}" (${variant.relativePath}) is missing defineLabVariant({ summary, tradeoff }).`,
      })
    }

    if (mode === 'page' && !variant.isBaseline && variant.changedCount === 0) {
      warnings.push({
        _tag: 'MissingChangedMarker',
        slug,
        variantId: variant.id,
        file: variant.relativePath,
        message: `Page variant "${variant.id}" (${variant.relativePath}) has no data-lab-changed attribute. Tag changed elements so the Changes toggle highlights them.`,
      })
    }
  }

  for (const [id, files] of byId) {
    if (files.length > 1) {
      warnings.push({
        _tag: 'DuplicateVariantId',
        slug,
        variantId: id,
        files,
        message: `Duplicate variant ID "${id}" in "${slug}": ${files.join(', ')}.`,
      })
    }
  }

  return warnings
}

function collectVueFiles(dir: string): string[] {
  if (!existsSync(dir))
    return []
  return readdirSync(dir)
    .filter((entry) => {
      if (entry.startsWith('_') || entry.startsWith('.'))
        return false
      if (!entry.endsWith('.vue'))
        return false
      return statSync(join(dir, entry)).isFile()
    })
    .map(entry => join(dir, entry))
}

export const LAB_GITIGNORE_CONTENT = '# Auto-generated by @harlan-zw/nuxt-lab so lab experiments are never committed.\n*\n'

/**
 * Ensures `<labDir>/.gitignore` contains `*` so Git ignores every lab file
 * (including `.gitignore` itself) and `git status` stays clean.
 */
export function ensureLabGitignore(labDir: string): boolean {
  if (!existsSync(labDir))
    return false
  const gitignorePath = join(labDir, '.gitignore')
  if (existsSync(gitignorePath))
    return false
  mkdirSync(labDir, { recursive: true })
  writeFileSync(gitignorePath, LAB_GITIGNORE_CONTENT)
  return true
}

export function scanLabDirectory(labDir: string, rootDir: string = labDir): ScannedExperiment[] {
  if (!existsSync(labDir))
    return []

  const entries = readdirSync(labDir)
    .filter((entry) => {
      if (entry.startsWith('_') || entry.startsWith('.'))
        return false
      return statSync(join(labDir, entry)).isDirectory()
    })
    .sort((a, b) => a.localeCompare(b, 'en'))

  return entries.map((slug) => {
    const dirPath = join(labDir, slug)
    const configFile = CONFIG_CANDIDATES
      .map(candidate => join(dirPath, candidate))
      .find(candidate => existsSync(candidate))

    const detectedMode = configFile
      ? detectLabMode(readFileSync(configFile, 'utf8'))
      : undefined

    const variantsSubdir = join(dirPath, 'variants')
    const vueFiles = existsSync(variantsSubdir) && statSync(variantsSubdir).isDirectory()
      ? collectVueFiles(variantsSubdir)
      : collectVueFiles(dirPath)

    const variants: ScannedVariant[] = vueFiles
      .map((filePath) => {
        const parsed = parseVariantFilename(basename(filePath))
        const analysis = analyzeVariantSource(readFileSync(filePath, 'utf8'))
        return {
          ...parsed,
          ...analysis,
          filePath,
          relativePath: relative(rootDir, filePath),
        }
      })
      .sort((a, b) => a.order - b.order || a.slug.localeCompare(b.slug, 'en', { numeric: true }))

    return {
      slug,
      title: titleizeSlug(slug),
      dirPath,
      configPath: configFile,
      detectedMode,
      variants,
      warnings: validateExperimentVariants(slug, variants, detectedMode),
    }
  })
}
