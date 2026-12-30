import { describe, expect, it } from 'vitest'
import { readFlag } from '../src/bindings'

interface Environment {
  DIGEST_ENABLED?: string | number | boolean
}

function read(value: Environment['DIGEST_ENABLED'], fallback: boolean) {
  return readFlag<Environment>({ DIGEST_ENABLED: value }, 'DIGEST_ENABLED', { default: fallback })
}

describe('readFlag', () => {
  it.each([
    'false',
    '0',
    'no',
    'off',
    'FALSE',
    ' off ',
    false,
    0,
  ])('turns off a flag that is on by default: %j', (value) => {
    expect(read(value, true)).toBe(false)
  })

  it.each([
    'true',
    '1',
    'yes',
    'on',
    'True',
    ' on ',
    true,
    1,
  ])('turns on a flag that is off by default: %j', (value) => {
    expect(read(value, false)).toBe(true)
  })

  it.each([true, false])('gives the default %j when the variable is missing or empty', (fallback) => {
    expect(readFlag<Environment>({}, 'DIGEST_ENABLED', { default: fallback })).toBe(fallback)
    expect(read('', fallback)).toBe(fallback)
  })

  it.each(['disabled', '2', ' ', 'null', 2])('refuses a value that is not a flag: %j', (value) => {
    expect(() => read(value, true)).toThrow('DIGEST_ENABLED')
    expect(() => read(value, false)).toThrow('DIGEST_ENABLED')
  })

  it('keeps the refused value out of the error', () => {
    expect(() => read('sk_live_secret', false)).toThrow(expect.objectContaining({
      message: expect.not.stringContaining('sk_live_secret'),
    }))
  })
})
