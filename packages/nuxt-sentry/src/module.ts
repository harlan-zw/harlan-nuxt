import type {} from '@harlan-zw/nuxt-checkin'
import type { ModuleDependencies, Nuxt } from '@nuxt/schema'
import type { SentryBuildConfig } from './build/client-sourcemaps.ts'
import type { BuildEnv } from './build/target'
import type { TaskRegistration } from './build/tasks'
import type { SentryRuntimeConfig } from './runtime/shared/types'
import type { ModuleOptions } from './types'
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import { addNitroPlugin, addPlugin, addTemplate, addTypeTemplate, createResolver, defineNuxtModule, hasNuxtModule, resolveModuleWithOptions, resolveServerVariant, useLogger } from '@nuxt/kit'
import { setupClientSourceMaps } from './build/client-sourcemaps.ts'
import { resolveReportPolicy } from './build/policy.ts'
import { checkSentryBuild, hasSentryAuthToken, resolveSentryBuildOptions, resolveSentryReleaseOptions } from './build/sentry-build.ts'
import { isReleaseName, resolveRelease, resolveReportTarget } from './build/target.ts'
import { planTaskReporting } from './build/tasks.ts'
import { resolveWideEventDrain } from './build/wide-events.ts'

export type { ModuleOptions } from './types'

const MODULE_NAME = '@harlan-zw/nuxt-sentry'
const SDK_MODULE_NAME = '@sentry/nuxt/module'

/**
 * The import specifier that carries the resolved Report Policy as a build time
 * constant.
 *
 * A Sentry config file that reads `useRuntimeConfig()` makes the emitted
 * `sentry.server.config.mjs` import the Nitro chunk, so the whole application
 * and `node:http` evaluate before `Sentry.init`. That defeats
 * `autoInjectServerSentry: 'top-level-import'`. Importing this alias inlines a
 * plain object literal instead.
 */
const POLICY_ALIAS = '#nuxt-sentry/policy'

/** Wide Event fields this module populates, so the allowlist stays exhaustive. */
const WIDE_EVENT_FIELDS = ['sentry.traceId', 'sentry.spanId'] as const

interface SentryReleaseOptions {
  name?: string | null
  create?: boolean
  inject?: boolean
}

type NuxtSentryOptions = Nuxt['options'] & {
  sentry?: false | (SentryBuildConfig & Record<string, unknown>)
  nuxtSentry?: ModuleOptions | false
}

async function getInlineSdkOptions(nuxt: Nuxt): Promise<{ release?: SentryReleaseOptions } | undefined> {
  const sdkPath = resolveModuleWithOptions(SDK_MODULE_NAME, nuxt)?.resolvedPath
  for (const module of nuxt.options.modules) {
    if (!Array.isArray(module))
      continue

    const [entry, options] = module
    const name = typeof entry === 'function'
      ? (await entry.getMeta?.())?.name
      : entry
    if (name === SDK_MODULE_NAME || (typeof entry === 'string' && sdkPath && resolveModuleWithOptions(entry, nuxt)?.resolvedPath === sdkPath))
      return options as { release?: SentryReleaseOptions } | undefined
  }
}

function configuredReleaseName(inline: SentryReleaseOptions | undefined, config: SentryReleaseOptions | undefined) {
  const name = inline?.name ?? config?.name
  return isReleaseName(name)
    ? name
    : undefined
}

function readBuildEnv(): BuildEnv {
  return {
    nodeEnv: process.env.NODE_ENV,
    sentryRelease: process.env.SENTRY_RELEASE,
    githubSha: process.env.GITHUB_SHA,
    vercelGitCommitSha: process.env.VERCEL_GIT_COMMIT_SHA,
    sentryEnvironment: process.env.SENTRY_ENVIRONMENT,
    ci: process.env.CI,
  }
}

function resolveModuleTarget(options: ModuleOptions, env: BuildEnv, releaseName?: string) {
  return resolveReportTarget({
    enabled: options.enabled !== false,
    dsn: options.dsn ?? '',
    gate: options.gate ?? 'release',
    environment: options.environment ?? 'production',
    tracesSampleRate: options.tracesSampleRate ?? 0.05,
    app: options.app,
    logs: options.logs ?? false,
    workerVersionBinding: options.workerVersionBinding ?? 'CF_VERSION_METADATA',
    env,
    releaseName,
  })
}

interface NitroConfigLike {
  preset?: string
  plugins?: string[]
  alias?: Record<string, string>
}

/**
 * A Cloudflare Workers preset needs `@sentry/cloudflare`, which the Node SDK
 * cannot replace and which cannot be bundled into a Node build.
 */
function isCloudflarePreset(preset: string | undefined): boolean {
  return Boolean(preset?.startsWith('cloudflare'))
}

const NuxtSentry = defineNuxtModule<ModuleOptions>({
  meta: {
    // Declared so `@harlan-zw/nuxt-dx` attributes the registered plugins to
    // this package. Today every site registers an anonymous
    // `server/plugins/sentry.ts`, so the bundle entry has no owner and the
    // size budget override has to be copied into each app.
    name: MODULE_NAME,
    configKey: 'nuxtSentry',
    compatibility: { nuxt: '^4.6.0 || ^5.0.0-0' },
  },
  defaults: {
    enabled: true,
    dsn: '',
    org: 'harlan-zw',
    // A release identity is the proof that a deploy produced this build.
    // `nuxt preview` and `wrangler dev` both run a production build with
    // NODE_ENV=production, so NODE_ENV alone let a laptop file issues against
    // the live project.
    gate: 'release',
    environment: 'production',
    tracesSampleRate: 0.05,
    // Richer reports, then redaction. The Redaction Rules are what make this
    // safe, and they run on every report under both settings.
    dataCollection: 'scrubbed',
    sourceMaps: true,
    logs: false,
    workerVersionBinding: 'CF_VERSION_METADATA',
    // Errors only. Sentry meters Logs as their own byte quota, so a wider drain
    // is a cost a site opts into.
    wideEvents: false,
    tasks: true,
  },
  async moduleDependencies(nuxt): Promise<ModuleDependencies> {
    const { nuxtSentry: configuredOptions, sentry } = nuxt.options as NuxtSentryOptions
    if (configuredOptions === false || sentry === false)
      return {}

    const modulePath = fileURLToPath(import.meta.url)
    const inlineModule = nuxt.options.modules.find((module) => {
      if (!Array.isArray(module))
        return false

      const [entry] = module
      return entry === MODULE_NAME || entry === NuxtSentry
        || (typeof entry === 'string' && resolveModuleWithOptions(entry, nuxt)?.resolvedPath === modulePath)
    })
    const inlineOptions = Array.isArray(inlineModule)
      ? inlineModule[1] as Partial<ModuleOptions>
      : undefined
    const options = await NuxtSentry.getOptions!(inlineOptions, nuxt)
    const env = readBuildEnv()
    const inlineSdk = await getInlineSdkOptions(nuxt)
    const inlineRelease = inlineSdk?.release
    const name = configuredReleaseName(inlineRelease, sentry?.release)
    const target = resolveModuleTarget(options, env, name)
    if (target._tag === 'disabled' && (target.reason === 'option' || target.reason === 'no-dsn'))
      return {}

    const release = resolveRelease(env, name)
    const usesPayload = target._tag === 'enabled'
    const needsName = Boolean(release) && !name
    // Nuxt gives tuple options precedence over module dependency overrides.
    if (release && inlineSdk && inlineRelease?.name !== undefined && !isReleaseName(inlineRelease.name))
      Reflect.set(inlineSdk, 'release', { ...inlineRelease, name: release })

    const sourceMaps = options.sourceMaps ?? true
    const authTokenPresent = hasSentryAuthToken({
      sentryAuthToken: process.env.SENTRY_AUTH_TOKEN,
      hasDotenvFile: existsSync(resolve(nuxt.options.rootDir, '.env.sentry-build-plugin')),
    })
    const buildOptions = resolveSentryBuildOptions({
      org: options.org ?? 'harlan-zw',
      project: options.project,
      release,
      sourceMaps,
      authToken: process.env.SENTRY_AUTH_TOKEN,
      hasAuthToken: authTokenPresent,
      buildDir: nuxt.options.buildDir,
      rootDir: nuxt.options.rootDir,
    })

    // The SDK can read its options before this module runs.
    // Suppress injection only when the managed reporter uses the payload.
    return {
      [SDK_MODULE_NAME]: {
        optional: true,
        defaults: {
          org: buildOptions.org,
          ...(buildOptions.project
            ? { project: buildOptions.project }
            : {}),
          ...(buildOptions.authToken
            ? { authToken: buildOptions.authToken }
            : {}),
          sourcemaps: buildOptions.sourcemaps,
          bundleSizeOptimizations: buildOptions.bundleSizeOptimizations,
          telemetry: buildOptions.telemetry,
          release: {
            ...(!release && { create: false }),
            ...(usesPayload && { inject: false }),
          },
        },
        ...(needsName && {
          overrides: {
            release: { name: release },
          },
        }),
      },
    }
  },
  async setup(options, nuxt) {
    const logger = useLogger(MODULE_NAME)
    if (options.enabled === false)
      return

    const resolver = createResolver(import.meta.url)
    const serverRuntime = resolveServerVariant({
      nitro2: resolver.resolve('./runtime/server/nitro2'),
      nitro3: resolver.resolve('./runtime/server/nitro3'),
    })!
    nuxt.options.alias['#nuxt-sentry/nitro'] = serverRuntime
    nuxt.options.alias['#nuxt-sentry/cloudflare-sdk'] = resolveServerVariant({
      nitro2: '@sentry/nuxt/module/plugins',
      nitro3: resolver.resolve('./runtime/server/cloudflare-sdk'),
    })!
    nuxt.hook('checkin:register', (registry) => {
      for (const check of options.checks ?? []) {
        registry.add({
          id: check.id,
          handler: resolver.resolve('./checks'),
          options: { ...check },
        })
      }
    })
    const nuxtOptions = nuxt.options as NuxtSentryOptions
    const configuredSentry = nuxtOptions.sentry || undefined
    const { name: _name, ...releaseOptions } = configuredSentry?.release ?? {}
    const inlineSdk = await getInlineSdkOptions(nuxt)
    const configuredName = configuredReleaseName(inlineSdk?.release, configuredSentry?.release)
    const env = readBuildEnv()
    const target = resolveModuleTarget(options, env, configuredName)

    const dataCollection = options.dataCollection ?? 'scrubbed'
    const runtime: SentryRuntimeConfig = {
      target,
      client: resolveReportPolicy({ scope: 'client', dataCollection, options: options.policy ?? {} }),
      server: resolveReportPolicy({ scope: 'server', dataCollection, options: options.policy ?? {} }),
      wideEvents: resolveWideEventDrain(options.wideEvents),
    }

    // Public, because the client plugin reads it. Nothing here is a secret: the
    // DSN ships in the browser bundle by design, and the policy is a rule list.
    const publicConfig = nuxt.options.runtimeConfig.public as Record<string, unknown>
    publicConfig.nuxtSentry = runtime

    // Written before every early return below, so a site's own Sentry config
    // file can import the alias whatever the gate decided.
    addPolicyConstant(nuxt, runtime)

    // Nothing more to configure without a DSN, and warning about a release the
    // site never asked for would be noise. `enabled: false` returned above.
    if (target._tag === 'disabled' && target.reason === 'no-dsn') {
      logger.info('No nuxtSentry.dsn is set, so no Error Report is sent and no Sentry build option is written.')
      return
    }

    const sourceMaps = options.sourceMaps ?? true
    const authTokenPresent = hasSentryAuthToken({
      sentryAuthToken: process.env.SENTRY_AUTH_TOKEN,
      hasDotenvFile: existsSync(resolve(nuxt.options.rootDir, '.env.sentry-build-plugin')),
    })
    const release = resolveRelease(env, configuredName)

    for (const issue of checkSentryBuild({
      sourceMaps,
      hasAuthToken: authTokenPresent,
      project: options.project,
      release,
      deployRelease: resolveRelease(env),
      gate: options.gate ?? 'release',
      isProduction: env.nodeEnv === 'production',
    })) {
      if (issue._tag === 'error')
        throw new Error(`[${MODULE_NAME}] ${issue.message}`)
      logger.warn(issue.message)
    }

    if (nuxtOptions.sentry !== false) {
      const buildOptions = resolveSentryBuildOptions({
        org: options.org ?? 'harlan-zw',
        project: options.project,
        release,
        sourceMaps,
        authToken: process.env.SENTRY_AUTH_TOKEN,
        hasAuthToken: authTokenPresent,
        buildDir: nuxt.options.buildDir,
        rootDir: nuxt.options.rootDir,
      })
      const configuredSourceMaps = configuredSentry?.sourcemaps
      nuxtOptions.sentry = {
        ...buildOptions,
        ...configuredSentry,
        sourcemaps: {
          ...buildOptions.sourcemaps,
          ...(typeof configuredSourceMaps === 'object' && configuredSourceMaps
            ? configuredSourceMaps
            : {}),
        },
        release: {
          ...resolveSentryReleaseOptions(release, target._tag === 'enabled'),
          ...releaseOptions,
        },
      }
    }

    setupClientSourceMaps(nuxt, {
      sentry: nuxtOptions.sentry,
      sourceMaps,
    })

    if (target._tag === 'disabled') {
      logger.info(`No Error Report is sent from this build. ${describeReason(target.reason)}`)
      return
    }

    addPlugin({
      src: resolver.resolve('./runtime/app/plugins/sentry.client'),
      mode: 'client',
    })

    const nitro = ((nuxt.options as unknown as { nitro?: NitroConfigLike }).nitro ??= {})
    const cloudflare = isCloudflarePreset(nitro.preset)
    if (cloudflare) {
      addNitroPlugin(resolver.resolve('./runtime/server/plugins/sentry-cloudflare'))
      if (options.tasks !== false)
        reportTasks(nuxt, resolver.resolve('./runtime/server/task'))
    }
    else {
      logger.warn('The Nitro preset is not a Cloudflare one, so this module registers no server plugin. Keep the site\'s own sentry.server.config.ts and build it with createBeforeSend from @harlan-zw/nuxt-sentry/server.')
    }

    registerWideEvents(nuxt, options, resolver, cloudflare)
  },
})

export default NuxtSentry

function describeReason(reason: string): string {
  switch (reason) {
    case 'no-dsn':
      return 'No nuxtSentry.dsn is set.'
    case 'not-production':
      return 'This build is not a production build.'
    case 'no-release':
      return 'This build carries no release identity. Set SENTRY_RELEASE in the deploy workflow, or set nuxtSentry.gate to "always".'
    case 'not-ci':
      return 'This build was not produced in CI.'
    default:
      return ''
  }
}

interface NitroTaskRegistry {
  tasks?: Record<string, TaskRegistration>
  virtual?: Record<string, string | (() => string)>
}

/**
 * Point every registered Nitro task at a wrapper that reports its failures.
 *
 * `nitro:init` fires after Nitro has merged the tasks registered by config with
 * the ones it scanned from `server/tasks`, and before the rollup config reads
 * the registry, so every task is present and the rewrite is what the build
 * sees. Each wrapper is a `nitro.options.virtual` entry, which Nitro's rollup
 * plugin resolves by id. A task file added while the dev server runs is
 * wrapped on the next start.
 */
function reportTasks(nuxt: Nuxt, wrapperModule: string): void {
  // Nitro's Nuxt hook augmentation is not on this package's check tsconfig,
  // the same reason `registerWideEvents` casts its hook.
  const onNitroInit = nuxt.hook as unknown as (
    name: 'nitro:init',
    callback: (nitro: { options: NitroTaskRegistry }) => void,
  ) => void
  onNitroInit('nitro:init', (nitro) => {
    const registry = nitro.options
    const tasks = registry.tasks ?? {}
    const virtual = (registry.virtual ??= {})
    for (const plan of planTaskReporting(tasks, wrapperModule)) {
      virtual[plan.id] = plan.code
      tasks[plan.name]!.handler = plan.id
    }
  })
}

/**
 * Wire the two directions this module shares with `@harlan-zw/nuxt-wide-events`.
 *
 * Neither package imports the other. The field declaration goes through the
 * `wide-events:fields` build hook, which never fires when that module is
 * absent, and the drain plugin is registered only when it is present.
 */
function registerWideEvents(
  nuxt: Nuxt,
  options: ModuleOptions,
  resolver: ReturnType<typeof createResolver>,
  cloudflare: boolean,
): void {
  const declareFields = nuxt.hook as unknown as (
    name: 'wide-events:fields',
    callback: (registry: { add: (moduleName: string, fields: readonly string[]) => void }) => void,
  ) => void
  declareFields('wide-events:fields', (registry) => {
    registry.add(MODULE_NAME, [...WIDE_EVENT_FIELDS])
  })

  // Both plugins read the Sentry trace through `@sentry/cloudflare`, so they
  // only resolve on a Cloudflare build.
  if (!cloudflare)
    return
  // `hasNuxtModule` reads `nuxt.options.modules` without checking it first.
  if (!Array.isArray(nuxt.options.modules) || !hasNuxtModule('@harlan-zw/nuxt-wide-events', nuxt))
    return

  addNitroPlugin(resolver.resolve('./runtime/server/plugins/wide-events-correlation'))
  if (resolveWideEventDrain(options.wideEvents))
    addNitroPlugin(resolver.resolve('./runtime/server/plugins/wide-events-drain'))
}

/**
 * Write the resolved Report Policy as a build time constant.
 *
 * The template holds one JSON literal and imports nothing, so a file that reads
 * it pulls in no Nitro runtime. The alias is registered on Nuxt and on Nitro,
 * because `@sentry/nuxt` builds `sentry.server.config.ts` inside the Nitro
 * rollup pass rather than the application one.
 */
function addPolicyConstant(nuxt: Nuxt, runtime: SentryRuntimeConfig): void {
  const template = addTemplate({
    filename: 'nuxt-sentry-policy.mjs',
    write: true,
    getContents: () => [
      '// Generated by @harlan-zw/nuxt-sentry. Do not edit.',
      '// The resolved Report Policy, as a build time constant. Import it instead',
      '// of runtimeConfig from a Sentry config file, so Sentry.init runs before',
      '// the application bundle evaluates.',
      `export const nuxtSentry = ${JSON.stringify(runtime, null, 2)}`,
      '',
      'export default nuxtSentry',
      '',
    ].join('\n'),
  })

  addTypeTemplate({
    filename: 'types/nuxt-sentry-policy.d.ts',
    getContents: () => [
      `declare module '${POLICY_ALIAS}' {`,
      `  import type { SentryRuntimeConfig } from '${MODULE_NAME}/server'`,
      '',
      '  export const nuxtSentry: SentryRuntimeConfig',
      '  export default nuxtSentry',
      '}',
      '',
    ].join('\n'),
  })

  nuxt.options.alias[POLICY_ALIAS] = template.dst
  const nitro = ((nuxt.options as unknown as { nitro?: NitroConfigLike }).nitro ??= {})
  const alias = (nitro.alias ??= {})
  alias[POLICY_ALIAS] = template.dst
}
