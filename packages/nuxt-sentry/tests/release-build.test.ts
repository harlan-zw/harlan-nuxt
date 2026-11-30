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

async function buildRelease(root: string, release: string) {
  // Use the same paths in separate build processes, as on clean deploy runners.
  await rm(join(root, '.nuxt'), { recursive: true, force: true })
  await rm(join(root, '.output'), { recursive: true, force: true })
  await build(process.execPath, ['--input-type=module', '--eval', `
    import { buildNuxt, loadNuxt } from '@nuxt/kit'
    const [cwd, module] = process.argv.slice(1)
    const nuxt = await loadNuxt({
      cwd,
      dev: false,
      dotenv: false,
      overrides: {
        buildId: 'release-build-fixture',
        // Packing can recreate the package types while this fixture builds.
        vite: { tsconfig: cwd + '/.nuxt/tsconfig.app.json' },
        modules: ['@sentry/nuxt/module', module],
        nuxtSentry: { dsn: 'https://test@example.test/1', project: 'fixture' },
        sentry: {
          sentryUrl: 'http://127.0.0.1:9',
          telemetry: false,
          release: { create: false, finalize: false },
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
  `, root, join(packageRoot, 'src/module.ts')], {
    cwd: packageRoot,
    env: { ...process.env, NODE_ENV: 'production', SENTRY_RELEASE: release, SENTRY_AUTH_TOKEN: '' },
  })

  const publicDir = join(root, '.output/public')
  const chunks = (await readdir(join(publicDir, '_nuxt'))).filter(path => path.endsWith('.js')).sort()
  const html = await readFile(join(publicDir, 'index.html'), 'utf8')
  const renderedRelease = html.match(/\brelease:\s*"([^"]+)"/)?.[1]
  return { chunks, renderedRelease }
}

it('keeps JavaScript URLs stable while the Nuxt payload tracks each release', async () => {
  const root = await mkdtemp(join(packageRoot, '.release-build-'))
  try {
    await mkdir(join(root, 'app'))
    await writeFile(join(root, 'app/app.vue'), '<template>\n  <h1>Release fixture</h1>\n</template>\n')
    // Enable the SDK build plugin. The shared module initializes browser reporting.
    await writeFile(join(root, 'sentry.client.config.ts'), 'export {}\n')

    const first = await buildRelease(root, 'a'.repeat(40))
    const second = await buildRelease(root, 'b'.repeat(40))

    expect([first.renderedRelease, second.renderedRelease]).toEqual(['a'.repeat(40), 'b'.repeat(40)])
    expect(first.chunks.length).toBeGreaterThan(0)
    expect(second.chunks).toEqual(first.chunks)
  }
  finally {
    await rm(root, { recursive: true })
  }
}, 90_000)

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
    const nuxt = await loadNuxt({ cwd: root, dev: false, overrides: { modules: [sdk, NuxtSentry] } })
    await nuxt.close()
    expect(configureSdk).toHaveBeenCalledWith(true)
  }
  finally {
    await rm(root, { recursive: true })
  }
})
