/// <reference types="@cloudflare/workers-types" />

import process from 'node:process'
import { readFlag } from '../src/bindings'

interface Environment {
  DB: D1Database
  CONTAINER?: Fetcher
  DIGEST_ENABLED?: string
  SWEEP_ENABLED: '1'
  JSON_FLAG: boolean
}

/** Applications often allow unknown bindings beside the names that they declare. */
type OpenEnvironment = Environment & Record<string, unknown>

export function readWorkerFlags(env: Environment, maybeEnv: Environment | undefined): boolean[] {
  return [
    readFlag(env, 'DIGEST_ENABLED', { default: true }),
    readFlag(env, 'SWEEP_ENABLED', { default: false }),
    readFlag(env, 'JSON_FLAG', { default: false }),
    readFlag(process.env, 'DIGEST_ENABLED', { default: false }),
    // @ts-expect-error A caller must state the default.
    readFlag(env, 'DIGEST_ENABLED'),
    // @ts-expect-error An empty options object states no default.
    readFlag(env, 'DIGEST_ENABLED', {}),
    // @ts-expect-error The environment has no such variable.
    readFlag(env, 'DIGST_ENABLED', { default: true }),
    // @ts-expect-error A binding is not a flag.
    readFlag(env, 'DB', { default: true }),
    // @ts-expect-error An optional binding is not a flag.
    readFlag(env, 'CONTAINER', { default: true }),
    // @ts-expect-error A caller must decide what a missing environment means.
    readFlag(maybeEnv, 'DIGEST_ENABLED', { default: true }),
  ]
}

export function readOpenWorkerFlags(env: OpenEnvironment): boolean[] {
  return [
    readFlag(env, 'DIGEST_ENABLED', { default: true }),
    // @ts-expect-error The index signature must not hide a misspelt name.
    readFlag(env, 'DIGST_ENABLED', { default: true }),
    // @ts-expect-error A binding is not a flag.
    readFlag(env, 'DB', { default: true }),
  ]
}
