import type { InfraTransientReason } from '../src/d1'
import type { ModuleOptions } from '../src/module'
import { classifyInfraFailure } from '../src/d1'

export function anAppReasonIsPartOfTheUnion(error: unknown): InfraTransientReason | 'r2-commit-ceiling' | null {
  const failure = classifyInfraFailure(error, {
    'r2-commit-ceiling': ['per-table R2 commit ceiling'],
  })
  if (failure._tag === 'Ordinary')
    return null
  // @ts-expect-error The app reason needs its own answer.
  const builtIn: InfraTransientReason = failure.reason
  return builtIn ?? failure.reason
}

export function withoutExtraSignalsOnlyBuiltInReasonsExist(error: unknown): InfraTransientReason | null {
  const failure = classifyInfraFailure(error)
  return failure._tag === 'Transient'
    ? failure.reason
    : null
}

export const options: ModuleOptions = {
  infraTransient503: {
    extraSignals: {
      // @ts-expect-error Runtime config cannot carry a RegExp.
      'kv-unavailable': [/KV/],
    },
  },
}
