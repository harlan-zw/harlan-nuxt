import type { Nuxt } from '@nuxt/schema'
import { readdir, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import process from 'node:process'

export interface SentryBuildConfig {
  org?: string
  project?: string
  authToken?: string
  url?: string
  sentryUrl?: string
  silent?: boolean
  debug?: boolean
  telemetry?: boolean
  release?: {
    name?: string | null
    create?: boolean
    inject?: boolean
    finalize?: boolean
    [key: string]: unknown
  }
  sourcemaps?: {
    disable?: boolean | 'disable-upload'
    assets?: string | string[]
    ignore?: string | string[]
    filesToDeleteAfterUpload?: string | string[] | Promise<string | string[] | undefined>
    rewriteSources?: (source: string, map: unknown) => string
  }
  bundleSizeOptimizations?: Record<string, boolean>
}

export interface ClientSourceMapPluginOptions {
  org: string
  project: string
  authToken?: string
  url?: string
  silent?: boolean
  debug?: boolean
  telemetry: boolean
  release: {
    name: string
    create?: boolean
    inject: boolean
    [key: string]: unknown
  }
  sourcemaps: {
    disable: false | 'disable-upload'
    assets?: string | string[]
    ignore?: string | string[]
    filesToDeleteAfterUpload: string[] | Promise<string[]>
    rewriteSources: (source: string, map: unknown) => string
  }
  bundleSizeOptimizations?: Record<string, boolean>
  _metaOptions: {
    telemetry: {
      metaFramework: 'nuxt'
    }
  }
}

type WriteBundleFn = (this: unknown, outputOptions: { dir?: string }, bundle: unknown) => unknown

interface VitePluginLike {
  name?: string
  enforce?: 'pre' | 'post'
  applyToEnvironment?: (environment: { name: string }) => boolean
  writeBundle?: WriteBundleFn | { order?: 'pre' | 'post', handler: WriteBundleFn }
}

type SentryVitePluginFactory = (options: ClientSourceMapPluginOptions) => VitePluginLike[]

interface NitroWithCompiledHook {
  options?: {
    output?: {
      publicDir?: string
    }
  }
  hooks?: {
    hook: (name: 'compiled', callback: () => Promise<void> | void) => void
  }
}

const SENTRY_VITE_PLUGIN_NAMES = new Set([
  'sentry-vite-plugin',
  'sentry-vite-debug-id-upload-plugin',
])

const SENTRY_VITE_PLUGIN_SPECIFIERS = [
  '@sentry/bundler-plugins/vite',
  '@sentry/vite-plugin',
] as const

function toGlobPath(filePath: string): string {
  return filePath.replace(/\\/g, '/')
}

function normalizeSourcePath(source: string): string {
  return source.replace(/^(?:\.\.\/)+/, './')
}

export function defaultClientMapGlobs(buildDir?: string, rootDir?: string): string[] {
  // Explicit dot-dir prefixes are required because glob skips dot-directories for `**/*.map`.
  const globs: string[] = []
  if (buildDir)
    globs.push(toGlobPath(resolve(buildDir, 'dist/client/**/*.map')))
  if (rootDir)
    globs.push(toGlobPath(resolve(rootDir, '.output/public/**/*.map')))
  if (globs.length === 0)
    return ['.*/**/dist/client/**/*.map', '.*/**/public/**/*.map']
  return globs
}

function getClientSourceMapSetting(sourcemap: Nuxt['options']['sourcemap'] | undefined): boolean | 'hidden' | undefined {
  if (typeof sourcemap === 'boolean' || typeof sourcemap === 'string')
    return sourcemap
  return sourcemap?.client
}

function enableHiddenClientSourceMap(nuxt: Nuxt): void {
  if (typeof nuxt.options.sourcemap === 'object' && nuxt.options.sourcemap) {
    nuxt.options.sourcemap.client = 'hidden'
  }
  else {
    nuxt.options.sourcemap = {
      server: Boolean(nuxt.options.sourcemap),
      client: 'hidden',
    }
  }
}

/**
 * Derive Sentry Vite plugin options from the resolved `nuxt.options.sentry`
 * build configuration. Returns `null` when uploads are disabled or incomplete.
 */
export function resolveClientSourceMapPluginOptions(
  sentry: SentryBuildConfig | false | undefined,
  buildDir: string,
  rootDir?: string,
): ClientSourceMapPluginOptions | null {
  if (!sentry || sentry.sourcemaps?.disable === true)
    return null

  const org = sentry.org?.trim()
  const project = sentry.project?.trim()
  const releaseName = sentry.release?.name?.trim()
  if (!org || !project || !releaseName)
    return null

  const authToken = sentry.authToken?.trim()
  const url = (sentry.url ?? sentry.sentryUrl ?? process.env.SENTRY_URL)?.trim()

  return {
    org,
    project,
    ...(authToken
      ? { authToken }
      : {}),
    ...(url
      ? { url }
      : {}),
    ...(sentry.silent !== undefined
      ? { silent: sentry.silent }
      : {}),
    ...(sentry.debug !== undefined
      ? { debug: sentry.debug }
      : {}),
    telemetry: sentry.telemetry ?? false,
    release: {
      ...sentry.release,
      name: releaseName,
      inject: sentry.release?.inject ?? false,
    },
    sourcemaps: {
      disable: sentry.sourcemaps?.disable === 'disable-upload'
        ? 'disable-upload'
        : false,
      ...(sentry.sourcemaps?.assets
        ? { assets: sentry.sourcemaps.assets }
        : {}),
      ...(sentry.sourcemaps?.ignore
        ? { ignore: sentry.sourcemaps.ignore }
        : {}),
      filesToDeleteAfterUpload: defaultClientMapGlobs(buildDir, rootDir),
      rewriteSources: sentry.sourcemaps?.rewriteSources ?? normalizeSourcePath,
    },
    ...(sentry.bundleSizeOptimizations
      ? { bundleSizeOptimizations: sentry.bundleSizeOptimizations }
      : {}),
    _metaOptions: {
      telemetry: {
        metaFramework: 'nuxt',
      },
    },
  }
}

export function hasSentryVitePlugin(plugins: unknown): boolean {
  if (!plugins)
    return false
  if (Array.isArray(plugins))
    return plugins.some(entry => hasSentryVitePlugin(entry))
  return typeof plugins === 'object'
    && 'name' in plugins
    && typeof (plugins as { name?: unknown }).name === 'string'
    && SENTRY_VITE_PLUGIN_NAMES.has((plugins as { name: string }).name)
}

function resolveSentryNuxtManifest(resolveFrom: readonly string[]): string {
  for (const base of resolveFrom) {
    try {
      return createRequire(base).resolve('@sentry/nuxt/package.json')
    }
    catch {}
  }
  throw new Error('Could not resolve @sentry/nuxt/package.json to load the Sentry Vite plugin.')
}

/**
 * Load `sentryVitePlugin` from `@sentry/nuxt`'s dependency tree so the bundler
 * plugin matches the installed Sentry major version (11 or 10).
 */
export function loadSentryVitePlugin(resolveFrom: readonly string[] = [import.meta.url]): SentryVitePluginFactory {
  const fromSentryNuxt = createRequire(resolveSentryNuxtManifest(resolveFrom))
  for (const specifier of SENTRY_VITE_PLUGIN_SPECIFIERS) {
    try {
      const mod = fromSentryNuxt(specifier) as { sentryVitePlugin?: SentryVitePluginFactory }
      if (typeof mod.sentryVitePlugin === 'function')
        return mod.sentryVitePlugin
    }
    catch {}
  }
  throw new Error('Could not resolve sentryVitePlugin from @sentry/nuxt (@sentry/bundler-plugins/vite or @sentry/vite-plugin).')
}

function wrapWriteBundleForMapDeletion(
  plugin: VitePluginLike,
  resolveDir: (dir: string | undefined) => void,
): VitePluginLike {
  const originalWriteBundle = plugin.writeBundle
  if (!originalWriteBundle)
    return plugin

  if (typeof originalWriteBundle === 'function') {
    return {
      ...plugin,
      writeBundle(outputOptions, bundle) {
        resolveDir(outputOptions?.dir)
        return originalWriteBundle.call(this, outputOptions, bundle)
      },
    }
  }

  return {
    ...plugin,
    writeBundle: {
      ...originalWriteBundle,
      handler(outputOptions, bundle) {
        resolveDir(outputOptions?.dir)
        return originalWriteBundle.handler.call(this, outputOptions, bundle)
      },
    },
  }
}

function createPluginsWithResolvedMapDeletion(
  options: ClientSourceMapPluginOptions,
  fallbackGlobs: string[],
  resolveFrom: readonly string[],
): VitePluginLike[] {
  let resolveDeleteGlobs!: (globs: string[]) => void
  let resolved = false
  const deleteGlobsPromise = new Promise<string[]>((resolvePromise) => {
    resolveDeleteGlobs = resolvePromise
  })

  const resolveDir = (dir: string | undefined) => {
    if (resolved)
      return
    resolved = true
    // Resolve against Vite's actual output dir so maps delete in both `.nuxt/dist/client` and Nitro 3's `.output/public`.
    const globs = dir
      ? [
          ...new Set([
            toGlobPath(resolve(dir, '**/*.map')),
            ...fallbackGlobs,
          ]),
        ]
      : fallbackGlobs
    resolveDeleteGlobs(globs)
  }

  const plugins = loadSentryVitePlugin(resolveFrom)({
    ...options,
    sourcemaps: {
      ...options.sourcemaps,
      filesToDeleteAfterUpload: deleteGlobsPromise,
    },
  })

  return plugins.map(plugin => wrapWriteBundleForMapDeletion(plugin, resolveDir))
}

export async function removeSourceMapFiles(dir: string): Promise<number> {
  let entries
  try {
    entries = await readdir(dir, { withFileTypes: true })
  }
  catch {
    return 0
  }

  let removed = 0
  for (const entry of entries) {
    const fullPath = resolve(dir, entry.name)
    if (entry.isDirectory()) {
      removed += await removeSourceMapFiles(fullPath)
    }
    else if (entry.isFile() && entry.name.endsWith('.map')) {
      await rm(fullPath, { force: true })
      removed++
    }
  }
  return removed
}

function scopeToClientEnvironment(plugin: VitePluginLike): VitePluginLike {
  const previousApply = plugin.applyToEnvironment
  return {
    ...plugin,
    applyToEnvironment(environment) {
      if (environment.name !== 'client')
        return false
      return previousApply
        ? previousApply(environment)
        : true
    },
  }
}

function appendVitePlugins(config: { plugins?: readonly unknown[] }, pluginsToAdd: VitePluginLike[]): void {
  const mutableConfig = config as { plugins?: unknown[] }
  mutableConfig.plugins ??= []
  mutableConfig.plugins.push(...pluginsToAdd)
}

/**
 * Register Sentry client source map upload and `.map` cleanup for production builds.
 *
 * `@sentry/nuxt/module` skips `setupSourceMaps` when no `sentry.{client,server}.config.*`
 * file exists. This registers the Sentry Vite plugin for the client build when absent
 * and sweeps `.map` files from Nitro public output during `compiled`.
 */
export function setupClientSourceMaps(
  nuxt: Nuxt,
  options: {
    sentry: SentryBuildConfig | false | undefined
    sourceMaps: boolean
  },
): void {
  if (nuxt.options.dev || nuxt.options._prepare || options.sentry === false)
    return

  const pluginOptions = resolveClientSourceMapPluginOptions(
    options.sentry,
    nuxt.options.buildDir,
    nuxt.options.rootDir,
  )
  const clientSourceMap = getClientSourceMapSetting(nuxt.options.sourcemap)

  if (pluginOptions) {
    // `hidden` emits the map and keeps the comment out of the served bundle.
    // `sourcemap.server` is left alone because `@harlan-zw/nuxt-cloudflare` owns it.
    enableHiddenClientSourceMap(nuxt)

    const fallbackGlobs = defaultClientMapGlobs(nuxt.options.buildDir, nuxt.options.rootDir)
    const resolveFrom = [
      resolve(nuxt.options.rootDir, 'package.json'),
      import.meta.url,
    ]
    const createPlugins = () => createPluginsWithResolvedMapDeletion(pluginOptions, fallbackGlobs, resolveFrom)
    let needsLegacyClientHook = false

    const onViteExtend = nuxt.hook as unknown as (
      name: 'vite:extend',
      callback: (ctx: { config: { plugins?: unknown[], environments?: { client?: unknown } } }) => void,
    ) => void
    onViteExtend('vite:extend', ({ config }) => {
      if (hasSentryVitePlugin(config.plugins))
        return

      if (!config.environments?.client) {
        needsLegacyClientHook = true
        return
      }

      appendVitePlugins(config, createPlugins().map(scopeToClientEnvironment))
    })

    const onViteExtendConfig = nuxt.hook as unknown as (
      name: 'vite:extendConfig',
      callback: (config: { plugins?: unknown[] }, env: { isClient: boolean, isServer: boolean }) => void,
    ) => void
    onViteExtendConfig('vite:extendConfig', (config, env) => {
      if (!needsLegacyClientHook || !env.isClient)
        return
      if (hasSentryVitePlugin(config.plugins))
        return
      appendVitePlugins(config, createPlugins())
    })
  }

  // Sweep `.map` files from public output unless the site opted into public client maps without upload.
  if (pluginOptions || (options.sourceMaps && clientSourceMap !== true)) {
    const onNitroInit = nuxt.hook as unknown as (
      name: 'nitro:init',
      callback: (nitro: NitroWithCompiledHook) => void,
    ) => void
    onNitroInit('nitro:init', (nitro) => {
      nitro.hooks?.hook('compiled', async () => {
        const publicDir = nitro.options?.output?.publicDir
        if (publicDir)
          await removeSourceMapFiles(publicDir)
      })
    })
  }
}
