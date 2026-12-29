/** The words that Nuxt 5 accepts for a boolean runtime config value. */
const FLAG_BY_WORD: ReadonlyMap<string, boolean> = new Map([
  ['true', true],
  ['false', false],
  ['1', true],
  ['0', false],
  ['yes', true],
  ['no', false],
  ['on', true],
  ['off', false],
])

/** The variables of an environment that can hold a flag. Bindings and unknown names are left out. */
export type FlagName<Environment extends object> = string & keyof {
  [Name in keyof Environment as NonNullable<Environment[Name]> extends string | number | boolean
    ? Name
    : never]: true
}

export interface ReadFlagOptions {
  /** The answer when the variable is missing or empty. */
  readonly default: boolean
}

/**
 * Reads an on or off switch from Worker variables or `process.env`.
 *
 * Throws on any other text. A comparison such as `env.X !== '0'` reads `false`
 * as on, and nobody sees it.
 */
export function readFlag<Environment extends object>(
  env: Environment,
  name: FlagName<Environment>,
  options: ReadFlagOptions,
): boolean {
  const value = (env as Readonly<Record<string, unknown>>)[name]
  if (value === undefined || value === null || value === '')
    return options.default
  const flag = FLAG_BY_WORD.get(String(value).trim().toLowerCase())
  // The value stays out of the message, because a misplaced secret would reach the logs.
  if (flag === undefined)
    throw new TypeError(`[nuxt-cloudflare] Variable "${name}" is not a flag. Use true, false, 1, 0, yes, no, on or off.`)
  return flag
}
