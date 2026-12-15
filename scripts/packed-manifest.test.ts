import assert from 'node:assert/strict'
import { test } from 'node:test'
import { findUnresolvedSpecifiers } from './packed-manifest.ts'

// `npm publish` from a package directory ships `catalog:` as is, and consumers
// then fail to resolve the package. Only `pnpm pack` rewrites these protocols.
test('reports catalog: and workspace: specifiers in every dependency field', () => {
  const manifest = {
    name: '@harlan-zw/nuxt-lab',
    dependencies: { '@nuxt/kit': 'catalog:', 'pathe': '^2.0.3' },
    devDependencies: { vitest: 'catalog:vitest' },
    peerDependencies: { '@harlan-zw/jev': 'workspace:^' },
    optionalDependencies: { h3: 'workspace:*' },
  }
  assert.deepEqual(findUnresolvedSpecifiers(manifest), [
    '@harlan-zw/nuxt-lab: dependencies.@nuxt/kit is "catalog:"',
    '@harlan-zw/nuxt-lab: devDependencies.vitest is "catalog:vitest"',
    '@harlan-zw/nuxt-lab: peerDependencies.@harlan-zw/jev is "workspace:^"',
    '@harlan-zw/nuxt-lab: optionalDependencies.h3 is "workspace:*"',
  ])
})

test('accepts a manifest with concrete ranges', () => {
  assert.deepEqual(findUnresolvedSpecifiers({
    name: '@harlan-zw/nuxt-lab',
    dependencies: { '@nuxt/kit': '^4.6.4', 'h3': '2.0.8' },
    peerDependencies: { nuxt: '^4.6.0 || ^5.0.0' },
  }), [])
})
