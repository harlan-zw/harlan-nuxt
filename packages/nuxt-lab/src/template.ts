import type { ScannedExperiment } from './types'

export function generateRegistryModule(experiments: ScannedExperiment[], routePrefix: string, labDir: string): string {
  const imports: string[] = []
  const items: string[] = []

  experiments.forEach((exp, index) => {
    let configRef = 'undefined'
    if (exp.configPath) {
      const ident = `labConfig_${index}`
      imports.push(`import ${ident} from ${JSON.stringify(exp.configPath)}`)
      configRef = ident
    }

    const variantLines = exp.variants.map((variant) => {
      return `      {
        id: ${JSON.stringify(variant.id)},
        slug: ${JSON.stringify(variant.slug)},
        title: ${JSON.stringify(variant.title)},
        relativePath: ${JSON.stringify(variant.relativePath)},
        isBaseline: ${JSON.stringify(variant.isBaseline)},
        order: ${JSON.stringify(variant.order)},
        piece: ${JSON.stringify(variant.piece ?? null)},
        changedCount: ${JSON.stringify(variant.changedCount)},
        loader: () => import(${JSON.stringify(variant.filePath)}),
      }`
    }).join(',\n')

    items.push(`  {
    slug: ${JSON.stringify(exp.slug)},
    title: ${JSON.stringify(exp.title)},
    config: ${configRef},
    warnings: ${JSON.stringify(exp.warnings)},
    variants: [
${variantLines}
    ],
  }`)
  })

  return [
    ...imports,
    '',
    `export const routePrefix = ${JSON.stringify(routePrefix)}`,
    `export const labDir = ${JSON.stringify(labDir)}`,
    'export const experiments = [',
    items.join(',\n'),
    ']',
    '',
  ].join('\n')
}

export function generateRegistryTypes(): string {
  return `import type { Component } from 'vue'
import type { LabConfig, LabVariantMeta, LabWarning } from '@harlan-zw/nuxt-lab'

export interface RegistryVariantModule {
  default: Component & { lab?: LabVariantMeta }
  labVariant?: LabVariantMeta
}

export interface RegistryVariantEntry {
  id: string
  slug: string
  title: string
  relativePath: string
  isBaseline: boolean
  order: number
  piece: number | null
  changedCount: number
  loader: () => Promise<RegistryVariantModule>
}

export interface RegistryExperimentEntry {
  slug: string
  title: string
  config?: LabConfig
  warnings: LabWarning[]
  variants: RegistryVariantEntry[]
}

export declare const routePrefix: string
export declare const labDir: string
export declare const experiments: RegistryExperimentEntry[]
`
}

export function generateLabStyles(pagesDir: string): string {
  return `@source ${JSON.stringify(pagesDir)};

[data-lab-highlight="true"] [data-lab-changed] {
  position: relative;
  outline: 2px solid var(--ui-primary, #10b981);
  outline-offset: 3px;
  border-radius: 6px;
  box-shadow: 0 0 0 4px color-mix(in srgb, var(--ui-primary, #10b981) 18%, transparent);
  transition: outline-color 150ms ease, box-shadow 150ms ease;
}

[data-lab-highlight="true"] [data-lab-changed]::after {
  content: attr(data-lab-changed);
  position: absolute;
  top: -11px;
  right: 8px;
  z-index: 35;
  pointer-events: none;
  padding: 1px 6px;
  border-radius: 9999px;
  background: var(--ui-primary, #10b981);
  color: var(--ui-bg, #ffffff);
  font-size: 10px;
  font-weight: 600;
  line-height: 1.5;
  letter-spacing: 0.01em;
  white-space: nowrap;
  box-shadow: 0 1px 4px rgb(0 0 0 / 0.2);
}

[data-lab-highlight="true"] [data-lab-changed=""]::after {
  content: "Changed";
}
`
}
