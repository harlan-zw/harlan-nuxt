import type { LabConfig, LabControl, LabControlsSchema, LabMode, LabVariantMeta, LabWarning, ScannedExperiment, ScannedVariant } from './types'
import { existsSync } from 'node:fs'
import {
  addImports,
  addLayout,
  addServerHandler,
  addTemplate,
  addTypeTemplate,
  createResolver,
  defineNuxtModule,
  extendPages,
  updateTemplates,
  useLogger,
} from '@nuxt/kit'
import { normalize, resolve } from 'pathe'
import { ensureLabGitignore, scanLabDirectory } from './scan.ts'
import { generateLabStyles, generateRegistryModule, generateRegistryTypes, injectUiCssSources } from './template.ts'

export type {
  LabConfig,
  LabControl,
  LabControlsSchema,
  LabMode,
  LabVariantMeta,
  LabWarning,
  ScannedExperiment,
  ScannedVariant,
}

export interface ModuleOptions {
  /**
   * Enable the lab workbench routes and scanner.
   * Defaults to `nuxt.options.dev` so production builds ship zero lab code.
   */
  enabled?: boolean
  /**
   * Directory containing lab experiments, relative to `rootDir`.
   * Defaults to `'app/lab'` so Tailwind v4, Nuxt UI, and auto-imports work automatically.
   * @default 'app/lab'
   */
  dir?: string
  /**
   * Route prefix for the lab workbench pages and `/__meta` endpoint.
   * @default '/_lab'
   */
  routePrefix?: string
  /**
   * Automatically write `<dir>/.gitignore` with `*` when `<dir>` exists so lab runs are never committed.
   * @default true
   */
  autoGitignore?: boolean
  /**
   * Layout assigned to lab pages. Defaults to `'nuxt-lab'` (a blank dev-only layout).
   * Set to `false` on apps whose `app.vue` hides chrome when `route.meta.layout === false`.
   * @default 'nuxt-lab'
   */
  layout?: string | false
}

const logger = useLogger('nuxt-lab')

function normalizePrefix(prefix: string): string {
  const trimmed = prefix.trim().replace(/\/+$/, '')
  if (!trimmed || trimmed === '/')
    return '/_lab'
  return trimmed.startsWith('/')
    ? trimmed
    : `/${trimmed}`
}

export default defineNuxtModule<ModuleOptions>({
  meta: {
    name: '@harlan-zw/nuxt-lab',
    configKey: 'nuxtLab',
    compatibility: {
      nuxt: '^4.6.0 || ^5.0.0-0',
    },
  },
  defaults: {
    dir: 'app/lab',
    routePrefix: '/_lab',
    autoGitignore: true,
    layout: 'nuxt-lab',
  },
  setup(options, nuxt) {
    const enabled = options.enabled ?? nuxt.options.dev
    if (!enabled)
      return

    const resolver = createResolver(import.meta.url)
    const routePrefix = normalizePrefix(options.routePrefix ?? '/_lab')
    const labDir = resolve(nuxt.options.rootDir, options.dir ?? 'app/lab')
    const normalizedLabDir = normalize(labDir)

    nuxt.options.routeRules ||= {}
    nuxt.options.routeRules[`${routePrefix}/**`] = {
      ...(nuxt.options.routeRules[`${routePrefix}/**`] as Record<string, unknown> | undefined),
      robots: false,
    } as Record<string, unknown>

    nuxt.options.runtimeConfig.nuxtLab = {
      dir: labDir,
      rootDir: nuxt.options.rootDir,
      routePrefix,
    }

    const autoGitignore = options.autoGitignore ?? true
    if (autoGitignore)
      ensureLabGitignore(labDir)

    const template = addTemplate({
      filename: 'nuxt-lab/registry.mjs',
      write: true,
      getContents: () => {
        if (autoGitignore)
          ensureLabGitignore(labDir)
        const scanned = scanLabDirectory(labDir, nuxt.options.rootDir)
        return generateRegistryModule(scanned, routePrefix, options.dir ?? 'app/lab')
      },
    })

    const stylesTemplate = addTemplate({
      filename: 'nuxt-lab/lab.css',
      write: true,
      getContents: () => generateLabStyles(),
    })

    addTypeTemplate({
      filename: 'nuxt-lab/registry.d.ts',
      getContents: () => generateRegistryTypes(),
    })

    nuxt.options.alias['#nuxt-lab/registry'] = template.dst
    nuxt.options.css.push(stylesTemplate.dst)

    const runtimeAppDir = resolver.resolve('./runtime/app')
    let labDirTrackedInUiCss = existsSync(labDir)
    let uiCssInjected = false

    nuxt.hook('modules:done', () => {
      uiCssInjected = injectUiCssSources(nuxt.options.build.templates, () => {
        const dirs = [runtimeAppDir]
        if (existsSync(labDir)) {
          labDirTrackedInUiCss = true
          dirs.push(labDir)
        }
        return dirs
      })
    })

    nuxt.hook('builder:watch', async (_event, relativePath) => {
      const changedPath = normalize(resolve(nuxt.options.rootDir, relativePath))
      if (changedPath === normalizedLabDir || changedPath.startsWith(`${normalizedLabDir}/`)) {
        const needsUiCssRefresh = uiCssInjected && !labDirTrackedInUiCss && existsSync(labDir)
        await updateTemplates({
          filter: item => item.filename === 'nuxt-lab/registry.mjs' || (needsUiCssRefresh && item.filename === 'ui.css'),
        })
      }
    })

    addImports([
      {
        name: 'defineLab',
        from: resolver.resolve('./runtime/app/composables/define'),
      },
      {
        name: 'defineLabVariant',
        from: resolver.resolve('./runtime/app/composables/define'),
      },
      {
        name: 'useLabRegistry',
        from: resolver.resolve('./runtime/app/composables/lab'),
      },
      {
        name: 'useLabState',
        from: resolver.resolve('./runtime/app/composables/lab'),
      },
      {
        name: 'useLabColorMode',
        from: resolver.resolve('./runtime/app/composables/lab'),
      },
    ])

    const pageLayout = options.layout ?? 'nuxt-lab'
    if (pageLayout === 'nuxt-lab') {
      addLayout({
        src: resolver.resolve('./runtime/app/layouts/nuxt-lab.vue'),
      }, 'nuxt-lab')
    }

    extendPages((pages) => {
      pages.push(
        {
          name: 'nuxt-lab-index',
          path: routePrefix,
          file: resolver.resolve('./runtime/app/pages/index.vue'),
          meta: { layout: pageLayout },
        },
        {
          name: 'nuxt-lab-experiment',
          path: `${routePrefix}/:slug`,
          file: resolver.resolve('./runtime/app/pages/lab.vue'),
          meta: { layout: pageLayout },
        },
        {
          name: 'nuxt-lab-solo',
          path: `${routePrefix}/:slug/:variant`,
          file: resolver.resolve('./runtime/app/pages/solo.vue'),
          meta: { layout: pageLayout },
        },
      )
    })

    addServerHandler({
      route: `${routePrefix}/__meta`,
      method: 'get',
      handler: resolver.resolve('./runtime/server/meta'),
    })

    const initial = scanLabDirectory(labDir, nuxt.options.rootDir)
    if (initial.length > 0) {
      logger.info(`Lab ready at ${routePrefix} (${initial.length} experiment${initial.length === 1
        ? ''
        : 's'})`)
    }
  },
})
