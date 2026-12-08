import process from 'node:process'
import { describe, expect, it } from 'vitest'
import { defineHttpCheck, defineReportCheck, runCheckCommand, runExternalChecks } from '../src/runtime/external'
import { runChecks } from '../src/runtime/server'

describe('external checks', () => {
  it('validates a server timestamp after receiving the response', async () => {
    const identity = { site: 'example.com', environment: 'production', deployment: 'v1' }
    const report = await runChecks([
      {
        id: 'db',
        run: () => ({ _tag: 'Pass', evidence: {} }),
      },
    ], {
      identity,
      now: new Date('2026-09-15T00:00:01Z'),
    })
    const request = async (_url: unknown, init?: RequestInit) => {
      expect(init).toMatchObject({
        redirect: 'error',
        headers: { Authorization: 'Bearer secret' },
      })
      return new Response(JSON.stringify(report))
    }
    const check = defineReportCheck({
      id: 'site.report',
      url: 'https://example.com/check',
      tokenEnv: 'TOKEN',
      deploymentEnv: 'DEPLOY',
      ...identity,
      required: ['db'],
      maxAgeMs: 5000,
    }, {
      request: request as typeof fetch,
      clock: () => new Date('2026-09-15T00:00:02Z'),
    })
    const result = await runExternalChecks([check], {
      required: ['site.report'],
    }, {
      env: { TOKEN: 'secret', DEPLOY: 'v1' },
      now: new Date('2026-09-15T00:00:00Z'),
    })
    expect(result.report.coverage).toBe('complete')
    expect(result.exitCode).toBe(0)
  })
  it('rejects oversized responses and missing required checks', async () => {
    const check = defineHttpCheck({ id: 'home', url: 'https://example.com', maxBytes: 4 }, {
      request: (async () => new Response('too large')) as typeof fetch,
    })
    const result = await runExternalChecks([check], {
      required: ['home', 'missing'],
    })
    expect(result.report.results.map(row => row.result._tag)).toEqual(['Unavailable', 'Unavailable'])
    expect(result.exitCode).toBe(2)
  })
})

it('records a recovered HTTP failure after one retry', async () => {
  let attempts = 0
  const check = defineHttpCheck({ id: 'home', url: 'https://example.com', attempts: 2 }, {
    request: (async () => new Response('ok', {
      status: ++attempts === 1
        ? 503
        : 200,
    })) as typeof fetch,
  })
  const { report } = await runExternalChecks([check], {
    required: ['home'],
  })
  expect(report.results[0]?.result).toEqual({
    _tag: 'Pass',
    evidence: { status: 200, firstFailure: 'HTTP 503' },
  })
  expect(attempts).toBe(2)
})

it('preserves UTF-8 across subprocess output chunks', async () => {
  const controller = new AbortController()
  const result = await runCheckCommand({
    rootDir: process.cwd(),
    env: process.env,
    signal: controller.signal,
  }, process.execPath, [
    '-e',
    'const bytes=Buffer.from(\'😀\');process.stdout.write(bytes.subarray(0,2));setTimeout(()=>process.stdout.write(bytes.subarray(2)),20)',
  ])
  expect(result).toEqual({ _tag: 'Ok', stdout: '😀', stderr: '' })
})

it('carries prompt items without changing failed checks or executing their text', async () => {
  const prompts = [
    { id: 'feedback', prompt: 'Review customer feedback. Suggest one action per problem.' },
  ]
  const { report, exitCode } = await runExternalChecks([
    {
      id: 'home',
      run: () => ({ _tag: 'Fail', reason: 'Homepage failed.', evidence: {} }),
    },
  ], {
    required: ['home'],
    prompts,
  })
  expect(report.prompts).toEqual(prompts)
  expect(report.results[0]?.result._tag).toBe('Fail')
  expect(report.severity).toBe('fail')
  expect(exitCode).toBe(1)
})

it.each([
  [
    { id: '', prompt: 'Review feedback.' },
  ],
  [
    { id: 'feedback', prompt: ' ' },
  ],
  [
    { id: 'feedback', prompt: 'One' },
    { id: 'feedback', prompt: 'Two' },
  ],
])('rejects invalid prompt items before collecting evidence: %j', async (...prompts) => {
  let collected = false
  await expect(runExternalChecks([
    {
      id: 'home',
      run: () => {
        collected = true
        return { _tag: 'Pass', evidence: {} }
      },
    },
  ], {
    required: ['home'],
    prompts,
  })).rejects.toThrow(/Prompt/)
  expect(collected).toBe(false)
})
