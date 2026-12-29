/// <reference types="@cloudflare/workers-types" />

import type { PublicFetchFailure, PublicUrl } from '../src/egress'
import { publicFetch, readCappedText } from '../src/egress'

declare const url: PublicUrl
declare const self: Fetcher
declare const rendered: Awaited<ReturnType<Fetcher['fetch']>>

export async function onlyTheParserMints(): Promise<void> {
  // @ts-expect-error A plain string did not pass the policy.
  await publicFetch('https://example.com/')
  // @ts-expect-error A URL is mutable, so it never counts as checked.
  await publicFetch(new URL('https://example.com/'))
  await publicFetch(url)
}

export async function aBodyNeverFollowsARedirect(): Promise<void> {
  // @ts-expect-error A POST must name `redirects: 'manual'`.
  await publicFetch(url, { method: 'POST', body: '{}' })
  // @ts-expect-error A GET has no body.
  await publicFetch(url, { body: '{}' })
  await publicFetch(url, { method: 'POST', body: '{}', redirects: 'manual' })
}

/** A Site verdict that forgets our own fault does not compile. */
export function siteVerdict(failure: PublicFetchFailure): 'unreachable' | 'refused' {
  // @ts-expect-error `OwnDeployment` has no answer here.
  const verdicts: Record<PublicFetchFailure['_tag'], 'unreachable' | 'refused'> = {
    RefusedUrl: 'refused',
    HostNotFound: 'unreachable',
    TooManyRedirects: 'unreachable',
    ContentType: 'unreachable',
    Timeout: 'unreachable',
    Transport: 'unreachable',
  }
  return verdicts[failure._tag]
}

export async function acceptsWorkersTypes(): Promise<void> {
  await publicFetch(url, {
    transport: () => async (target, init) => await self.fetch(target, init) as unknown as Response,
  })
  await readCappedText(rendered, 1024)
}
