import { stableStringify } from './internal'

export function buildJobPayload<const Name extends string, Payload extends object>(
  name: Name,
  payload: Payload,
): { _task: Name } & Payload {
  return { _task: name, ...payload }
}

/** The rest of an `invalid-payload` message for a schema that {@link isStorableOutput} refuses. */
export const UNSTORABLE_OUTPUT = 'its `input` changes its own output. A message carries the parsed payload, and the consumer parses it again. Move the transform into the handler.'

/**
 * A message carries schema output, and the consumer parses it again. So the
 * output must parse to itself, or a transform fails there or applies twice.
 */
export function isStorableOutput(
  output: unknown,
  parse: (value: unknown) => { success: true, data: unknown } | { success: false, error: unknown },
  encoding: 'json' | 'v8' = 'json',
): boolean {
  const encode = (value: unknown): unknown => encoding === 'json'
    ? JSON.parse(JSON.stringify(value))
    : value
  const stored = encode(output)
  const again = parse(stored)
  return again.success && stableStringify(encode(again.data)) === stableStringify(stored)
}
