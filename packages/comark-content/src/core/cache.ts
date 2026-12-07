import type { MarkdownDocument } from 'comark'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import process from 'node:process'

export const CACHE_VERSION = 'comark-content:6:comark-0.10.0:rangi-2.2.0:github-aa-v1'

export interface CacheEntry {
  digest: string
  document: MarkdownDocument
}

export interface IngestionCache {
  version: string
  entries: Record<string, CacheEntry>
}

export async function readCache(path: string): Promise<IngestionCache> {
  const source = await readFile(path, 'utf8').catch(error => error.code === 'ENOENT'
    ? undefined
    : Promise.reject(error))
  if (!source)
    return { version: CACHE_VERSION, entries: {} }
  const parsed = JSON.parse(source) as IngestionCache
  return parsed.version === CACHE_VERSION
    ? parsed
    : { version: CACHE_VERSION, entries: {} }
}

export async function writeCache(path: string, cache: IngestionCache) {
  await mkdir(dirname(path), { recursive: true })
  const temporary = `${path}.${process.pid}.tmp`
  await writeFile(temporary, `${JSON.stringify(cache)}\n`)
  await rename(temporary, path)
}
