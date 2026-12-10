import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { parse } from 'yaml'

// A tag the workflow listens for but never publishes passes CI and ships
// nothing, so `pnpm release` reports success for a version npm never gets.
test('every release tag trigger has a publish step for its package', () => {
  const workflow = parse(readFileSync(new URL('../.github/workflows/release.yml', import.meta.url), 'utf8'))
  const packages = workflow.on.push.tags.filter(tag => tag.endsWith('-v*')).map(tag => tag.slice(0, -3))
  const steps = workflow.jobs.publish.steps
  const missing = packages.filter(name => !steps.some(step =>
    step.if === `startsWith(github.ref_name, '${name}-v')`
    && typeof step.run === 'string'
    && step.run.includes(`npm publish packages/${name}/.pack/`),
  ))
  assert.deepEqual(missing, [])
})
