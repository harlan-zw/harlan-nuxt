import { cp, mkdtemp, rm, symlink, unlink, writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadNuxt } from '@nuxt/kit'
import { describe, expect, it, vi } from 'vitest'

const fixtureDir = fileURLToPath(new URL('./fixtures/basic', import.meta.url))

describe('development watcher reloads', () => {
  it('reloads Nitro only when discovered checks or validation state change', async () => {
    const rootDir = await mkdtemp(fileURLToPath(new URL('./fixtures/.watch-', import.meta.url)))
    let nuxt: Awaited<ReturnType<typeof loadNuxt>> | undefined
    try {
      await cp(fixtureDir, rootDir, {
        recursive: true,
        filter: path => !['node_modules', '.nuxt', '.output'].includes(basename(path)),
      })
      await symlink(join(fixtureDir, 'node_modules'), join(rootDir, 'node_modules'), 'dir')

      const onReload = vi.fn()
      nuxt = await loadNuxt({
        cwd: rootDir,
        dev: true,
        overrides: {
          hooks: {
            'nitro:init': (nitro: { hooks: { hook: (name: 'rollup:reload', fn: () => void) => void } }) => {
              nitro.hooks.hook('rollup:reload', onReload)
            },
          },
        },
      })

      const virtualChecks = nuxt.options.nitro.virtual?.['#checkin/checks']
      if (typeof virtualChecks !== 'function')
        throw new TypeError('Expected #checkin/checks server template generator.')
      const getContents = virtualChecks as () => Promise<string>
      await getContents()

      const addedFile = join(rootDir, 'server/checks/watch.ts')
      const helperFile = join(rootDir, 'server/checks/_helper.ts')
      const validSource = `import { defineCheck } from '@harlan-zw/nuxt-checkin/server'
export default defineCheck({ id: 'watch.added', run: () => ({ _tag: 'Pass', evidence: {} }) })
`

      // Adding a check triggers one Nitro reload.
      await writeFile(addedFile, validSource)
      await nuxt.callHook('builder:watch', 'add', addedFile)
      expect(onReload).toHaveBeenCalledTimes(1)

      // Repeating writes before or after Nitro finishes building must not abort the reload.
      await writeFile(addedFile, validSource)
      await nuxt.callHook('builder:watch', 'change', addedFile)
      expect(onReload).toHaveBeenCalledTimes(1)

      await getContents()
      await nuxt.callHook('builder:watch', 'change', addedFile)
      expect(onReload).toHaveBeenCalledTimes(1)

      // Ignored files in the checks directory do not reload Nitro.
      await writeFile(helperFile, 'export const value = 1\n')
      await nuxt.callHook('builder:watch', 'add', helperFile)
      expect(onReload).toHaveBeenCalledTimes(1)

      // An invalid check file reloads Nitro to report the error, and fixing it reloads again.
      await writeFile(addedFile, 'export default {}\n')
      await nuxt.callHook('builder:watch', 'change', addedFile)
      expect(onReload).toHaveBeenCalledTimes(2)

      await writeFile(addedFile, validSource)
      await nuxt.callHook('builder:watch', 'change', addedFile)
      expect(onReload).toHaveBeenCalledTimes(3)

      // Removing a check triggers one Nitro reload.
      await unlink(addedFile)
      await nuxt.callHook('builder:watch', 'unlink', addedFile)
      expect(onReload).toHaveBeenCalledTimes(4)
    }
    finally {
      await nuxt?.close()
      await rm(rootDir, { recursive: true, force: true })
    }
  }, 30_000)
})
