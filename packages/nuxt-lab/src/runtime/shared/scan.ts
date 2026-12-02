import type { LabWarning, ScannedExperiment, ScannedVariant } from './types'
import { existsSync, readdirSync, statSync } from 'node:fs'
import { basename, extname, join, relative } from 'pathe'

const BASELINE_STEMS = new Set(['today', '00-today', 'baseline', '00-baseline', 'current'])
const PIECE_LETTER_RE = /^(\d+)([a-z])(?:[-_](.+))?$/i
const SINGLE_LETTER_RE = /^([a-z])(?:[-_](.+))?$/i
const CONFIG_CANDIDATES = ['lab.ts', 'lab.mts', 'lab.mjs', 'lab.js'] as const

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
      title: rest ? titleizeSlug(rest) : `Variant ${piece}${letter}`,
      isBaseline: false,
      order: piece * 100 + letterOffset,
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
      title: rest ? titleizeSlug(rest) : `Variant ${letter}`,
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

export function validateExperimentVariants(slug: string, variants: ScannedVariant[]): LabWarning[] {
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

    const variantsSubdir = join(dirPath, 'variants')
    const vueFiles = existsSync(variantsSubdir) && statSync(variantsSubdir).isDirectory()
      ? collectVueFiles(variantsSubdir)
      : collectVueFiles(dirPath)

    const variants: ScannedVariant[] = vueFiles
      .map((filePath) => {
        const parsed = parseVariantFilename(basename(filePath))
        return {
          ...parsed,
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
      variants,
      warnings: validateExperimentVariants(slug, variants),
    }
  })
}
