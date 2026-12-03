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
        staticMeta: ${JSON.stringify(variant.staticMeta ?? null)},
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
  staticMeta: LabVariantMeta | null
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

export function generateLabStyles(): string {
  return `[data-lab-spotlight="active"] [data-lab-stage] {
  opacity: 0.25;
  filter: saturate(0.35);
  transition: opacity 160ms ease, filter 160ms ease;
}

[data-lab-spotlight="active"] [data-lab-stage]:has([data-lab-spotlight-target="true"]),
[data-lab-spotlight="all"] [data-lab-stage]:has([data-lab-changed]) {
  opacity: 1;
  filter: none;
}

[data-lab-spotlight="all"] [data-lab-stage]:not(:has([data-lab-changed])) {
  opacity: 0.25;
  filter: saturate(0.35);
  transition: opacity 160ms ease, filter 160ms ease;
}

[data-lab-spotlight="active"] [data-lab-spotlight-target="true"],
[data-lab-spotlight="all"] [data-lab-changed] {
  position: relative;
  z-index: 10;
  box-shadow: 0 0 0 2px var(--ui-primary, #10b981);
  border-radius: 6px;
  transition: box-shadow 160ms ease;
}

@media (prefers-reduced-motion: reduce) {
  [data-lab-spotlight] [data-lab-stage],
  [data-lab-spotlight] [data-lab-changed] {
    transition: none;
  }
}
`
}

export function prependTailwindSources(css: string, sourceDirs: readonly string[]): string {
  const directives: string[] = []
  const seen = new Set<string>()

  for (const dir of sourceDirs) {
    const trimmed = dir.trim()
    if (!trimmed || seen.has(trimmed))
      continue
    seen.add(trimmed)
    const doubleQuoted = `@source ${JSON.stringify(trimmed)};`
    const singleQuoted = `@source '${trimmed}';`
    if (css.includes(doubleQuoted) || css.includes(singleQuoted))
      continue
    directives.push(doubleQuoted)
  }

  if (directives.length === 0)
    return css

  return `${directives.join('\n')}\n${css}`
}

export interface CssTemplateLike {
  filename?: string
  getContents?: (data: any) => string | Promise<string>
}

/**
 * Injects `@source` directives into `@nuxt/ui`'s generated `ui.css` template so
 * Tailwind CSS v4 scans both `@harlan-zw/nuxt-lab` runtime pages and the
 * gitignored lab directory inside the active Tailwind entry.
 */
export function injectUiCssSources(
  templates: readonly CssTemplateLike[],
  getSourceDirs: () => readonly string[],
): boolean {
  const uiCssTemplate = templates.find(
    template => template.filename === 'ui.css' && typeof template.getContents === 'function',
  )
  if (!uiCssTemplate?.getContents)
    return false

  const originalGetContents = uiCssTemplate.getContents
  uiCssTemplate.getContents = async (data) => {
    const css = await originalGetContents(data)
    return prependTailwindSources(css, getSourceDirs())
  }
  return true
}
