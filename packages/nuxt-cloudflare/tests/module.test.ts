import type { Nuxt } from '@nuxt/schema'
import type { NitroCloudflareShape } from '../src/module'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
// Nitro does not expose its mount resolver through nitro/builder.
// @ts-expect-error the installed resolver has no declaration file.
// eslint-disable-next-line antfu/no-import-dist, antfu/no-import-node-modules-by-path
import { resolveStorageMounts } from '../node_modules/nitro/dist/_build/common.mjs'
import {
  configureNitroCloudflare,
  findPopulatedRuntimeSecretPaths,
  resolveBindingTypeAudit,
  setupCloudflareModule,
} from '../src/module'

const directories: string[] = []

function projectWithWranglerConfig(source: string): string {
  const directory = mkdtempSync(join(tmpdir(), 'nuxt-cloudflare-module-'))
  directories.push(directory)
  writeFileSync(join(directory, 'wrangler.jsonc'), source)
  return directory
}

afterEach(() => {
  directories.splice(0).forEach(directory => rmSync(directory, { force: true, recursive: true }))
})

function nuxtWithCapturedHooks(dev: boolean, serverSourceMaps = false): {
  callbacks: Record<string, () => unknown>
  hooks: string[]
  nuxt: Nuxt
} {
  const callbacks: Record<string, () => unknown> = {}
  const hooks: string[] = []
  const nuxt = {
    hook(name: string, callback: () => unknown) {
      hooks.push(name)
      callbacks[name] = callback
    },
    options: {
      dev,
      nitro: {},
      runtimeConfig: {},
      sourcemap: { server: serverSourceMaps },
    },
  } as unknown as Nuxt
  return { callbacks, hooks, nuxt }
}

describe('configureNitroCloudflare', () => {
  it('expires writes made through a native Nitro KV cache mount', async () => {
    const put = vi.fn()
    vi.stubGlobal('NATIVE_CACHE', {
      put,
      get: vi.fn(),
      delete: vi.fn(),
    })
    try {
      const nitro = {
        kv: {
          cache: { driver: 'cloudflare-kv-binding', binding: 'NATIVE_CACHE', base: 'docs' },
        },
      }
      configureNitroCloudflare(nitro, {}, { nitroVersion: 3 })
      const { driver, ...options } = nitro.kv.cache
      const { default: mount } = await import(driver)
      await mount(options).setItem('page', 'cached')
      expect(put).toHaveBeenCalledWith('docs:page', 'cached', expect.objectContaining({ expirationTtl: 2_592_000 }))
    }
    finally {
      vi.unstubAllGlobals()
    }
  })

  it('upgrades only the Nitro cache mount from raw Cloudflare KV', () => {
    const nitro: NitroCloudflareShape = {
      storage: {
        cache: { driver: 'cloudflare-kv-binding', binding: 'CACHE' },
        kv: { driver: 'cloudflare-kv-binding', binding: 'KV' },
      },
    }

    configureNitroCloudflare(nitro, {})

    expect(nitro.storage?.cache).toMatchObject({ binding: 'CACHE', defaultTtl: 2_592_000 })
    expect(nitro.storage?.cache?.driver).toMatch(/\/src\/storage\.ts$/)
    expect(nitro.storage?.kv).toEqual({ driver: 'cloudflare-kv-binding', binding: 'KV' })
  })

  it('preserves the durable preset and explicit source-map opt-out', () => {
    const nitro: NitroCloudflareShape = {
      preset: 'cloudflare-durable',
      sourceMap: false,
      cloudflare: { wrangler: {} },
    }

    configureNitroCloudflare(nitro, {})

    expect(nitro.preset).toBe('cloudflare-durable')
    expect(nitro.cloudflare?.wrangler?.upload_source_maps).toBe(false)
  })

  it('enables version-isolated Workers Caching by default', () => {
    const nitro: NitroCloudflareShape = {}

    configureNitroCloudflare(nitro, {})

    expect(nitro.cloudflare?.wrangler?.cache).toEqual({
      enabled: true,
      cross_version_cache: false,
    })
    expect(nitro.plugins).toContainEqual(expect.stringMatching(/\/runtime\/server\/plugins\/workers-cache\.ts$/))
  })

  it('enables Smart Placement by default', () => {
    const nitro: NitroCloudflareShape = {}

    configureNitroCloudflare(nitro, {})

    expect(nitro.cloudflare?.wrangler?.placement).toEqual({ mode: 'smart' })
  })

  it('enables partial bundling by default', () => {
    const nitro: NitroCloudflareShape = {}

    configureNitroCloudflare(nitro, {})

    expect(nitro.cloudflare?.wrangler?.find_additional_modules).toBe(true)
    expect(nitro.cloudflare?.wrangler?.rules).toEqual([
      {
        type: 'ESModule',
        globs: ['**/*.mjs'],
        fallthrough: true,
      },
    ])
  })

  it('supports an explicit partial bundling opt-out', () => {
    const nitro: NitroCloudflareShape = {}

    configureNitroCloudflare(nitro, { partialBundles: false })

    expect(nitro.cloudflare?.wrangler?.find_additional_modules).toBeUndefined()
    expect(nitro.cloudflare?.wrangler?.rules).toBeUndefined()
  })

  it('supports version-isolated Workers Caching as an explicit policy', () => {
    const nitro: NitroCloudflareShape = {}

    configureNitroCloudflare(nitro, {
      workersCache: { _tag: 'enabled', crossVersion: false },
    })

    expect(nitro.cloudflare?.wrangler?.cache).toEqual({
      enabled: true,
      cross_version_cache: false,
    })
  })

  it('supports an explicit Workers Caching opt-out', () => {
    const nitro: NitroCloudflareShape = {}

    configureNitroCloudflare(nitro, {
      workersCache: { _tag: 'disabled' },
    })

    expect(nitro.cloudflare?.wrangler?.cache).toEqual({
      enabled: false,
      cross_version_cache: false,
    })
    expect(nitro.plugins?.some(plugin => /workers-cache\.[jt]s$/.test(plugin))).toBeFalsy()
  })

  it('provides Nitro runtime config to eventless Cloudflare handlers', () => {
    const nitro: NitroCloudflareShape = {}

    configureNitroCloudflare(nitro, {})

    expect(nitro.plugins).toContainEqual(expect.stringMatching(/\/runtime\/server\/plugins\/runtime-config\.ts$/))
  })

  it('keeps each Worker request alive until its response settles', () => {
    const nitro: NitroCloudflareShape = {}

    configureNitroCloudflare(nitro, {})

    expect(nitro.plugins).toContainEqual(expect.stringMatching(/\/runtime\/server\/plugins\/request-lifetime\.ts$/))
  })

  it('keeps fast404 and static404Fallback disabled by default', () => {
    const nitro: NitroCloudflareShape = {}

    configureNitroCloudflare(nitro, {})

    expect(nitro.handlers).toBeUndefined()
    expect(nitro.plugins?.some(plugin => /static-404-fallback\.[jt]s$/.test(plugin))).toBeFalsy()
  })

  it('registers fast404 middleware and static404Fallback plugin when opted in', () => {
    const nitro: NitroCloudflareShape = {}

    configureNitroCloudflare(nitro, { fast404: true, static404Fallback: true })

    expect(nitro.handlers).toContainEqual({
      middleware: true,
      handler: expect.stringMatching(/\/runtime\/server\/middleware\/fast-404\.ts$/),
    })
    expect(nitro.plugins).toContainEqual(expect.stringMatching(/\/runtime\/server\/plugins\/static-404-fallback\.ts$/))
  })

  it('skips static404Fallback in development while keeping fast404 active', () => {
    const nitro: NitroCloudflareShape = {}

    configureNitroCloudflare(nitro, { fast404: true, static404Fallback: true }, { dev: true })

    expect(nitro.handlers).toContainEqual({
      middleware: true,
      handler: expect.stringMatching(/\/runtime\/server\/middleware\/fast-404\.ts$/),
    })
    expect(nitro.plugins?.some(plugin => /static-404-fallback\.[jt]s$/.test(plugin))).toBeFalsy()
  })

  it('keeps D1 reliability plugins disabled by default and registers them when opted in', () => {
    const defaultNitro: NitroCloudflareShape = {}
    configureNitroCloudflare(defaultNitro, {})
    expect(defaultNitro.plugins?.some(plugin => /d1-stall-watchdog\.[jt]s$/.test(plugin))).toBeFalsy()
    expect(defaultNitro.plugins?.some(plugin => /d1-hop-telemetry\.[jt]s$/.test(plugin))).toBeFalsy()
    expect(defaultNitro.plugins?.some(plugin => /infra-transient-503\.[jt]s$/.test(plugin))).toBeFalsy()

    const optedInNitro: NitroCloudflareShape = {}
    configureNitroCloudflare(optedInNitro, {
      d1StallWatchdog: true,
      d1HopTelemetry: { maxExpectedWaves: 6 },
      infraTransient503: { retryAfterSeconds: 10 },
    })
    expect(optedInNitro.plugins).toContainEqual(expect.stringMatching(/\/runtime\/server\/plugins\/d1-stall-watchdog\.ts$/))
    expect(optedInNitro.plugins).toContainEqual(expect.stringMatching(/\/runtime\/server\/plugins\/d1-hop-telemetry\.ts$/))
    expect(optedInNitro.plugins).toContainEqual(expect.stringMatching(/\/runtime\/server\/plugins\/infra-transient-503\.ts$/))
  })
})

describe('authored Wrangler config', () => {
  it('emits each compatibility flag once when Nitro 3 merges the authored config', () => {
    const authoredFlags = ['nodejs_compat', 'global_fetch_strictly_public']
    const rootDir = projectWithWranglerConfig(JSON.stringify({ compatibility_flags: authoredFlags }))
    const nitro: NitroCloudflareShape = {
      cloudflare: {
        wrangler: {
          compatibility_flags: ['global_fetch_strictly_public', 'enable_nodejs_http_modules'],
        },
      },
    }

    configureNitroCloudflare(nitro, {}, { rootDir, nitroVersion: 3 })

    const written = [
      ...nitro.cloudflare!.wrangler!.compatibility_flags!,
      ...authoredFlags,
    ]
    expect(written.toSorted()).toEqual([
      'enable_nodejs_http_modules',
      'global_fetch_strictly_public',
      'no_nodejs_compat_v2',
      'nodejs_compat',
    ])
  })

  it('keeps authored observability and source maps over module defaults', () => {
    const rootDir = projectWithWranglerConfig(JSON.stringify({
      observability: {
        logs: { head_sampling_rate: 1 },
      },
      upload_source_maps: true,
    }))
    const nitro: NitroCloudflareShape = {}

    configureNitroCloudflare(nitro, { logsSampleRate: 0.01 }, { rootDir, serverSourceMaps: false })

    expect(nitro.cloudflare?.wrangler?.observability?.logs?.head_sampling_rate).toBe(1)
    expect(nitro.cloudflare?.wrangler?.upload_source_maps).toBe(true)
  })

  it('fails loudly when the authored Wrangler config cannot be parsed', () => {
    const rootDir = projectWithWranglerConfig('{ "observability": {')

    expect(() => configureNitroCloudflare({}, {}, { rootDir })).toThrow('wrangler.jsonc')
  })
})

describe('resolveBindingTypeAudit', () => {
  it('compares the signature generated during the build', () => {
    expect(resolveBindingTypeAudit(true, 'signature')).toEqual({ _tag: 'compare', signature: 'signature' })
  })

  it('reports a missing signature instead of skipping the drift check', () => {
    expect(resolveBindingTypeAudit(true, undefined)).toEqual({ _tag: 'missing' })
  })

  it('skips the drift check only when another tool owns the declaration', () => {
    expect(resolveBindingTypeAudit(false, undefined)).toEqual({ _tag: 'skipped' })
  })
})

describe('setupCloudflareModule', () => {
  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it.each<{ devStorage: NonNullable<NitroCloudflareShape['storage']>, expectedDriver: string }>([
    { devStorage: {}, expectedDriver: 'memory' },
    {
      devStorage: {
        cache: { driver: 'fs', base: '/tmp/custom-prerender-cache' },
      },
      expectedDriver: 'fs',
    },
  ])('resolves the Nitro 3 prerender cache to $expectedDriver and keeps Worker KV', ({ devStorage, expectedDriver }) => {
    interface PrerenderOptions {
      preset: string
      dev: boolean
      storage: NonNullable<NitroCloudflareShape['storage']>
      devStorage: NitroCloudflareShape['storage']
    }
    const { callbacks, nuxt } = nuxtWithCapturedHooks(false)
    setupCloudflareModule({
      bindingTypes: false,
      enabled: true,
      kvCache: { binding: 'CACHE' },
    }, nuxt)

    const hook = vi.fn<(name: string, handler: (prerenderer: { options: PrerenderOptions }) => void) => void>()
    Reflect.apply(callbacks['nitro:init']!, undefined, [
      {
        hooks: { hook },
        options: { preset: 'cloudflare-module' },
      },
    ])
    const prerender = hook.mock.calls.find(([name]) => name === 'prerender:init')![1]
    const worker = {
      preset: 'cloudflare-module',
      dev: false,
      storage: (nuxt.options.nitro as NitroCloudflareShape).storage!,
      devStorage,
    }
    const options = {
      ...worker,
      preset: 'nitro-prerender',
      storage: { ...worker.storage },
    }

    prerender({ options })

    const mounts = resolveStorageMounts(options)
    expect(mounts.find((mount: { path: string }) => mount.path === 'cache')).toMatchObject({
      name: expectedDriver,
      options: expectedDriver === 'fs'
        ? { base: '/tmp/custom-prerender-cache' }
        : {},
    })
    expect(resolveStorageMounts(worker).find((mount: { path: string }) => mount.path === 'cache')).toMatchObject({
      name: expect.stringMatching(/\/src\/storage\.ts$/),
      options: { binding: 'CACHE', defaultTtl: 2_592_000 },
    })
  })

  it('finds build environment secrets copied into runtime config without returning their values', () => {
    const config = {
      generated: { runtimeSyncSecret: 'generated-at-build' },
      oauth: { clientSecret: 'oauth-sentinel' },
      public: { apiKey: 'intentionally-public' },
      resendApiKey: 'resend-sentinel',
      session: { password: '' },
    }

    const paths = findPopulatedRuntimeSecretPaths(config, {
      NUXT_OAUTH_CLIENT_SECRET: 'oauth-sentinel',
      NUXT_RESEND_API_KEY: 'resend-sentinel',
    })

    expect(paths).toEqual(['oauth.clientSecret', 'resendApiKey'])
    expect(JSON.stringify(paths)).not.toContain('sentinel')
  })

  it('permits Nuxt Scripts proxy signing required during module setup', () => {
    expect(findPopulatedRuntimeSecretPaths({
      'nuxt-scripts': { proxySecret: 'proxy-sentinel' },
    }, {
      NUXT_SCRIPTS_PROXY_SECRET: 'proxy-sentinel',
    })).toEqual([])
  })

  it('blocks a production build with a populated runtime secret default', () => {
    const { callbacks, nuxt } = nuxtWithCapturedHooks(false)
    Object.assign(nuxt.options.runtimeConfig, {
      oauth: { clientSecret: 'oauth-sentinel' },
    })
    vi.stubEnv('NUXT_OAUTH_CLIENT_SECRET', 'oauth-sentinel')

    setupCloudflareModule({ bindingTypes: false, enabled: true }, nuxt)

    expect(callbacks['modules:done']).toThrow('oauth.clientSecret')
    expect(callbacks['modules:done']).not.toThrow('oauth-sentinel')
  })

  it('declares the fields its plugin populates, so a consuming build accepts them', () => {
    const { callbacks, nuxt } = nuxtWithCapturedHooks(false)

    setupCloudflareModule({ bindingTypes: false, enabled: true }, nuxt)

    // Without this declaration the wide-events build plugin rejects the server
    // plugin's own `addWideEventFields` call and the application fails to build.
    const added: Array<[string, readonly string[]]> = []
    // The captured-hook map is typed from Nuxt's own hook keys, which do not
    // include one declared by another package's augmentation.
    const fire = callbacks['wide-events:fields'] as unknown as
      (registry: { add: (moduleName: string, fields: readonly string[]) => void }) => void
    fire({
      add: (m, f) => void added.push([m, f]),
    })

    expect(added).toHaveLength(1)
    const [moduleName, fields] = added[0]!
    expect(moduleName).toBe('@harlan-zw/nuxt-cloudflare')
    expect(fields).toContain('cf.colo')
    expect(fields).toContain('d1.primaryQueries')
    // Location data about a person is never recorded; see the server plugin.
    expect(fields).not.toContain('cf.city')
    expect(fields).not.toContain('cf.asn')
    expect(fields).not.toContain('cf.postalCode')
  })

  it('registers no wide-events plugin when the module is absent', () => {
    const { nuxt } = nuxtWithCapturedHooks(false)

    setupCloudflareModule({ bindingTypes: false, enabled: true }, nuxt)

    const plugins = (nuxt.options.nitro as { plugins?: string[] }).plugins ?? []
    // Match the file, not a substring of the absolute path — a checkout
    // directory containing "wide-events" made this pass for the wrong reason.
    expect(plugins.some(plugin => /plugins[/\\]wide-events\.[jt]s$/.test(plugin))).toBe(false)
  })

  it('does not register the production Wrangler audit during development', () => {
    const { hooks, nuxt } = nuxtWithCapturedHooks(true)

    setupCloudflareModule({ bindingTypes: false, enabled: true }, nuxt)

    // `wide-events:fields` is always registered; it is inert unless
    // @harlan-zw/nuxt-wide-events is installed to fire it.
    expect(hooks).toEqual(['wide-events:fields', 'modules:done', 'nitro:config'])
  })

  it('registers the production Wrangler audit for builds', () => {
    const { hooks, nuxt } = nuxtWithCapturedHooks(false)

    setupCloudflareModule({ bindingTypes: false, enabled: true }, nuxt)

    expect(hooks).toEqual([
      'wide-events:fields',
      'modules:done',
      'nitro:config',
      'nitro:init',
    ])
  })

  it('uses Nuxt server source maps as the upload policy', () => {
    const disabled = nuxtWithCapturedHooks(false, false)
    const enabled = nuxtWithCapturedHooks(false, true)

    setupCloudflareModule({ bindingTypes: false, enabled: true }, disabled.nuxt)
    setupCloudflareModule({ bindingTypes: false, enabled: true }, enabled.nuxt)

    expect(disabled.nuxt.options.nitro.cloudflare?.wrangler?.upload_source_maps).toBe(false)
    expect(enabled.nuxt.options.nitro.cloudflare?.wrangler?.upload_source_maps).toBe(true)
  })

  it('publishes fast404 and static404Fallback runtime config even when Workers Cache is disabled', () => {
    const { callbacks, nuxt } = nuxtWithCapturedHooks(false)

    setupCloudflareModule({
      bindingTypes: false,
      enabled: true,
      workersCache: { _tag: 'disabled' },
      fast404: {
        allowPrefixes: ['/feed.xml'],
        edgeCacheTtlSeconds: 600,
      },
      static404Fallback: { assetPath: '/errors/404.html' },
    }, nuxt)

    Reflect.apply(callbacks['nitro:config']!, undefined, [{}])

    expect(nuxt.options.runtimeConfig.nuxtCloudflare).toEqual({
      fast404: {
        allowPrefixes: ['/feed.xml'],
        edgeCacheTtlSeconds: 600,
      },
      static404Fallback: {
        assetPath: '/errors/404.html',
      },
    })
  })
})
