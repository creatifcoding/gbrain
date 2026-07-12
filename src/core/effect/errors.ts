import { Schema } from 'effect';


export class GbrainConfigError extends Schema.TaggedErrorClass<GbrainConfigError>(
  '@gbrain/core/effect/errors/GbrainConfigError',
)(
  'GbrainConfigError',
  {
    reason: Schema.Literals([
      'missing_value',
      'invalid_value',
      'unsupported_value',
      'unknown_key',
    ]),
    key: Schema.optional(Schema.String),
    retryable: Schema.Literals([false]),
  },
) {}

export class BrainEngineError extends Schema.TaggedErrorClass<BrainEngineError>(
  '@gbrain/core/effect/errors/BrainEngineError',
)(
  'BrainEngineError',
  {
    reason: Schema.Literals([
      'unsupported_engine',
      'invalid_config',
      'storage_lock_unavailable',
      'storage_acquire_failed',
      'storage_release_failed',
      'sql_execution_failed',
      'sql_cancelled',
      'transaction_failed',
      'reserved_connection_failed',
      'migration_failed',
      'migration_lock_failed',
      'migration_verification_failed',
      'migration_statement_timeout',
      'migration_deadlock_persistent',
      'live_query_failed',
      'domain_method_failed',
      'live_query_unsupported',
    ]),
    operation: Schema.String,
    retryable: Schema.Boolean,
  },
) {}

export class MinionError extends Schema.TaggedErrorClass<MinionError>(
  '@gbrain/core/effect/errors/MinionError',
)(
  'MinionError',
  {
    reason: Schema.Literals([
      'sql_failure',
      'retryable_connection_failure',
      'lease_lost',
      'job_not_found',
      'backpressure_rejected',
      'timeout_dead_lettered',
      'rate_lease_full',
      'worker_db_dead',
      'worker_stalled',
      'worker_drain_timeout',
      'supervisor_lock_held',
    ]),
    operation: Schema.String,
    retryable: Schema.Boolean,
  },
) {}

export class AiError extends Schema.TaggedErrorClass<AiError>(
  '@gbrain/core/effect/errors/AiError',
)('AiError', {
  reason: Schema.Literals([
    'invalid_config',
    'authentication_failed',
    'rate_limited',
    'timeout',
    'network_failure',
    'provider_refusal',
    'invalid_response',
    'payload_too_large',
    'budget_exceeded',
  ]),
  provider: Schema.String,
  operation: Schema.String,
  retryable: Schema.Boolean,
}) {}

export class GitError extends Schema.TaggedErrorClass<GitError>(
  '@gbrain/core/effect/errors/GitError',
)('GitError', {
  reason: Schema.Literals([
    'process_failed',
    'process_timed_out',
    'path_outside_root',
    'symlink_escape',
    'credential_unavailable',
    'remote_rejected',
    'non_fast_forward',
  ]),
  operation: Schema.String,
  retryable: Schema.Boolean,
}) {}

export class HostedWriteError extends Schema.TaggedErrorClass<HostedWriteError>(
  '@gbrain/core/effect/errors/HostedWriteError',
)(
  'HostedWriteError',
  {
    reason: Schema.Literals([
      'invalid_request',
      'capability_denied',
      'import_failed',
      'write_through_failed',
      'receipt_mismatch',
    ]),
    operation: Schema.String,
    retryable: Schema.Boolean,
  },
) {}

export class GbrainInterrupted extends Schema.TaggedErrorClass<GbrainInterrupted>(
  '@gbrain/core/effect/errors/GbrainInterrupted',
)(
  'GbrainInterrupted',
  {
    reason: Schema.Literals(['interrupted']),
    operation: Schema.optional(Schema.String),
    retryable: Schema.Literals([false]),
  },
) {}

export const GbrainError = Schema.Union([
  GbrainConfigError,
  BrainEngineError,
  MinionError,
  AiError,
  GitError,
  HostedWriteError,
  GbrainInterrupted,
]);

export type GbrainError = Schema.Schema.Type<typeof GbrainError>;

