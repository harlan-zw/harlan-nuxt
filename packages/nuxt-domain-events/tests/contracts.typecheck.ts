import type { DispatchReport, ListenerDefinition } from '../src/runtime/server/types'
import { defineListener } from '../src/runtime/server/definitions'

type AssertTrue<Value extends true> = Value
interface EventPayload { value: string }
type WrongPayloadListener = ListenerDefinition<'wrong', 'test:event', { wrong: number }>
type CorrectPayloadListener = ListenerDefinition<'correct', 'test:event', EventPayload>

defineListener({
  name: 'without-input',
  event: 'test:event',
  handle: (_payload: unknown) => {},
})

defineListener({
  name: 'undefined-input',
  event: 'test:event',
  input: undefined,
  handle: (_payload: unknown) => {},
})

// `effect` is optional, so a listener that declares only an execution still compiles.
defineListener({
  name: 'unclassified-isolate',
  event: 'test:event',
  execution: { _tag: 'sync', failure: 'isolate' },
  handle: (_payload: EventPayload) => {},
})

defineListener({
  name: 'durable-default-execution',
  event: 'test:event',
  effect: 'durable',
  handle: (_payload: EventPayload) => {},
})

defineListener({
  name: 'durable-propagate',
  event: 'test:event',
  effect: 'durable',
  execution: { _tag: 'sync', failure: 'propagate' },
  handle: (_payload: EventPayload) => {},
})

defineListener({
  name: 'durable-queued',
  event: 'test:event',
  effect: 'durable',
  execution: { _tag: 'queued', queue: 'maintenance', publication: 'immediate' },
  idempotency: {
    key: (payload: EventPayload) => payload.value,
  },
  failed: (payload: EventPayload, _context, _error) => void payload.value,
  handle: (_payload: EventPayload) => {},
})

// @ts-expect-error a durable effect must fail its producer or be queued
defineListener({
  name: 'durable-isolate',
  event: 'test:event',
  effect: 'durable',
  execution: { _tag: 'sync', failure: 'isolate' },
  handle: (_payload: EventPayload) => {},
})

// @ts-expect-error deferred work has no retry and no way to fail its producer
defineListener({
  name: 'durable-deferred',
  event: 'test:event',
  effect: 'durable',
  execution: { _tag: 'deferred', failure: 'isolate' },
  handle: (_payload: EventPayload) => {},
})

defineListener({
  name: 'best-effort',
  event: 'test:event',
  effect: 'best-effort',
  recovery: 'The daily reconcile task writes the row again.',
  execution: { _tag: 'deferred', failure: 'isolate' },
  handle: (_payload: EventPayload) => {},
})

// @ts-expect-error a best-effort listener says what repairs a lost run
defineListener({
  name: 'best-effort-without-recovery',
  event: 'test:event',
  effect: 'best-effort',
  execution: { _tag: 'sync', failure: 'isolate' },
  handle: (_payload: EventPayload) => {},
})

// @ts-expect-error an omitted execution propagates, which is not best-effort
defineListener({
  name: 'best-effort-default-execution',
  event: 'test:event',
  effect: 'best-effort',
  recovery: 'The daily reconcile task writes the row again.',
  handle: (_payload: EventPayload) => {},
})

// @ts-expect-error the producer reads what a collector adds, so a collector runs first
defineListener({
  name: 'collector-deferred',
  event: 'test:event',
  effect: 'collector',
  execution: { _tag: 'deferred', failure: 'isolate' },
  handle: (_payload: EventPayload) => {},
})

defineListener({
  name: 'telemetry',
  event: 'test:event',
  effect: 'telemetry',
  execution: { _tag: 'sync', failure: 'isolate' },
  handle: (_payload: EventPayload) => {},
})

export function readsLikeCurrentCallers(report: DispatchReport): string[] {
  const warnings: string[] = []
  for (const listener of report.isolatedFailures)
    warnings.push(listener)
  if (report.isolatedFailures.includes('listener') || report.isolatedFailures.length > 0)
    warnings.push(...report.isolatedFailures.map(listener => listener.toUpperCase()))
  return warnings
}

export function namesFirstFailure(report: DispatchReport): string | null {
  switch (report._tag) {
    case 'dispatched':
      return null
    case 'dispatched-with-failures': {
      const [first] = report.isolatedFailures
      return first
    }
  }
}

export function treatsEveryReportAsClean(report: DispatchReport): 'dispatched' {
  // @ts-expect-error a report with isolated failures is its own variant
  return report._tag
}

type CorrectPayloadMatchesEvent = AssertTrue<CorrectPayloadListener extends ListenerDefinition<string, 'test:event', EventPayload, any> ? true : false>
// @ts-expect-error generated registry assertions reject a listener payload unrelated to its event contract
type WrongPayloadMatchesEvent = AssertTrue<WrongPayloadListener extends ListenerDefinition<string, 'test:event', EventPayload, any> ? true : false>

export type { CorrectPayloadMatchesEvent, WrongPayloadMatchesEvent }
