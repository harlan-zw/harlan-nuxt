/// <reference types="@cloudflare/workers-types" />

import {
  acquireScheduledTaskLease,
  createD1RequestRoute,
  getPrimaryD1Session,
  getRecoveringRequestD1Session,
  getStickyD1RequestRoute,
  releaseScheduledTaskLease,
  withD1ResetRecovery,
} from '../src/d1'

export function recoverCloudflareD1Session(
  requestContext: Record<PropertyKey, unknown>,
  database: D1Database,
): D1DatabaseSession {
  const direct = withD1ResetRecovery(database)
  const request = getRecoveringRequestD1Session(requestContext, 'DB', database)
  return request.getBookmark() === null
    ? direct
    : request
}

export async function routeAndLeaseCloudflareD1(
  requestContext: Record<PropertyKey, unknown>,
  database: D1Database,
): Promise<D1DatabaseSession> {
  const route = createD1RequestRoute(database, { readGuard: true })
  const sticky = getStickyD1RequestRoute(requestContext, 'DB', database)
  const primary = getPrimaryD1Session(requestContext, 'DB', database)
  const lease = await acquireScheduledTaskLease(database, { task: 'sync', nowMs: 1_000 })
  if (lease._tag === 'Acquired')
    await releaseScheduledTaskLease(primary, { task: 'sync', token: lease.token })
  return sticky.isPinned()
    ? primary
    : route.session
}
