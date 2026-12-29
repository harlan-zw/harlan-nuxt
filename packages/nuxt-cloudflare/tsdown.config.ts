import { builder } from '@nuxt/module-builder/tsdown'
import { defineConfig } from 'tsdown'

export default defineConfig({
  plugins: [
    builder({
      entries: [
        './src/checks',
        './src/bindings',
        './src/cache',
        './src/containers',
        './src/d1',
        './src/d1-stats',
        './src/drizzle',
        './src/deploy',
        './src/egress',
        './src/public-url',
        './src/storage',
        './src/tail',
        './src/wrangler',
        './src/cli/index',
      ],
    }),
  ],
})
