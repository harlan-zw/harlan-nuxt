import type { NuxtConfig } from '@nuxt/schema'
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { defineNuxtModule, loadNuxt } from '@nuxt/kit'
import { expect, it, vi } from 'vitest'
import NuxtSentry from '../src/module'

const packageRoot = fileURLToPath(new URL('..', import.meta.url))
const build = promisify(execFile)

async function buildRelease(root: string, release: string, source: 'env' | 'config' = 'env') {
  // Use the same paths in separate build processes, as on clean deploy runners.
  await rm(join(root, '.nuxt'), { recursive: true, force: true })
  await rm(join(root, '.output'), { recursive: true, force: true })
  await build(process.execPath, [
    '--input-type=module',
    '--eval',
    `
    import { buildNuxt, loadNuxt } from '@nuxt/kit'
    const [cwd, module, configuredRelease] = process.argv.slice(1)
    const nuxt = await loadNuxt({
      cwd,
      dev: false,
      dotenv: false,
      overrides: {
        buildId: 'release-build-fixture',
        // Packing can recreate the package types while this fixture builds.
        vite: { tsconfig: cwd + '/.nuxt/tsconfig.app.json' },
        modules: ['@sentry/nuxt/module', [module, {
          dsn: 'https://test@example.test/1',
          project: 'fixture',
          gate: configuredRelease ? 'always' : 'release',
        }]],
        sentry: {
          sentryUrl: 'http://127.0.0.1:9',
          telemetry: false,
          release: { create: false, finalize: false, ...(configuredRelease && { name: configuredRelease }) },
          sourcemaps: { disable: 'disable-upload' },
        },
        nitro: { prerender: { routes: ['/'] } },
      },
    })
    try {
      await buildNuxt(nuxt)
    }
    finally {
      await nuxt.close()
    }
  `,
    root,
    join(packageRoot, 'src/module.ts'),
    source === 'config'
      ? release
      : '',
  ], {
    cwd: packageRoot,
    timeout: 40_000,
    env: {
      ...process.env,
      NODE_ENV: 'production',
      SENTRY_RELEASE: source === 'env'
        ? release
        : '',
      GITHUB_SHA: '',
      VERCEL_GIT_COMMIT_SHA: '',
      SENTRY_AUTH_TOKEN: '',
    },
  })

  const publicDir = join(root, '.output/public')
  const chunks = (await readdir(join(publicDir, '_nuxt'))).filter(path => path.endsWith('.js')).sort()
  const html = await readFile(join(publicDir, 'index.html'), 'utf8')
  const renderedRelease = html.match(/\brelease:\s*"([^"]+)"/)?.[1]
  return { chunks, renderedRelease }
}

async function withReleaseFixture(test: (root: string) => Promise<void>) {
  const root = await mkdtemp(join(packageRoot, '.release-build-'))
  try {
    await mkdir(join(root, 'app'))
    await writeFile(join(root, 'app/app.vue'), '<template>\n  <h1>Release fixture</h1>\n</template>\n')
    // Enable the SDK build plugin. The shared module initializes browser reporting.
    await writeFile(join(root, 'sentry.client.config.ts'), 'export {}\n')

    await test(root)
  }
  finally {
    await rm(root, { recursive: true })
  }
}

it('keeps JavaScript URLs stable when the module is registered by source path', async () => {
  await withReleaseFixture(async (root) => {
    const first = await buildRelease(root, 'a'.repeat(40))
    const second = await buildRelease(root, 'b'.repeat(40))

    expect([first.renderedRelease, second.renderedRelease]).toEqual([
      'a'.repeat(40),
      'b'.repeat(40),
    ])
    expect(first.chunks.length).toBeGreaterThan(0)
    expect(second.chunks).toEqual(first.chunks)
  })
}, 90_000)

it('renders a release set only in Sentry config when the reporting gate allows it', async () => {
  await withReleaseFixture(async (root) => {
    const build = await buildRelease(root, 'web-42', 'config')

    expect(build.renderedRelease).toBe('web-42')
  })
}, 45_000)

it('preserves release injection for a standalone Sentry client', async () => {
  const root = await mkdtemp(join(packageRoot, '.release-build-'))
  const configureSdk = vi.fn()
  const sdk = defineNuxtModule<{ release?: { inject?: boolean } }>({
    meta: { name: '@sentry/nuxt/module', configKey: 'sentry' },
    setup(options) {
      configureSdk(options.release?.inject ?? true)
    },
  })
  try {
    const nuxt = await loadNuxt({
      cwd: root,
      dev: false,
      overrides: {
        modules: [sdk, NuxtSentry],
      },
    })
    await nuxt.close()
    expect(configureSdk).toHaveBeenCalledWith(true)
  }
  finally {
    await rm(root, { recursive: true })
  }
})

it.each([
  {
    description: 'preserves SDK release injection when the managed reporter is gated off',
    deployRelease: '',
    sdkName: 'manual-42',
    expected: { name: 'manual-42', inject: true },
  },
  {
    description: 'preserves SDK release injection when the SDK loads after a gated-off reporter',
    deployRelease: '',
    sdkName: 'manual-42',
    sdkLast: true,
    expected: { name: 'manual-42', inject: true },
  },
  {
    description: 'preserves the SDK injection default when the reporter has no release and loads first',
    deployRelease: '',
    sdkName: undefined,
    sdkLast: true,
    expected: { name: undefined, inject: true, create: false },
  },
  {
    description: 'disables unnamed release creation when the SDK loads first',
    deployRelease: '',
    sdkName: undefined,
    expected: { name: undefined, inject: true, create: false },
  },
  {
    description: 'uses the configured DSN when the inline DSN is undefined',
    deployRelease: 'deploy-42',
    sdkName: 'manual-42',
    inline: { dsn: undefined },
    expected: { name: 'manual-42', inject: false },
  },
  {
    description: 'uses the deploy release when the SDK name is empty',
    deployRelease: 'deploy-42',
    sdkName: '',
    expected: { name: 'deploy-42', inject: false },
  },
  {
    description: 'uses the deploy release when the inline SDK name is empty',
    deployRelease: 'deploy-42',
    sdkName: '',
    sdkInline: true,
    sdkRootName: 'root-42',
    expected: { name: 'deploy-42', inject: false },
  },
  {
    description: 'normalizes a frozen inline release without changing it',
    deployRelease: 'deploy-42',
    sdkName: '',
    sdkInline: true,
    sdkFrozen: true,
    expected: { name: 'deploy-42', inject: false },
  },
  {
    description: 'uses a valid inline SDK name before the root SDK name',
    deployRelease: 'deploy-42',
    sdkName: 'inline-42',
    sdkInline: true,
    sdkRootName: 'root-42',
    expected: { name: 'inline-42', inject: false },
  },
  {
    description: 'uses the deploy release when the SDK name is null',
    deployRelease: 'deploy-42',
    sdkName: null,
    expected: { name: 'deploy-42', inject: false },
  },
  {
    description: 'skips blank deploy variables when a fallback identifies the deploy',
    deployRelease: ' ',
    githubSha: 'deploy-42',
    sdkName: undefined,
    expected: { name: 'deploy-42', inject: false },
  },
])('$description', async ({ deployRelease, githubSha, sdkFrozen, sdkInline, sdkName, sdkRootName, expected, inline, sdkLast }) => {
  const root = await mkdtemp(join(packageRoot, '.release-build-'))
  const configureSdk = vi.fn()
  const sdk = defineNuxtModule<{ release?: { name?: string, inject?: boolean, create?: boolean } }>({
    meta: { name: '@sentry/nuxt/module', configKey: 'sentry' },
    setup(options) {
      configureSdk({ name: options.release?.name, inject: options.release?.inject ?? true, create: options.release?.create ?? true })
    },
  })
  try {
    vi.stubEnv('NODE_ENV', 'production')
    vi.stubEnv('SENTRY_RELEASE', deployRelease)
    vi.stubEnv('GITHUB_SHA', githubSha ?? '')
    vi.stubEnv('VERCEL_GIT_COMMIT_SHA', '')
    const module: [string, typeof inline] = [
      join(packageRoot, 'src/module.ts'),
      inline,
    ]
    const inlineSdkRelease = sdkFrozen
      ? Object.freeze({ name: sdkName })
      : { name: sdkName }
    const sdkEntry: NonNullable<NuxtConfig['modules']>[number] = sdkInline
      ? [
          sdk,
          { release: inlineSdkRelease },
        ]
      : sdk
    const modules: NuxtConfig['modules'] = sdkLast
      ? [module, sdkEntry]
      : [sdkEntry, module]
    const overrides = {
      modules,
      nuxtSentry: { dsn: 'https://test@example.test/1', sourceMaps: false },
      sentry: {
        release: {
          name: sdkInline ? sdkRootName : sdkName,
        },
      },
    }
    const nuxt = await loadNuxt({ cwd: root, dev: false, overrides })
    await nuxt.close()

    expect(configureSdk).toHaveBeenCalledWith(expect.objectContaining(expected))
    if (sdkFrozen)
      expect(inlineSdkRelease.name).toBe(sdkName)
    if (!expected.inject) {
      expect(nuxt.options.runtimeConfig.public.nuxtSentry).toMatchObject({
        target: { _tag: 'enabled', release: expected.name },
      })
    }
  }
  finally {
    vi.unstubAllEnvs()
    await rm(root, { recursive: true })
  }
})
