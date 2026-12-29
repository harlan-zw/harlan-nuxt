import type {} from '@harlan-zw/nuxt-checkin'
import type { Nuxt } from '@nuxt/schema'
import type { NitroConfig as Nitro3Config } from 'nitro/types'
import type { Nitro } from 'nitropack/types'
import type { D1CheckOptions } from './checks'
import type { WranglerDiagnosticPolicy } from './diagnostics'
import type { D1HopTelemetryOptions, D1StallWatchdogOptions, InfraTransient503Options } from './runtime/server/utils/d1-observability'
import type { Fast404Options } from './runtime/server/utils/fast-404'
import type { Static404FallbackOptions } from './runtime/server/utils/static-404-fallback'
import type { WorkersCachePolicy, WranglerConfigInput } from './wrangler'
import process from 'node:process'
import { pathToFileURL } from 'node:url'
import { addTemplate, addTypeTemplate, createResolver, defineNuxtModule, directoryToURL, getNitroVersion, hasNuxtModule, resolveServerVariant, tryResolveModule, useLogger } from '@nuxt/kit'
import { resolve } from 'pathe'
import {
  diagnoseWranglerSourceConfigs,
  discoverWranglerSourceConfigs,
  evaluateWranglerDiagnostics,
} from './diagnostics.ts'
import { findHtmlCacheRouteRuleViolations, formatHtmlCacheRouteRuleViolations } from './html-cache.ts'
import {
  resolveD1HopTelemetryPolicy,
  resolveD1StallWatchdogPolicy,
  resolveInfraTransient503Policy,
} from './runtime/server/utils/d1-observability.ts'
import { resolveFast404Policy } from './runtime/server/utils/fast-404.ts'
import { resolveStatic404FallbackPolicy } from './runtime/server/utils/static-404-fallback.ts'
import { resolveHtmlCacheGuarantee, staleDirectivesAreDisabled } from './runtime/server/utils/workers-cache.ts'
import { findStatic404FallbackWarnings, formatStatic404FallbackWarnings } from './static-404-fallback.ts'
import { diagnoseStaticAssetRules, readStaticAssetRuleFiles, resolveBuildStaticAssetDirectory } from './static-assets.ts'
import {
  applyCloudflareDefaults,
  diagnoseWranglerConfig,
  findProjectWranglerConfig,
  formatWranglerDiagnostics,
  readAuthoredWranglerConfig,
  readWranglerJsonFile,
} from './wrangler.ts'

export type {
  D1HopTelemetryOptions,
  D1HopTelemetryPolicy,
  D1StallWatchdogOptions,
  D1StallWatchdogPolicy,
  InfraTransient503Options,
  InfraTransient503Policy,
  InfraTransientEventPayload,
} from './runtime/server/utils/d1-observability'
export {
  resolveD1HopTelemetryPolicy,
  resolveD1StallWatchdogPolicy,
  resolveInfraTransient503Policy,
} from './runtime/server/utils/d1-observability.ts'
export type { Fast404Options, Fast404Policy } from './runtime/server/utils/fast-404'
export { DEFAULT_FAST_404_ALLOW_PREFIXES, DEFAULT_FAST_404_EDGE_CACHE_TTL_SECONDS, resolveFast404Policy } from './runtime/server/utils/fast-404.ts'
export type { Static404FallbackOptions, Static404FallbackPolicy } from './runtime/server/utils/static-404-fallback'
export { DEFAULT_STATIC_404_ASSET_PATH, resolveStatic404FallbackPolicy } from './runtime/server/utils/static-404-fallback.ts'
export type { Static404FallbackConfigInput, Static404FallbackWarning } from './static-404-fallback'
export { findStatic404FallbackWarnings, formatStatic404FallbackWarnings } from './static-404-fallback.ts'

export interface ModuleOptions {
  /** Register checks through the public check-in API. */
  checks?: D1CheckOptions[]

  bindingTypes?: boolean | {
    /** Shared cache directory. Set false to generate binding types every time. */
    cacheDir?: false | string
  }
  enabled?: boolean
  compatibilityDate?: string
  compatibilityMaxAgeDays?: number
  /** Run Nitro 3 in Node during development with local Wrangler bindings. */
  dev?: boolean | {
    /** Wrangler config path relative to the Nuxt root. Defaults to the root Wrangler config. */
    configPath?: string
    /** Local state directory relative to the Nuxt root. Defaults to `.wrangler/state/v3`. */
    persistDir?: string | false
  }
  /**
   * Arm a per-request D1 stall watchdog (`d1:stall-probe` hook) that emits
   * `d1.session_stalled` diagnostics before Cloudflare's edge cap and pins
   * stalled requests to the primary. Disabled by default.
   */
  d1StallWatchdog?: boolean | D1StallWatchdogOptions
  /**
   * Log slow D1 queries and excessive sequential round trips (`d1:hop-stats` hook)
   * at response time. Disabled by default.
   */
  d1HopTelemetry?: boolean | D1HopTelemetryOptions
  /**
   * Reclassify unhandled transient D1 and KV infrastructure 500 errors as retryable 503
   * responses with `Retry-After`. Disabled by default.
   */
  infraTransient503?: boolean | InfraTransient503Options
  doctor?: WranglerDiagnosticPolicy
  /**
   * Short-circuit scanner, CMS, dotfile, and missing static-asset requests with
   * a plain-text 404 before Vue SSR runs. Disabled by default.
   */
  fast404?: boolean | Fast404Options
  kvCache?: false | {
    binding: string
    defaultTtl?: number
  }
  logsSampleRate?: number
  partialBundles?: boolean
  /**
   * Set `global_fetch_strictly_public`, which `@harlan-zw/nuxt-cloudflare/egress`
   * requires. It sends every global `fetch` through the public Internet, also a
   * request to your own zone. Disabled by default.
   */
  publicEgress?: boolean
  publicVarNames?: string[]
  requiredSecrets?: string[]
  sourceMaps?: boolean
  /**
   * Serve a prerendered `/404.html` from Cloudflare Workers `ASSETS` when a
   * runtime HTML request returns 404, skipping the second `/__nuxt_error` SSR pass.
   * Disabled by default.
   */
  static404Fallback?: boolean | Static404FallbackOptions
  tracesSampleRate?: number
  versionMetadataBinding?: string
  workersCache?: WorkersCachePolicy
}

interface NitroStorageMount extends Record<string, unknown> {
  driver?: unknown
}

export interface NitroCloudflareHandler {
  route?: string
  handler: string
  middleware?: boolean
}

export interface NitroCloudflareShape {
  cloudflare?: {
    deployConfig?: boolean
    nodeCompat?: boolean
    wrangler?: import('./wrangler').WranglerConfigInput
  }
  handlers?: NitroCloudflareHandler[]
  kv?: Record<string, NitroStorageMount>
  preset?: string
  plugins?: string[]
  sourceMap?: boolean
  storage?: Record<string, NitroStorageMount>
}

const logger = useLogger('nuxt-cloudflare')
const cacheDriverPath = resolve(import.meta.dirname, import.meta.url.endsWith('.ts')
  ? 'storage.ts'
  : 'storage.mjs')
const workersCachePluginPath = resolve(
  import.meta.dirname,
  import.meta.url.endsWith('.ts')
    ? 'runtime/server/plugins/workers-cache.ts'
    : 'runtime/server/plugins/workers-cache.js',
)
const wideEventsPluginPath = resolve(
  import.meta.dirname,
  import.meta.url.endsWith('.ts')
    ? 'runtime/server/plugins/wide-events.ts'
    : 'runtime/server/plugins/wide-events.js',
)
const runtimeConfigPluginPath = resolve(
  import.meta.dirname,
  import.meta.url.endsWith('.ts')
    ? 'runtime/server/plugins/runtime-config.ts'
    : 'runtime/server/plugins/runtime-config.js',
)
const requestLifetimePluginPath = resolve(
  import.meta.dirname,
  import.meta.url.endsWith('.ts')
    ? 'runtime/server/plugins/request-lifetime.ts'
    : 'runtime/server/plugins/request-lifetime.js',
)
const fast404MiddlewarePath = resolve(
  import.meta.dirname,
  import.meta.url.endsWith('.ts')
    ? 'runtime/server/middleware/fast-404.ts'
    : 'runtime/server/middleware/fast-404.js',
)
const static404FallbackPluginPath = resolve(
  import.meta.dirname,
  import.meta.url.endsWith('.ts')
    ? 'runtime/server/plugins/static-404-fallback.ts'
    : 'runtime/server/plugins/static-404-fallback.js',
)
const d1StallWatchdogPluginPath = resolve(
  import.meta.dirname,
  import.meta.url.endsWith('.ts')
    ? 'runtime/server/plugins/d1-stall-watchdog.ts'
    : 'runtime/server/plugins/d1-stall-watchdog.js',
)
const d1HopTelemetryPluginPath = resolve(
  import.meta.dirname,
  import.meta.url.endsWith('.ts')
    ? 'runtime/server/plugins/d1-hop-telemetry.ts'
    : 'runtime/server/plugins/d1-hop-telemetry.js',
)
const infraTransient503PluginPath = resolve(
  import.meta.dirname,
  import.meta.url.endsWith('.ts')
    ? 'runtime/server/plugins/infra-transient-503.ts'
    : 'runtime/server/plugins/infra-transient-503.js',
)

/**
 * Cloudflare context worth one flat record per request.
 *
 * Declared here so the consuming application never hand-lists them: this module
 * knows what it populates, and `addWideEventFields` is what lets it say so.
 * Deliberately excludes everything in `request.cf` that describes a PERSON —
 * city, region, postal code, ASN — see the plugin.
 */
const WIDE_EVENT_FIELDS = [
  'cf.colo',
  'cf.country',
  'cf.httpProtocol',
  'd1.durationMs',
  'd1.primaryQueries',
  'd1.queries',
  'd1.recoveries',
  'd1.region',
  'd1.unrecovered',
] as const
const BUILD_SECRET_ENV_RE = /(?:^|_)(?:API_?KEY|AUTH_TOKEN|CLIENT_SECRET|CREDENTIALS?|ENCRYPTION_KEY|PASSWORD|PRIVATE_KEY|SECRET|SIGNING_KEY|TOKEN|SALT)(?:_|$)/i
// Nuxt Scripts must resolve this value during setup to register its signed proxy plugin.
const REQUIRED_BUILD_SECRET_NAMES = new Set(['NUXT_SCRIPTS_PROXY_SECRET'])

function resolveModuleWorkersCachePolicy(options: ModuleOptions): WorkersCachePolicy {
  return options.workersCache ?? { _tag: 'enabled', crossVersion: false }
}

export function findPopulatedRuntimeSecretPaths(
  config: unknown,
  environment: Readonly<Record<string, string | undefined>>,
): string[] {
  const paths: string[] = []
  const buildSecretValues = new Set(Object.entries(environment).flatMap(([name, value]) => {
    return BUILD_SECRET_ENV_RE.test(name)
      && !REQUIRED_BUILD_SECRET_NAMES.has(name)
      && value
      && value.length >= 8
      ? [value]
      : []
  }))
  const visit = (value: unknown, parents: string[]): void => {
    if (!value || typeof value !== 'object' || Array.isArray(value))
      return
    for (const [key, child] of Object.entries(value)) {
      const path = [...parents, key]
      if (path[0] === 'public')
        continue
      if (child && typeof child === 'object' && !Array.isArray(child)) {
        visit(child, path)
        continue
      }
      if (typeof child === 'string' && buildSecretValues.has(child))
        paths.push(path.join('.'))
    }
  }
  visit(config, [])
  return paths
}

export interface NitroCloudflareContext {
  dev?: boolean
  nitroVersion?: number
  supportsKV?: boolean
  /** The project directory Wrangler and Nitro read the authored config from. */
  rootDir?: string
  /** Whether Nuxt emits server source maps. */
  serverSourceMaps?: boolean
}

function addNitroPlugin(nitro: NitroCloudflareShape, path: string): void {
  nitro.plugins ??= []
  if (!nitro.plugins.includes(path))
    nitro.plugins.push(path)
}

function addNitroMiddleware(nitro: NitroCloudflareShape, path: string): void {
  nitro.handlers ??= []
  if (!nitro.handlers.some(entry => entry.handler === path))
    nitro.handlers.unshift({ middleware: true, handler: path })
}

function leaveAuthoredCompatibilityFlags(config: WranglerConfigInput, authored: WranglerConfigInput): void {
  const authoredFlags = new Set(authored.compatibility_flags)
  if (config.compatibility_flags)
    config.compatibility_flags = config.compatibility_flags.filter(flag => !authoredFlags.has(flag))

  for (const [name, environment] of Object.entries(config.env ?? {})) {
    const authoredEnvironment = authored.env?.[name]
    if (authoredEnvironment)
      leaveAuthoredCompatibilityFlags(environment, authoredEnvironment)
  }
}

export function configureNitroCloudflare(
  nitro: NitroCloudflareShape,
  options: ModuleOptions,
  context: NitroCloudflareContext = {},
): void {
  const authored = readAuthoredWranglerConfig(context.rootDir)
  if (authored._tag === 'invalid')
    throw new Error(`[nuxt-cloudflare] Wrangler config "${authored.path}" cannot be parsed: ${authored.reason}`)
  const authoredConfig = authored._tag === 'authored'
    ? authored.config
    : {}

  nitro.preset ??= 'cloudflare-module'
  nitro.cloudflare ??= {}
  nitro.cloudflare.deployConfig = true
  nitro.cloudflare.nodeCompat = true
  nitro.cloudflare.wrangler = applyCloudflareDefaults(nitro.cloudflare.wrangler ?? {}, {
    compatibilityDate: options.compatibilityDate,
    logsSampleRate: options.logsSampleRate,
    partialBundles: options.partialBundles,
    publicEgress: options.publicEgress,
    requiredSecrets: options.requiredSecrets,
    tracesSampleRate: options.tracesSampleRate,
    uploadSourceMaps: options.sourceMaps ?? nitro.sourceMap ?? context.serverSourceMaps ?? false,
    versionMetadataBinding: options.versionMetadataBinding,
    workersCache: resolveModuleWorkersCachePolicy(options),
  }, authoredConfig)

  // Nitro 3 appends the authored arrays when it writes the Wrangler config.
  if (context.nitroVersion === 3)
    leaveAuthoredCompatibilityFlags(nitro.cloudflare.wrangler, authoredConfig)

  const fast404Policy = resolveFast404Policy(options.fast404)
  const static404Policy = resolveStatic404FallbackPolicy(options.static404Fallback)
  const d1StallPolicy = resolveD1StallWatchdogPolicy(options.d1StallWatchdog)
  const d1HopPolicy = resolveD1HopTelemetryPolicy(options.d1HopTelemetry)
  const infraTransientPolicy = resolveInfraTransient503Policy(options.infraTransient503)

  addNitroPlugin(nitro, runtimeConfigPluginPath)
  if (static404Policy._tag === 'enabled' && !context.dev)
    addNitroPlugin(nitro, static404FallbackPluginPath)
  addNitroPlugin(nitro, requestLifetimePluginPath)
  if (d1StallPolicy._tag === 'enabled')
    addNitroPlugin(nitro, d1StallWatchdogPluginPath)
  if (d1HopPolicy._tag === 'enabled')
    addNitroPlugin(nitro, d1HopTelemetryPluginPath)
  if (infraTransientPolicy._tag === 'enabled')
    addNitroPlugin(nitro, infraTransient503PluginPath)

  if (fast404Policy._tag === 'enabled')
    addNitroMiddleware(nitro, fast404MiddlewarePath)

  if (nitro.cloudflare.wrangler.cache?.enabled)
    addNitroPlugin(nitro, workersCachePluginPath)

  if (options.kvCache === false)
    return

  const mountKey = context.supportsKV || nitro.kv
    ? 'kv'
    : 'storage'
  const cache = nitro[mountKey]?.cache ?? nitro.storage?.cache
  const configuredCache = options.kvCache
  if (!configuredCache && cache?.driver !== 'cloudflare-kv-binding')
    return

  nitro[mountKey] ??= {}
  nitro[mountKey].cache = {
    ...(cache ?? {}),
    ...(configuredCache
      ? { binding: configuredCache.binding }
      : {}),
    driver: cacheDriverPath,
    defaultTtl: configuredCache?.defaultTtl ?? 30 * 24 * 60 * 60,
  }
}

export type BindingTypeAudit
  = | { _tag: 'compare', signature: string }
    | { _tag: 'missing' }
    | { _tag: 'skipped' }

/**
 * Decides whether the build compares generated binding types with the final
 * Wrangler config.
 *
 * The signature exists only after the type template regenerates. A build that
 * reuses a cached template must fail, not skip: a skipped comparison reports a
 * clean build for types that no longer match the deployed config.
 */
export function resolveBindingTypeAudit(
  bindingTypes: ModuleOptions['bindingTypes'],
  signature: string | undefined,
): BindingTypeAudit {
  if (bindingTypes === false)
    return { _tag: 'skipped' }
  return signature
    ? { _tag: 'compare', signature }
    : { _tag: 'missing' }
}

async function auditGeneratedWranglerConfig(
  nitro: Nitro,
  options: ModuleOptions,
  buildDir: string,
  rootDir: string,
  bindingTypeSignature?: string,
): Promise<void> {
  const path = resolve(nitro.options.output.serverDir, 'wrangler.json')
  const result = await readWranglerJsonFile(path)
  if (result._tag === 'missing')
    throw new Error(`[nuxt-cloudflare] Generated Wrangler config is missing: ${path}`)
  if (result._tag === 'invalid')
    throw new Error(`[nuxt-cloudflare] Generated Wrangler config is invalid: ${result.reason}`)
  // Keep Wrangler's CLI runtime out of Nuxt module evaluation and development startup.
  const { readProjectWranglerConfig } = await import('./wrangler-reader.ts')
  const validated = readProjectWranglerConfig({ config: path, cwd: rootDir })
  if (validated._tag === 'invalid')
    throw new Error('[nuxt-cloudflare] Generated Wrangler config fails Wrangler schema validation. Run Wrangler locally for validation details.')

  const audit = resolveBindingTypeAudit(options.bindingTypes, bindingTypeSignature)
  if (audit._tag === 'missing') {
    throw new Error(
      '[nuxt-cloudflare] Cloudflare binding types were not generated during this build, so the drift check could not run. Run `nuxt prepare`, or set `bindingTypes: false` when another tool owns the declaration.',
    )
  }
  if (audit._tag === 'compare') {
    const { assertCloudflareBindingTypesCurrent } = await import('./binding-types.ts')
    await assertCloudflareBindingTypesCurrent({
      buildDir,
      compatibilityDate: result.config.compatibility_date,
      config: result.config,
      expectedSignature: audit.signature,
      nodeCompat: Boolean(nitro.options.cloudflare?.nodeCompat),
    })
  }

  const diagnostics = [
    ...diagnoseWranglerConfig(result.config, {
      compatibilityMaxAgeDays: options.compatibilityMaxAgeDays,
      generated: true,
      publicVarNames: options.publicVarNames,
    }),
    ...diagnoseWranglerSourceConfigs(discoverWranglerSourceConfigs(rootDir)),
    // Every module's prerender headers land in one `_headers` file, and the
    // upload is the first thing that counts them. Count them here instead.
    ...diagnoseStaticAssetRules(readStaticAssetRuleFiles(
      resolveBuildStaticAssetDirectory(nitro.options.preset, nitro.options.output),
    )),
  ]
  const policy = options.doctor ?? { _tag: 'advisory' }
  const outcome = evaluateWranglerDiagnostics(diagnostics, policy)
  const blocking = new Set(outcome.blockingDiagnostics)
  const accepted = new Set(policy._tag === 'strict'
    ? policy.allowedWarnings ?? []
    : [])
  const warnings = diagnostics.filter(diagnostic => diagnostic._tag === 'warning' && !blocking.has(diagnostic) && !accepted.has(diagnostic.code))
  // Accepted warnings remain visible, with the severity chosen by the build policy.
  const information = diagnostics.flatMap((diagnostic) => {
    if (diagnostic._tag === 'info')
      return [diagnostic]
    if (diagnostic._tag === 'warning' && accepted.has(diagnostic.code)) {
      return [
        { ...diagnostic, _tag: 'info' as const },
      ]
    }
    return []
  })
  if (information.length > 0)
    logger.info(formatWranglerDiagnostics(information))
  if (warnings.length > 0)
    logger.warn(formatWranglerDiagnostics(warnings))
  if (outcome._tag === 'failed')
    throw new Error(`[nuxt-cloudflare]\n${formatWranglerDiagnostics(outcome.blockingDiagnostics)}`)
}

export function setupCloudflareModule(options: ModuleOptions, nuxt: Nuxt, supportsKV = false): void {
  if (!options.enabled)
    return
  if (nuxt.options.dev && options.dev) {
    if (getNitroVersion(nuxt) !== 3)
      throw new Error('[nuxt-cloudflare] nuxtCloudflare.dev requires Nitro 3.')

    const rootDir = nuxt.options.rootDir
    const { configPath, persistDir } = options.dev === true
      ? {}
      : options.dev
    const platform = {
      rootDir,
      configPath: configPath
        ? resolve(rootDir, configPath)
        : findProjectWranglerConfig(rootDir),
      persist: persistDir === false
        ? false
        : {
            path: resolve(rootDir, persistDir ?? '.wrangler/state/v3'),
          },
    }
    const factory = resolve(import.meta.dirname, import.meta.url.endsWith('.ts')
      ? 'runtime/server/plugins/dev-proxy.ts'
      : 'runtime/server/plugins/dev-proxy.js')
    let cloudflareConfig = nuxt.options.nitro as NitroCloudflareShape
    const plugin = addTemplate({
      filename: 'nuxt-cloudflare-dev-proxy.mjs',
      // Nitro invokes plugins synchronously. Module evaluation must await the proxy.
      getContents: () => `import { createDevProxy } from ${JSON.stringify(pathToFileURL(factory).href)}\nexport default await createDevProxy(${JSON.stringify({ ...platform, wrangler: cloudflareConfig.cloudflare?.wrangler })})`,
      write: true,
    })

    nuxt.hook('nitro:config', (nitroConfig) => {
      cloudflareConfig = nitroConfig as NitroCloudflareShape
      const devConfig = nitroConfig as Pick<Nitro3Config, 'devServer' | 'noExternals' | 'plugins' | 'rolldownConfig'>
      devConfig.devServer = { ...devConfig.devServer, runner: 'node-worker' }
      devConfig.plugins = [
        plugin.dst,
        ...(devConfig.plugins ?? []),
      ]
      if (devConfig.noExternals !== true) {
        devConfig.noExternals = [
          ...(devConfig.noExternals || []),
          '@harlan-zw/nuxt-cloudflare',
        ]
      }

      // Let Node await the standalone plugin before loading Nitro's app graph.
      // Inlining its top-level await creates a cycle in Rolldown's dev bundle.
      const rolldown = devConfig.rolldownConfig
      const external = rolldown?.external
      const paths = rolldown?.output?.paths
      const pluginUrl = pathToFileURL(plugin.dst).href
      devConfig.rolldownConfig = {
        ...rolldown,
        external: typeof external === 'function'
          ? (id, importer, resolved) => id === plugin.dst || external(id, importer, resolved)
          : [
              plugin.dst,
              ...[external ?? []].flat(),
            ],
        output: {
          ...rolldown?.output,
          // Node treats raw drive letters as URL schemes and hashes as fragments.
          paths: typeof paths === 'function'
            ? id => id === plugin.dst
              ? pluginUrl
              : paths(id)
            : { ...paths, [plugin.dst]: pluginUrl },
        },
      }
    })
  }
  if (options.checks?.length) {
    const checkResolver = createResolver(import.meta.url)
    nuxt.hook('checkin:register', (registry) => {
      for (const check of options.checks ?? []) {
        registry.add({
          id: check.id,
          handler: checkResolver.resolve('./checks'),
          options: { ...check },
        })
      }
    })
  }

  const configure = () => configureNitroCloudflare(
    nuxt.options.nitro as NitroCloudflareShape,
    options,
    {
      dev: nuxt.options.dev,
      nitroVersion: getNitroVersion(nuxt),
      supportsKV,
      rootDir: nuxt.options.rootDir,
      serverSourceMaps: Boolean(nuxt.options.sourcemap.server),
    },
  )

  // Optional integration with `@harlan-zw/nuxt-wide-events`. Declaring the
  // fields is not optional decoration: that module's build plugin rejects any
  // `addWideEventFields` call naming a field the allowlist does not carry, so
  // without this the server plugin below would fail the application's build.
  //
  // A hook, so this module needs no import from and no dependency on that one.
  // When it is absent the hook never fires and this is inert.
  // The hook name and this registry shape are the contract with that module.
  // Typed structurally and called through a narrow cast rather than importing
  // its `@nuxt/schema` augmentation: that augmentation is the one place the
  // hook may be declared — two packages declaring the same hook key must give
  // it an identical type or TypeScript rejects the merge — and importing it
  // would give this module the dependency the hook exists to avoid.
  const registerWideEventFields = nuxt.hook as unknown as (
    name: 'wide-events:fields',
    callback: (registry: { add: (moduleName: string, fields: readonly string[]) => void }) => void,
  ) => void
  registerWideEventFields('wide-events:fields', (registry) => {
    registry.add('@harlan-zw/nuxt-cloudflare', [...WIDE_EVENT_FIELDS])
  })

  // The plugin itself only resolves `addWideEventFields` when that module is
  // installed, so it is registered only then.
  // `hasNuxtModule` reads `nuxt.options.modules` without checking it, so guard
  // the array first: this function is exported and called directly with partial
  // Nuxt objects, and a detection helper must not be the thing that throws.
  if (Array.isArray(nuxt.options.modules) && hasNuxtModule('@harlan-zw/nuxt-wide-events', nuxt)) {
    addNitroPlugin(nuxt.options.nitro as NitroCloudflareShape, wideEventsPluginPath)
  }

  let bindingTypeSignature: string | undefined

  if (options.bindingTypes !== false) {
    const bindingTypesTemplate = addTypeTemplate({
      filename: 'types/cloudflare-bindings.d.ts',
      getContents: async () => {
        const { prepareCloudflareBindingTypes } = await import('./binding-types.ts')
        const compatibilityDate = nuxt.options.compatibilityDate
        const cacheDir = typeof options.bindingTypes === 'object'
          ? options.bindingTypes.cacheDir
          : undefined
        const artifact = await prepareCloudflareBindingTypes({
          buildDir: nuxt.options.buildDir,
          cacheDir,
          compatibilityDate: typeof compatibilityDate === 'string'
            ? compatibilityDate || undefined
            : compatibilityDate.cloudflare ?? compatibilityDate.default,
          nodeCompat: Boolean((nuxt.options.nitro as NitroCloudflareShape).cloudflare?.nodeCompat),
          onCacheInvalid: reason => logger.warn(`Binding type cache entry is invalid: ${reason}. Rebuilding it.`),
          rootDir: nuxt.options.rootDir,
          wrangler: (nuxt.options.nitro as NitroCloudflareShape).cloudflare?.wrangler ?? {},
        })
        bindingTypeSignature = artifact.signature
        return artifact.content
      },
    }, { nitro: true })
    // Shared route schemas need binding types without adding Worker globals to Vue's type parser.
    nuxt.hook('prepare:types', ({ references, sharedReferences }) => {
      references.push({ path: bindingTypesTemplate.dst })
      sharedReferences.push({ path: bindingTypesTemplate.dst })
    })
  }

  configure()
  nuxt.hook('modules:done', () => {
    configure()
    if (nuxt.options.dev)
      return
    const populatedRuntimeSecrets = findPopulatedRuntimeSecretPaths(nuxt.options.runtimeConfig, process.env)
    if (populatedRuntimeSecrets.length > 0) {
      throw new Error(`[nuxt-cloudflare] Runtime config contains secret build environment values: ${populatedRuntimeSecrets.join(', ')}. Keep defaults empty and use Worker secret bindings.`)
    }
  })
  nuxt.hook('nitro:config', (nitroConfig) => {
    const fast404Policy = resolveFast404Policy(options.fast404)
    const static404Policy = resolveStatic404FallbackPolicy(options.static404Fallback)
    const d1StallPolicy = resolveD1StallWatchdogPolicy(options.d1StallWatchdog)
    const d1HopPolicy = resolveD1HopTelemetryPolicy(options.d1HopTelemetry)
    const infraTransientPolicy = resolveInfraTransient503Policy(options.infraTransient503)
    if (
      fast404Policy._tag === 'enabled'
      || (static404Policy._tag === 'enabled' && !nuxt.options.dev)
      || d1StallPolicy._tag === 'enabled'
      || d1HopPolicy._tag === 'enabled'
      || infraTransientPolicy._tag === 'enabled'
    ) {
      nuxt.options.runtimeConfig.nuxtCloudflare = {
        ...(typeof nuxt.options.runtimeConfig.nuxtCloudflare === 'object'
          ? nuxt.options.runtimeConfig.nuxtCloudflare
          : {}),
        ...(fast404Policy._tag === 'enabled'
          ? {
              fast404: {
                allowPrefixes: [...fast404Policy.allowPrefixes],
                edgeCacheTtlSeconds: fast404Policy.edgeCacheTtlSeconds,
              },
            }
          : {}),
        ...(static404Policy._tag === 'enabled' && !nuxt.options.dev
          ? {
              static404Fallback: {
                assetPath: static404Policy.assetPath,
              },
            }
          : {}),
        ...(d1StallPolicy._tag === 'enabled'
          ? {
              d1StallWatchdog: {
                earlyMs: d1StallPolicy.earlyMs,
                preCapMs: d1StallPolicy.preCapMs,
                minWaveMs: d1StallPolicy.minWaveMs,
              },
            }
          : {}),
        ...(d1HopPolicy._tag === 'enabled'
          ? {
              d1HopTelemetry: {
                maxExpectedWaves: d1HopPolicy.maxExpectedWaves,
              },
            }
          : {}),
        ...(infraTransientPolicy._tag === 'enabled'
          ? {
              infraTransient503: {
                retryAfterSeconds: infraTransientPolicy.retryAfterSeconds,
                extraSignals: infraTransientPolicy.extraSignals,
              },
            }
          : {}),
      }
    }

    if (static404Policy._tag === 'enabled') {
      const static404Warnings = findStatic404FallbackWarnings({
        static404Fallback: options.static404Fallback,
        compatibilityVersion: nuxt.options.future?.compatibilityVersion,
        inlineErrorRendering: nuxt.options.experimental?.inlineErrorRendering,
        prerenderErrorPages: nuxt.options.experimental?.prerenderErrorPages,
        prerenderRoutes: [
          ...(nuxt.options.nitro?.prerender?.routes ?? []),
          ...(nitroConfig.prerender?.routes ?? []),
        ].filter((route): route is string => typeof route === 'string'),
        routeRules: {
          ...nuxt.options.routeRules,
          ...nuxt.options.nitro?.routeRules,
          ...nitroConfig.routeRules,
        },
        staticPreset: nitroConfig.static ?? nuxt.options.nitro?.static,
      })
      if (static404Warnings.length > 0)
        logger.warn(formatStatic404FallbackWarnings(static404Warnings))
    }

    const policy = resolveModuleWorkersCachePolicy(options)
    if (policy._tag === 'disabled')
      return

    const mode = policy.html ?? 'auto'
    // Read at `nitro:config`, which runs after `modules:done`, so every module
    // that publishes a capability during its own `setup` has already done so.
    const guarantee = resolveHtmlCacheGuarantee(nuxt.options.runtimeConfig.htmlCacheCapabilities)

    nuxt.options.runtimeConfig.nuxtCloudflare = {
      ...(typeof nuxt.options.runtimeConfig.nuxtCloudflare === 'object'
        ? nuxt.options.runtimeConfig.nuxtCloudflare
        : {}),
      htmlCacheMode: mode,
    }

    // The single highest-value line here. The default is invisible until it
    // costs someone an afternoon, so state it before that happens.
    if (mode === 'app') {
      logger.info('Workers Cache honours your HTML cache rules. You own the version-skew risk.')
    }
    else if (guarantee._tag === 'bounded' && mode === 'auto') {
      logger.info(`${guarantee.by} guarantees chunks for ${guarantee.ceilingSeconds}s. Workers Cache honours your HTML cache rules up to that limit.`)
    }
    else {
      logger.info('Workers Cache is on. HTML documents get `private, no-store`. A module must guarantee chunk retention to change this.')
    }

    // The assertion the app is making by writing a shared-cache rule on a
    // document route, said out loud once so it is an informed one. This module
    // will not invent a `Vary`, because inventing one costs every route that
    // does not negotiate and hides the bug on the ones that do.
    if (mode === 'app' || guarantee._tag === 'bounded')
      logger.info('A shared cache keys on the URL. If a page changes with a request header, set `Vary` on it. Responses varying on Cookie or Authorization are never shared.')

    // The trap every site that hand-wrote this policy left a comment about.
    // Cloudflare reads `s-maxage` as implying `proxy-revalidate`, so pairing it
    // with a stale directive silently does nothing.
    for (const [route, rule] of Object.entries(nitroConfig.routeRules ?? {})) {
      const headers = (rule as { headers?: Record<string, string> } | undefined)?.headers
      if (!headers)
        continue
      for (const [name, value] of Object.entries(headers)) {
        if (!name.toLowerCase().endsWith('cache-control'))
          continue
        if (staleDirectivesAreDisabled(value))
          logger.warn(`routeRules['${route}'] sets \`${name}: ${value}\`. Cloudflare disables stale serving when \`s-maxage\`, \`must-revalidate\` or \`proxy-revalidate\` is present. Use \`max-age\` for the edge freshness window instead.`)
      }
    }

    // A guarantee answers one hazard: a cached document naming chunks a deploy
    // deleted. It does not answer the others, so the validator still runs.
    //
    // What a guarantee does change is the severity of a plain header rule,
    // because the runtime can clamp that one. Everything the runtime cannot
    // reach stays an error however good the guarantee is:
    //
    // - `prerender: true` routes have their headers written into `_headers` and
    //   are served by Workers Assets, so the Worker never runs and never clamps.
    // - `cache` / `swr` / `isr` wrap the handler in nitro's own cache, which
    //   keys on the path alone and replays a stored `Set-Cookie` to everyone.
    //   No header policy can undo that.
    const relaxable = mode === 'app' || guarantee._tag === 'bounded'
    const violations = findHtmlCacheRouteRuleViolations(nitroConfig.routeRules)
      .filter(violation => !(relaxable && violation._tag === 'html-cache-header'))
    const warnings = violations.filter(violation => violation.severity === 'warning')
    const errors = violations.filter(violation => violation.severity === 'error')
    if (warnings.length > 0)
      logger.warn(formatHtmlCacheRouteRuleViolations(warnings))
    if (errors.length > 0) {
      throw new Error(
        `[nuxt-cloudflare] HTML route rules conflict with Workers Caching:\n${formatHtmlCacheRouteRuleViolations(errors)}\nA chunk-retention guarantee does not cover these. A prerendered route is served by Workers Assets, and a cache/swr/isr rule stores the response in nitro's own path-keyed cache. Use a plain \`cache-control\` header rule instead, or set \`nuxtCloudflare.workersCache.html: 'app'\` to own the risk.`,
      )
    }
  })
  if (!nuxt.options.dev) {
    nuxt.hook('nitro:init', (nitro) => {
      // Only nitro's Cloudflare presets write the config this audits. On any
      // other preset there is nothing to check, and throwing over its absence
      // fails a build that is otherwise fine.
      if (!nitro.options.preset?.includes('cloudflare'))
        return

      nitro.hooks.hook('prerender:init', (prerenderer) => {
        const { storage, devStorage, kv } = prerenderer.options as NitroCloudflareShape & { devStorage?: NitroCloudflareShape['storage'] }
        const mounts = devStorage?.cache
          ? devStorage
          : kv ?? storage
        if (mounts?.cache?.driver === cacheDriverPath)
          mounts.cache = { driver: 'memory' }
      })

      nitro.hooks.hook('compiled', () => auditGeneratedWranglerConfig(
        nitro,
        options,
        nuxt.options.buildDir,
        nuxt.options.rootDir,
        bindingTypeSignature,
      ))
    })
  }
}

export default defineNuxtModule<ModuleOptions>({
  meta: {
    name: '@harlan-zw/nuxt-cloudflare',
    configKey: 'nuxtCloudflare',
    compatibility: { nuxt: '^4.6.0 || ^5.0.0-0' },
  },
  defaults: {
    bindingTypes: true,
    enabled: true,
    compatibilityMaxAgeDays: 90,
    doctor: { _tag: 'advisory' },
    logsSampleRate: 0.01,
    partialBundles: true,
    tracesSampleRate: 0.01,
    versionMetadataBinding: 'CF_VERSION_METADATA',
    workersCache: { _tag: 'enabled', crossVersion: false },
  },
  async setup(options, nuxt) {
    const resolver = createResolver(import.meta.url)
    const serverRuntime = resolveServerVariant({
      nitro2: resolver.resolve('./runtime/server/nitro2'),
      nitro3: resolver.resolve('./runtime/server/nitro3'),
    })!
    nuxt.options.alias['#nuxt-cloudflare/nitro'] = serverRuntime
    ;(nuxt.options.nitro.alias ??= {})['#nuxt-cloudflare/nitro'] = serverRuntime
    // Early Nitro 3 betas still use storage and do not export nitro/kv.
    const supportsKV = getNitroVersion(nuxt) === 3 && Boolean(await tryResolveModule('nitro/kv', nuxt.options.modulesDir.map(directoryToURL)))
    setupCloudflareModule(options, nuxt, supportsKV)
  },
})
