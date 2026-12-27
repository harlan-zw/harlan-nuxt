import type { NuxtConfig } from '@nuxt/schema'
import { Buffer } from 'node:buffer'
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { defineNuxtModule, loadNuxt } from '@nuxt/kit'
import { afterEach, describe, expect, it, vi } from 'vitest'
import NuxtSentry from '../src/module'

interface RecordedSentryRequest {
  method: string
  url: string
  authorization: string | undefined
  bytes: number
  json: unknown
}

interface MockSentryServer {
  url: string
  requests: RecordedSentryRequest[]
  close: () => Promise<void>
}

interface CapturedVitePlugin {
  name?: string
  applyToEnvironment?: (environment: { name: string }) => boolean
}

const packageRoot = fileURLToPath(new URL('..', import.meta.url))
const tempDirs: string[] = []
const servers: MockSentryServer[] = []

afterEach(async () => {
  vi.unstubAllEnvs()
  while (servers.length)
    await servers.pop()!.close()
  while (tempDirs.length)
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

function createTempProject(prefix: string): string {
  const dir = mkdtempSync(join(packageRoot, `.${prefix}-`))
  tempDirs.push(dir)
  return dir
}

async function startMockSentryServer(releaseSha: string): Promise<MockSentryServer> {
  const requests: RecordedSentryRequest[] = []
  let uploadedChunks = false
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', chunk => chunks.push(chunk))
    req.on('end', () => {
      const body = Buffer.concat(chunks)
      const url = req.url ?? ''
      const contentType = req.headers['content-type'] ?? ''
      let json: unknown
      if (contentType.includes('application/json') && body.length > 0)
        json = JSON.parse(body.toString('utf8'))

      requests.push({
        method: req.method ?? '',
        url,
        authorization: req.headers.authorization,
        bytes: body.length,
        json,
      })

      res.setHeader('content-type', 'application/json')
      if (url.includes('/chunk-upload/') && req.method === 'GET') {
        const address = server.address()
        const port = typeof address === 'object' && address
          ? address.port
          : 0
        res.end(JSON.stringify({
          url: `http://127.0.0.1:${port}${url}`,
          chunkSize: 8388608,
          chunksPerRequest: 64,
          maxFileSize: 2147483648,
          maxRequestSize: 33554432,
          concurrency: 1,
          hashAlgorithm: 'sha1',
          compression: ['gzip'],
          accept: ['debug_files', 'release_files', 'artifact_bundles'],
        }))
        return
      }
      if (url.includes('/chunk-upload/') && req.method === 'POST') {
        uploadedChunks = true
        res.end(JSON.stringify({}))
        return
      }
      if (url.includes('/artifactbundle/assemble/')) {
        const missingChunks = !uploadedChunks && typeof json === 'object' && json && 'chunks' in json && Array.isArray((json as { chunks: unknown }).chunks)
          ? (json as { chunks: string[] }).chunks
          : []
        res.end(JSON.stringify(missingChunks.length > 0
          ? { state: 'not_found', missingChunks }
          : { state: 'ok', missingChunks: [] }))
        return
      }
      if (url.includes('/releases/')) {
        res.end(JSON.stringify({ version: releaseSha, dateCreated: '2026-12-27T00:00:00.000Z' }))
        return
      }
      res.end(JSON.stringify({}))
    })
  })

  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  const port = typeof address === 'object' && address
    ? address.port
    : 0
  const handle: MockSentryServer = {
    url: `http://127.0.0.1:${port}`,
    requests,
    close: () => new Promise<void>(resolve => server.close(() => resolve())),
  }
  servers.push(handle)
  return handle
}

async function loadViteBuild() {
  const fromPackage = createRequire(import.meta.url)
  const fromNuxt = createRequire(fromPackage.resolve('nuxt/package.json'))
  const fromBuilder = createRequire(fromNuxt.resolve('@nuxt/vite-builder/package.json'))
  const vite = await import(pathToFileURL(fromBuilder.resolve('vite')).href) as {
    build: (config: Record<string, unknown>) => Promise<{ output: Array<{ type: string, fileName: string, code?: string }> }>
  }
  return vite.build
}

async function loadConfiguredNuxt(input: {
  cwd: string
  dev?: boolean
  prepare?: boolean
  sourcemapClient?: boolean | 'hidden'
  options?: Record<string, unknown>
  sentry?: Record<string, unknown> | false
  modules?: NuxtConfig['modules']
  initialPlugins?: CapturedVitePlugin[]
  useEnvironments?: boolean
}) {
  const nuxt = await loadNuxt({
    cwd: input.cwd,
    dev: input.dev ?? false,
    dotenv: false,
    overrides: {
      _prepare: input.prepare ?? false,
      modules: input.modules ?? ['@sentry/nuxt/module', NuxtSentry],
      sourcemap: {
        server: false,
        client: input.sourcemapClient ?? (!!input.dev),
      },
      nitro: { preset: 'cloudflare-module' },
      nuxtSentry: {
        dsn: 'https://test@example.test/1',
        org: 'harlan-zw',
        project: 'test-site',
        ...input.options,
      },
      ...(input.sentry !== undefined
        ? { sentry: input.sentry }
        : {}),
    } as NuxtConfig,
  })

  try {
    const viteConfig: { plugins: CapturedVitePlugin[], environments?: { client: Record<string, unknown>, ssr: Record<string, unknown> } } = {
      plugins: [
        ...(input.initialPlugins ?? []),
      ],
      ...(input.useEnvironments !== false
        ? {
            environments: { client: {}, ssr: {} },
          }
        : {}),
    }
    await (nuxt.hooks.callHook as (name: string, ...args: unknown[]) => Promise<void>)('vite:extend', { config: viteConfig })

    const clientConfig = {
      plugins: [...viteConfig.plugins],
    }
    const serverConfig = {
      plugins: [...viteConfig.plugins],
    }
    await (nuxt.hooks.callHook as (name: string, ...args: unknown[]) => Promise<void>)('vite:extendConfig', serverConfig, { isClient: false, isServer: true })
    await (nuxt.hooks.callHook as (name: string, ...args: unknown[]) => Promise<void>)('vite:extendConfig', clientConfig, { isClient: true, isServer: false })

    return {
      nuxt,
      vitePlugins: viteConfig.plugins,
      clientPlugins: clientConfig.plugins,
      serverPlugins: serverConfig.plugins,
      close: () => nuxt.close(),
    }
  }
  catch (err) {
    await nuxt.close()
    throw err
  }
}

describe('nuxt-sentry client sourcemap upload and cleanup', () => {
  it('injects debug IDs, uploads client maps to Sentry, and deletes .map files without sentry.*.config.* files', async () => {
    const releaseSha = 'deadbeef00000000000000000000000000000001'
    const sentryServer = await startMockSentryServer(releaseSha)
    const tmp = createTempProject('client-maps')

    vi.stubEnv('NODE_ENV', 'production')
    vi.stubEnv('SENTRY_RELEASE', releaseSha)
    vi.stubEnv('SENTRY_AUTH_TOKEN', 'sntrys_fixture_token')

    const outDir = join(tmp, '.output/public')
    const entryFile = join(tmp, 'entry.js')
    writeFileSync(entryFile, 'export function renderSitePage(slug) { return "page:" + slug }\nconsole.log(renderSitePage("docs"))\n')

    const loaded = await loadConfiguredNuxt({
      cwd: tmp,
      sentry: {
        sentryUrl: sentryServer.url,
        silent: true,
      },
    })
    try {
      expect(loaded.nuxt.options.sourcemap.client).toBe('hidden')
      const sentryPlugins = loaded.vitePlugins.filter(p => p.name === 'sentry-vite-plugin')
      expect(sentryPlugins).toHaveLength(1)
      expect(sentryPlugins[0]!.applyToEnvironment?.({ name: 'client' })).toBe(true)
      expect(sentryPlugins[0]!.applyToEnvironment?.({ name: 'ssr' })).toBe(false)

      const viteBuild = await loadViteBuild()
      const buildOutput = await viteBuild({
        root: tmp,
        logLevel: 'silent',
        build: {
          outDir,
          sourcemap: loaded.nuxt.options.sourcemap.client,
          rollupOptions: { input: entryFile },
        },
        plugins: sentryPlugins,
      })

      const emittedAssets = readdirSync(join(outDir, 'assets'))
      expect(emittedAssets.filter(file => file.endsWith('.js'))).toHaveLength(1)
      expect(emittedAssets.filter(file => file.endsWith('.map'))).toEqual([])

      const entryChunk = buildOutput.output.find(item => item.type === 'chunk')
      expect(entryChunk?.code).toContain('_sentryDebugIdIdentifier')
      expect(entryChunk?.code).not.toContain('SENTRY_RELEASE')

      const releaseRequest = sentryServer.requests.find(req =>
        req.method === 'POST'
        && (req.url === '/api/0/organizations/harlan-zw/releases/' || req.url === '/api/0/projects/harlan-zw/test-site/releases/'),
      )
      expect(releaseRequest).toMatchObject({
        authorization: 'Bearer sntrys_fixture_token',
        json: {
          version: releaseSha,
          projects: ['test-site'],
        },
      })

      const chunkUpload = sentryServer.requests.find(req => req.method === 'POST' && req.url === '/api/0/organizations/harlan-zw/chunk-upload/')
      expect(chunkUpload?.bytes ?? 0).toBeGreaterThan(0)

      const assembleRequest = sentryServer.requests.find(req => req.method === 'POST' && req.url === '/api/0/organizations/harlan-zw/artifactbundle/assemble/')
      expect(assembleRequest).toMatchObject({
        authorization: 'Bearer sntrys_fixture_token',
        json: {
          version: releaseSha,
          projects: ['test-site'],
        },
      })
    }
    finally {
      await loaded.close()
    }
  })

  it('registers only on the client build in legacy Nuxt 4 serial Vite mode and deletes .map files from .nuxt/dist/client', async () => {
    const releaseSha = 'deadbeef00000000000000000000000000000002'
    const sentryServer = await startMockSentryServer(releaseSha)
    const tmp = createTempProject('legacy-maps')

    vi.stubEnv('NODE_ENV', 'production')
    vi.stubEnv('SENTRY_RELEASE', releaseSha)
    vi.stubEnv('SENTRY_AUTH_TOKEN', 'sntrys_fixture_token')

    const entryFile = join(tmp, 'entry.js')
    writeFileSync(entryFile, 'export const version = 2\nconsole.log(version)\n')

    const loaded = await loadConfiguredNuxt({
      cwd: tmp,
      useEnvironments: false,
      sentry: {
        url: sentryServer.url,
        silent: true,
      },
    })
    try {
      const outDir = join(loaded.nuxt.options.buildDir, 'dist/client')
      expect(loaded.vitePlugins.filter(p => p.name === 'sentry-vite-plugin')).toHaveLength(0)
      expect(loaded.serverPlugins.filter(p => p.name === 'sentry-vite-plugin')).toHaveLength(0)
      const clientSentryPlugins = loaded.clientPlugins.filter(p => p.name === 'sentry-vite-plugin')
      expect(clientSentryPlugins).toHaveLength(1)

      const viteBuild = await loadViteBuild()
      await viteBuild({
        root: tmp,
        logLevel: 'silent',
        build: {
          outDir,
          sourcemap: 'hidden',
          rollupOptions: { input: entryFile },
        },
        plugins: clientSentryPlugins,
      })

      const emittedAssets = readdirSync(join(outDir, 'assets'))
      expect(emittedAssets.filter(file => file.endsWith('.js'))).toHaveLength(1)
      expect(emittedAssets.filter(file => file.endsWith('.map'))).toEqual([])
    }
    finally {
      await loaded.close()
    }
  })

  it.each([
    {
      name: 'without SENTRY_AUTH_TOKEN',
      env: { NODE_ENV: 'production', SENTRY_RELEASE: 'abc123', SENTRY_AUTH_TOKEN: '' },
      setup: {},
      expectedSourcemap: false,
    },
    {
      name: 'without a release identity',
      env: {
        NODE_ENV: 'production',
        SENTRY_RELEASE: '',
        GITHUB_SHA: '',
        VERCEL_GIT_COMMIT_SHA: '',
        SENTRY_AUTH_TOKEN: 'sntrys_tok',
      },
      setup: {},
      expectedSourcemap: false,
    },
    {
      name: 'when sourceMaps is false',
      env: { NODE_ENV: 'production', SENTRY_RELEASE: 'abc123', SENTRY_AUTH_TOKEN: 'sntrys_tok' },
      setup: {
        options: { sourceMaps: false },
      },
      expectedSourcemap: false,
    },
    {
      name: 'when sentry is false',
      env: { NODE_ENV: 'production', SENTRY_RELEASE: 'abc123', SENTRY_AUTH_TOKEN: 'sntrys_tok' },
      setup: { sentry: false as const },
      expectedSourcemap: false,
    },
    {
      name: 'when sentry.sourcemaps.disable is true',
      env: { NODE_ENV: 'production', SENTRY_RELEASE: 'abc123', SENTRY_AUTH_TOKEN: 'sntrys_tok' },
      setup: {
        sentry: {
          sourcemaps: { disable: true },
        },
      },
      expectedSourcemap: false,
    },
    {
      name: 'in dev mode',
      env: { NODE_ENV: 'development', SENTRY_RELEASE: 'abc123', SENTRY_AUTH_TOKEN: 'sntrys_tok' },
      setup: { dev: true },
      expectedSourcemap: true,
    },
    {
      name: 'during nuxt prepare',
      env: { NODE_ENV: 'production', SENTRY_RELEASE: 'abc123', SENTRY_AUTH_TOKEN: 'sntrys_tok' },
      setup: { prepare: true },
      expectedSourcemap: false,
    },
  ])('skips plugin registration $name', async ({ env, setup, expectedSourcemap }) => {
    const tmp = createTempProject('skip-maps')

    for (const [key, value] of Object.entries(env))
      vi.stubEnv(key, value)

    const loaded = await loadConfiguredNuxt({
      cwd: tmp,
      ...setup,
    })
    try {
      expect(loaded.vitePlugins.filter(p => p.name === 'sentry-vite-plugin')).toHaveLength(0)
      expect(loaded.clientPlugins.filter(p => p.name === 'sentry-vite-plugin')).toHaveLength(0)
      expect(loaded.nuxt.options.sourcemap.client).toBe(expectedSourcemap)
    }
    finally {
      await loaded.close()
    }
  })

  it('steps aside when sentry-vite-plugin is already registered', async () => {
    const tmp = createTempProject('dedupe-maps')

    vi.stubEnv('NODE_ENV', 'production')
    vi.stubEnv('SENTRY_RELEASE', 'abc123')
    vi.stubEnv('SENTRY_AUTH_TOKEN', 'sntrys_fixture_token')

    const loaded = await loadConfiguredNuxt({
      cwd: tmp,
      initialPlugins: [
        { name: 'sentry-vite-plugin' },
      ],
    })
    try {
      expect(loaded.vitePlugins.filter(p => p.name === 'sentry-vite-plugin')).toHaveLength(1)
    }
    finally {
      await loaded.close()
    }
  })

  it('sweeps restored .map files from Nitro public output during compiled without touching JS assets', async () => {
    const tmp = createTempProject('sweep-maps')
    const publicDir = join(tmp, '.output/public')
    const nuxtAssetsDir = join(publicDir, '_nuxt')
    mkdirSync(nuxtAssetsDir, { recursive: true })
    writeFileSync(join(nuxtAssetsDir, 'app.js'), 'console.log(1)\n')
    writeFileSync(join(nuxtAssetsDir, 'app.js.map'), '{"version":3}\n')

    vi.stubEnv('NODE_ENV', 'production')
    vi.stubEnv('SENTRY_RELEASE', 'abc123')
    vi.stubEnv('SENTRY_AUTH_TOKEN', '')

    const loaded = await loadConfiguredNuxt({
      cwd: tmp,
      sourcemapClient: 'hidden',
    })
    try {
      const compiledHooks: Array<() => Promise<void> | void> = []
      await (loaded.nuxt.hooks.callHook as (name: string, ...args: unknown[]) => Promise<void>)('nitro:init', {
        options: {
          imports: false,
          output: { publicDir },
          tasks: {},
        },
        hooks: {
          hook(name: string, cb: () => Promise<void> | void) {
            if (name === 'compiled')
              compiledHooks.push(cb)
          },
        },
      })

      expect(compiledHooks.length).toBeGreaterThan(0)
      for (const fn of compiledHooks)
        await fn()
      expect(readdirSync(nuxtAssetsDir)).toEqual(['app.js'])
    }
    finally {
      await loaded.close()
    }
  })

  it('preserves public .map files in Nitro output when sourcemap.client is explicitly true without upload', async () => {
    const tmp = createTempProject('keep-public-maps')
    const publicDir = join(tmp, '.output/public')
    const nuxtAssetsDir = join(publicDir, '_nuxt')
    mkdirSync(nuxtAssetsDir, { recursive: true })
    writeFileSync(join(nuxtAssetsDir, 'app.js'), 'console.log(1)\n')
    writeFileSync(join(nuxtAssetsDir, 'app.js.map'), '{"version":3}\n')

    vi.stubEnv('NODE_ENV', 'production')
    vi.stubEnv('SENTRY_RELEASE', '')
    vi.stubEnv('GITHUB_SHA', '')
    vi.stubEnv('VERCEL_GIT_COMMIT_SHA', '')
    vi.stubEnv('SENTRY_AUTH_TOKEN', '')

    const loaded = await loadConfiguredNuxt({
      cwd: tmp,
      sourcemapClient: true,
    })
    try {
      const compiledHooks: Array<() => Promise<void> | void> = []
      await (loaded.nuxt.hooks.callHook as (name: string, ...args: unknown[]) => Promise<void>)('nitro:init', {
        options: {
          imports: false,
          output: { publicDir },
          tasks: {},
        },
        hooks: {
          hook(name: string, cb: () => Promise<void> | void) {
            if (name === 'compiled')
              compiledHooks.push(cb)
          },
        },
      })

      for (const fn of compiledHooks)
        await fn()
      expect(readdirSync(nuxtAssetsDir).sort()).toEqual(['app.js', 'app.js.map'])
    }
    finally {
      await loaded.close()
    }
  })

  it('forwards org, project, authToken, and dot-dir sourcemaps options to @sentry/nuxt/module before its setup runs', async () => {
    const tmp = createTempProject('deps-maps')

    vi.stubEnv('NODE_ENV', 'production')
    vi.stubEnv('SENTRY_RELEASE', 'deadbeef00000000000000000000000000000003')
    vi.stubEnv('SENTRY_AUTH_TOKEN', 'sntrys_dep_token')

    let receivedSdkOptions: Record<string, unknown> | undefined
    const sdk = defineNuxtModule<Record<string, unknown>>({
      meta: { name: '@sentry/nuxt/module', configKey: 'sentry' },
      setup(options) {
        receivedSdkOptions = options
      },
    })

    const nuxt = await loadNuxt({
      cwd: tmp,
      dev: false,
      dotenv: false,
      overrides: {
        modules: [sdk, NuxtSentry],
        nuxtSentry: {
          dsn: 'https://test@example.test/1',
          org: 'harlan-zw',
          project: 'forwarded-site',
        },
      } as NuxtConfig,
    })
    await nuxt.close()

    expect(receivedSdkOptions).toMatchObject({
      org: 'harlan-zw',
      project: 'forwarded-site',
      authToken: 'sntrys_dep_token',
      telemetry: false,
      release: {
        name: 'deadbeef00000000000000000000000000000003',
        inject: false,
      },
      sourcemaps: {
        disable: false,
      },
    })
    const deleteGlobs = (receivedSdkOptions?.sourcemaps as { filesToDeleteAfterUpload?: string[] })?.filesToDeleteAfterUpload ?? []
    expect(deleteGlobs.some(glob => glob.includes('.output/public/**/*.map'))).toBe(true)
    expect(deleteGlobs.some(glob => glob.includes('dist/client/**/*.map'))).toBe(true)
  })
})
