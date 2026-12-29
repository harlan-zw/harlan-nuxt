export type {
  AcquireScheduledTaskLeaseInput,
  D1LeaseDatabaseLike,
  D1LeaseStatementLike,
  ReleaseScheduledTaskLeaseInput,
  ScheduledTaskLease,
} from './d1-lease'
export {
  acquireScheduledTaskLease,
  D1_SCHEDULED_TASK_LEASE_MS,
  DEFAULT_SCHEDULED_TASK_LEASES_TABLE,
  releaseScheduledTaskLease,
  scheduledTaskLeasesSchemaSql,
} from './d1-lease.ts'

export type {
  D1Consistency,
  D1ParameterPlan,
  D1ParameterPlanInput,
  D1RecoveryEvent,
  D1ResetRecoveryOptions,
  D1RetryErrorKind,
  D1SessionLike,
  D1SessionSource,
  D1StatementLike,
  D1WriteSafety,
  RetryIdempotentD1WriteOptions,
} from './d1-recovery'
export {
  assertD1BoundParameters,
  chunkD1Items,
  classifyD1RetryError,
  D1_MAX_BOUND_PARAMETERS,
  defineD1ParameterPlan,
  getRecoveringRequestD1Session,
  getRequestD1Session,
  isReplayableD1Sql,
  isTransientD1Error,
  retryIdempotentD1Write,
  withD1ResetRecovery,
} from './d1-recovery.ts'

export type {
  D1ReadGuardEvent,
  D1ReadGuardOptions,
  D1RequestRoute,
  D1RequestRouteOptions,
} from './d1-route'
export {
  adoptD1RequestSession,
  createD1RequestRoute,
  createPrimaryD1SessionSource,
  D1_DEFAULT_READ_HARD_TIMEOUT_MS,
  D1_DEFAULT_READ_RACE_TIMEOUT_MS,
  D1_DEFAULT_SLOW_QUERY_MS,
  getPrimaryD1Session,
  getStickyD1RequestRoute,
  laterD1Bookmark,
  pinD1RequestToPrimary,
  readD1RequestBookmark,
  readD1RequestHopStats,
  readD1RequestProbe,
  setD1RequestBookmark,
} from './d1-route.ts'

export type {
  D1BookmarkOrigin,
  D1HopStats,
  D1HopStatsPayload,
  D1HopTelemetryDecision,
  D1ProbeResult,
  D1SessionConstraint,
  D1SessionProbe,
  D1StallDecision,
  D1StallObservation,
  D1StallProbePayload,
  D1StallStage,
  D1StallVerdict,
  D1StallWatchdog,
  D1StallWatchdogDeps,
} from './d1-stall'
export {
  bookmarkPosition,
  createD1StallWatchdog,
  D1_DEFAULT_MAX_EXPECTED_WAVES,
  D1_STALL_EARLY_MS,
  D1_STALL_MIN_WAVE_MS,
  D1_STALL_PRE_CAP_MS,
  decideD1HopTelemetry,
  decideD1Stall,
  readD1BookmarkOrigin,
  setD1BookmarkOrigin,
} from './d1-stall.ts'

// Re-exported from the `./d1` entry rather than given an export path of their
// own: the counters are only meaningful alongside the session helpers that fill
// them, and a caller reaching for `readD1Stats` already imports from here.
export type { D1RequestStats } from './d1-stats'
export { createD1Stats, readD1Stats, recordD1Meta, recordD1Recovery, REQUEST_D1_STATS, useD1Stats } from './d1-stats.ts'

export type {
  InfraFailureClass,
  InfraTransientExtraSignals,
  InfraTransientReason,
} from './d1-transient'
export {
  causeMessages,
  classifyInfraFailure,
  D1ReadUnavailableError,
  INFRA_TRANSIENT_RETRY_AFTER_SECONDS,
  INFRA_TRANSIENT_SIGNALS,
  infraTransientSentryPatterns,
  isInfraTransientReason,
} from './d1-transient.ts'
