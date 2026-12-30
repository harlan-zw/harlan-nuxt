import type { McpConsentRequest } from '../src/index'

const request = {
  userId: 'u_1',
  clientId: 'client-1',
  redirectUri: 'https://claude.ai/cb',
  authorizationUrl: new URL('https://acme.example/oauth/authorize?client_id=client-1'),
}
declare const sites: readonly string[]

export const requests: McpConsentRequest[] = [
  { ...request, reviewed: 'none' },
  {
    ...request,
    reviewed: ['team_1', ...sites],
  },
  // @ts-expect-error A page that also shows a Team must not forget to sign it.
  { ...request },
  // @ts-expect-error An empty list says nothing. Write 'none'.
  { ...request, reviewed: [] },
  // @ts-expect-error This list can be empty at run time.
  { ...request, reviewed: sites },
  // @ts-expect-error A query string can lose the state or the code challenge.
  { ...request, reviewed: 'none', authorizationUrl: 'scope=mcp%3Aread' },
]
