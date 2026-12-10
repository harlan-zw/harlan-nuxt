import type { LabConfig, LabVariantMeta } from '../../shared/types'

// `defineLab` and `defineLabVariant` live apart from `lab.ts`, which imports
// the registry. Every lab.ts calls `defineLab` and the registry imports every
// lab.ts, so keeping these here, with no imports at runtime, keeps that cycle
// out: a hot reload that evaluates a lab.ts first no longer evaluates the
// registry before the lab.ts default export exists.

export function defineLab(config: LabConfig): LabConfig {
  return config
}

export function defineLabVariant(meta: LabVariantMeta): LabVariantMeta {
  return meta
}
