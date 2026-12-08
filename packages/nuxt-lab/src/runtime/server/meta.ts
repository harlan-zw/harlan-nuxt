import { defineEventHandler } from 'h3'
import { useRuntimeConfig } from '#imports'
import { scanLabDirectory } from '../shared/scan'

interface LabRuntimeConfig {
  dir?: string
  rootDir?: string
  routePrefix?: string
}

export default defineEventHandler(() => {
  const config = (useRuntimeConfig().nuxtLab ?? {}) as LabRuntimeConfig
  const dir = config.dir ?? ''
  const rootDir = config.rootDir ?? dir
  const routePrefix = config.routePrefix ?? '/_lab'
  const experiments = dir
    ? scanLabDirectory(dir, rootDir)
    : []
  const warningCount = experiments.reduce((sum, exp) => sum + exp.warnings.length, 0)

  return {
    routePrefix,
    dir,
    count: experiments.length,
    checks: {
      passed: warningCount === 0,
      warningCount,
    },
    experiments: experiments.map(exp => ({
      slug: exp.slug,
      title: exp.title,
      mode: exp.detectedMode ?? 'component',
      hasConfig: Boolean(exp.configPath),
      warnings: exp.warnings,
      variants: exp.variants.map(variant => ({
        id: variant.id,
        slug: variant.slug,
        title: variant.title,
        relativePath: variant.relativePath,
        isBaseline: variant.isBaseline,
        order: variant.order,
        piece: variant.piece ?? null,
        changedCount: variant.changedCount,
        hasUnscopedStyle: variant.hasUnscopedStyle,
        hasVariantMeta: variant.hasVariantMeta,
      })),
    })),
  }
})
