import type { SponsorsMode } from './options'
import type { SponsorOverride, SponsorTier } from './runtime/shared/types'
import process from 'node:process'
import { addImports, addServerHandler, addTypeTemplate, createResolver, defineNuxtModule, resolveServerVariant, useLogger } from '@nuxt/kit'
import {
  DEFAULT_TOKEN_ENV,
  detectSponsorToken,
  normalizeRoute,
  planSponsorDelivery,
  renderSponsorTierAugmentation,
  resolveSponsorTiers,
} from './options.ts'

export interface ModuleOptions {
  login: string
  /**
   * `prerender` bakes the route at build. `runtime` serves it with a one-day SWR
   * cache. `client` skips server rendering, so the page fetches after mount.
   */
  mode?: SponsorsMode
  route?: string
  tiers?: SponsorTier[]
  overrides?: Record<string, SponsorOverride>
  /** Env name holding the GitHub token. Alias it when the default name is taken. */
  tokenEnv?: string
}

export default defineNuxtModule<ModuleOptions>({
  meta: {
    name: '@harlan-zw/nuxt-github-sponsors',
    configKey: 'githubSponsors',
    compatibility: { nuxt: '^4.6.0 || ^5.0.0-0' },
  },
  /**
   * `tiers` is absent on purpose. Nuxt merges these defaults with `defu`, which
   * concatenates arrays, so a declared default would append the shipped tiers to the
   * authored ones. A site that names its own `top` tier then fails on a duplicate key.
   * `setup` falls back to `DEFAULT_TIERS` instead, where a list replaces rather than joins.
   */
  defaults: {
    mode: 'prerender',
    route: '/api/github-sponsors',
    overrides: {},
    tokenEnv: DEFAULT_TOKEN_ENV,
  },
  setup(options, nuxt) {
    const logger = useLogger('@harlan-zw/nuxt-github-sponsors')
    const login = options.login?.trim()
    if (!login)
      throw new TypeError('githubSponsors.login must be a non-empty GitHub login')
    const route = normalizeRoute(options.route)
    const tiers = resolveSponsorTiers(options.tiers)
    const tokenEnv = options.tokenEnv?.trim() || DEFAULT_TOKEN_ENV
    const mode = options.mode ?? 'prerender'
    const resolver = createResolver(import.meta.url)
    const serverRuntime = resolveServerVariant({
      nitro2: resolver.resolve('./runtime/server/nitro2'),
      nitro3: resolver.resolve('./runtime/server/nitro3'),
    })!
    nuxt.options.alias['#nuxt-github-sponsors/nitro'] = serverRuntime
    ;(nuxt.options.nitro.alias ??= {})['#nuxt-github-sponsors/nitro'] = serverRuntime

    const token = detectSponsorToken(process.env, tokenEnv)
    const privateConfig = nuxt.options.runtimeConfig as Record<string, unknown>
    const existingPrivate = privateConfig.githubSponsors as Record<string, unknown> | undefined
    const assertEmptyToken = (runtimeConfig: Record<string, unknown>) => {
      const sponsors = runtimeConfig.githubSponsors as Record<string, unknown> | undefined
      if (sponsors?.token) {
        throw new TypeError([
          'runtimeConfig.githubSponsors.token must be empty.',
          'Nitro writes runtime config into the server bundle.',
          `Set the token in the ${tokenEnv} environment variable instead.`,
        ].join(' '))
      }
    }
    assertEmptyToken(privateConfig)
    nuxt.hook('nitro:init', (nitro) => {
      const guardBuild = (instance: typeof nitro) => {
        instance.hooks.hook('rollup:before', (server) => {
          // Nitro 2 and 3 stringify this object after async build plugins finish.
          // Validate the snapshot at serialization, rather than at build start.
          const protect = (runtimeConfig: typeof server.options.runtimeConfig) => {
            Object.defineProperty(runtimeConfig, 'toJSON', {
              configurable: true,
              enumerable: false,
              value() {
                // Resolve nested serializers and getters once. Validate and emit
                // the same plain JSON data, so they cannot change it afterwards.
                const config = JSON.parse(JSON.stringify({ ...runtimeConfig }))
                assertEmptyToken(config)
                return config
              },
            })
            return runtimeConfig
          }
          let runtimeConfig = protect(server.options.runtimeConfig)
          // Reapply the guard when a later plugin replaces the whole config.
          Object.defineProperty(server.options, 'runtimeConfig', {
            configurable: true,
            enumerable: true,
            get: () => runtimeConfig,
            set: (config) => { runtimeConfig = protect(config) },
          })
        })
      }
      guardBuild(nitro)
      nitro.hooks.hook('prerender:init', guardBuild)
    })
    privateConfig.githubSponsors = {
      login,
      tiers,
      overrides: options.overrides ?? {},
      // The env name, never its value. The route reads the value per request.
      tokenEnv,
      ...existingPrivate,
      // Declare an empty key so Nitro can apply NUXT_GITHUB_SPONSORS_TOKEN at runtime.
      token: '',
    }
    const publicConfig = nuxt.options.runtimeConfig.public as Record<string, unknown>
    const existingPublic = publicConfig.githubSponsors as Record<string, unknown> | undefined
    publicConfig.githubSponsors = { route, mode, ...existingPublic }

    addServerHandler({
      route,
      handler: resolver.resolve('./runtime/server/api/sponsors.get'),
    })
    addImports({
      name: 'useGitHubSponsors',
      from: resolver.resolve('./runtime/app/composables/useGitHubSponsors'),
    })
    addTypeTemplate({
      filename: 'types/github-sponsors.d.ts',
      getContents: () => renderSponsorTierAugmentation(tiers),
    }, { nuxt: true, nitro: true })

    const plan = planSponsorDelivery(mode, token)
    if (plan._tag === 'prerender-skipped')
      logger.warn(plan.warning)
    if (plan._tag !== 'prerender')
      return

    // A route rule, never nitro.prerender.routes, so a site can turn the
    // prerender off with its own route rule for the same path.
    const nitro = (nuxt.options.nitro ??= {})
    const routeRules = (nitro.routeRules ??= {})
    routeRules[route] = { prerender: true, ...routeRules[route] }
  },
})
