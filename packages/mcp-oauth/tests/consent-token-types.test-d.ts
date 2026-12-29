import type { McpConsentRequest } from '../src/index'

export const nothingElse: McpConsentRequest = {
  userId: 'u_1',
  clientId: 'client-1',
  redirectUri: 'https://claude.ai/cb',
  authorizationQuery: 'scope=mcp%3Aread',
  reviewed: [],
}

// @ts-expect-error A page that also shows a Team must not forget to sign it.
export const forgotten: McpConsentRequest = {
  userId: 'u_1',
  clientId: 'client-1',
  redirectUri: 'https://claude.ai/cb',
  authorizationQuery: 'scope=mcp%3Aread',
}
