import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync } from 'node:fs'
import { resolve } from 'node:path'
import process from 'node:process'

const DEPENDENCY_FIELDS = ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'] as const
const UNRESOLVED_PROTOCOLS = ['catalog:', 'workspace:']

type Manifest = { name?: string } & Partial<Record<typeof DEPENDENCY_FIELDS[number], Record<string, string>>>

export function findUnresolvedSpecifiers(manifest: Manifest): string[] {
  return DEPENDENCY_FIELDS.flatMap(field => Object.entries(manifest[field] ?? {})
    .filter(([, spec]) => UNRESOLVED_PROTOCOLS.some(protocol => spec.startsWith(protocol)))
    .map(([name, spec]) => `${manifest.name}: ${field}.${name} is "${spec}"`))
}

function packedTarballs(root: string): string[] {
  const packages = resolve(root, 'packages')
  return readdirSync(packages).flatMap((name) => {
    const pack = resolve(packages, name, '.pack')
    return existsSync(pack)
      ? readdirSync(pack).filter(file => file.endsWith('.tgz')).map(file => resolve(pack, file))
      : []
  })
}

function readPackedManifest(tarball: string): Manifest {
  return JSON.parse(execFileSync('tar', ['-xOf', tarball, 'package/package.json'], { encoding: 'utf8' }))
}

// Usage: node scripts/packed-manifest.ts [tarball...]
// Without arguments, it checks every packages/*/.pack/*.tgz that `pnpm test:pack` wrote.
if (import.meta.main) {
  const tarballs = process.argv.length > 2
    ? process.argv.slice(2)
    : packedTarballs(resolve(import.meta.dirname, '..'))
  if (!tarballs.length) {
    console.error('No packed tarballs found. Run `pnpm test:pack` first.')
    process.exit(1)
  }
  const problems = tarballs.flatMap(tarball => findUnresolvedSpecifiers(readPackedManifest(tarball)))
  if (problems.length) {
    console.error('Packed manifests contain unresolved specifiers. Pack with `pnpm pack`, never `npm publish` from a package directory:')
    for (const problem of problems)
      console.error(`  ${problem}`)
    process.exit(1)
  }
  console.log(`Checked ${tarballs.length} packed manifests: no catalog: or workspace: specifiers.`)
}
