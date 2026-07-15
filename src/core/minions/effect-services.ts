import { Context, Effect, Layer } from 'effect';

import type { BrainEngine } from '../engine.ts';
import { MinionError } from '../effect/errors.ts';
import { isRetryableConnError } from '../retry-matcher.ts';
import type { AcquireOpts, LeaseAcquireResult } from './rate-leases.ts';
import {
  acquireLeaseEffect,
  releaseLeaseEffect,
  renewLeaseEffect,
  renewLeaseWithBackoffEffect,
} from './rate-leases-effect.ts';
import { MinionQueue } from './queue.ts';
import { logLeasePressure, type LeasePressureRecord } from './lease-pressure-audit.ts';
import type {
  Attachment,
  AttachmentInput,
  InboxMessage,
  MinionJob,
  MinionJobInput,
  MinionJobStatus,
  TokenUpdate,
} from './types.ts';

/**
 * The only Promise boundary for the legacy SQL queue implementation. The
 * public service below never exposes a Promise; moving SQL statements from
 * `MinionQueue` is deliberately separate from its effectful contract so each
 * transaction remains one foreign-engine call.
 */
const queueAdapter = <A>(operation: string, run: () => Promise<A>) =>
  Effect.tryPromise({
    try: run,
    catch: (cause) => new MinionError({
      reason: isRetryableConnError(cause) ? 'retryable_connection_failure' : 'sql_failure',
      operation,
      retryable: isRetryableConnError(cause),
    }),
  });

type QueueResult<Method extends keyof MinionQueue> = MinionQueue[Method] extends (
  ...args: never[]
) => Promise<infer Result>
  ? Result
  : never;

export interface MinionQueueEffectService {
  readonly ensureSchema: () => Effect.Effect<void, MinionError>;
  readonly add: (
    name: string,
    data?: Record<string, unknown>,
    options?: Partial<MinionJobInput>,
    trusted?: { readonly allowProtectedSubmit?: boolean },
  ) => Effect.Effect<MinionJob, MinionError>;
  readonly getJob: (id: number) => Effect.Effect<MinionJob | null, MinionError>;
  readonly getJobs: (options?: {
    readonly status?: MinionJobStatus;
    readonly queue?: string;
    readonly name?: string;
    readonly limit?: number;
    readonly offset?: number;
  }) => Effect.Effect<Array<MinionJob>, MinionError>;
  readonly removeJob: (id: number) => Effect.Effect<boolean, MinionError>;
  readonly cancelJob: (id: number) => Effect.Effect<MinionJob | null, MinionError>;
  readonly retryJob: (id: number) => Effect.Effect<MinionJob | null, MinionError>;
  readonly prune: (options?: { readonly olderThan?: Date; readonly status?: Array<MinionJobStatus> }) => Effect.Effect<number, MinionError>;
  readonly getStats: (options?: { readonly since?: Date; readonly queue?: string }) => Effect.Effect<QueueResult<'getStats'>, MinionError>;
  readonly claim: (
    lockToken: string,
    lockDurationMs: number,
    queue: string,
    registeredNames: Array<string>,
  ) => Effect.Effect<MinionJob | null, MinionError>;
  readonly renewLock: (id: number, lockToken: string, lockDurationMs: number) => Effect.Effect<boolean, MinionError>;
  readonly completeJob: (id: number, lockToken: string, result?: Record<string, unknown>) => Effect.Effect<MinionJob | null, MinionError>;
  readonly failJob: (id: number, lockToken: string, error: string, status: 'delayed' | 'failed' | 'dead', backoffMs?: number) => Effect.Effect<MinionJob | null, MinionError>;
  readonly releaseLeaseFullJob: (
    id: number,
    lockToken: string,
    error: string,
    backoffMs: number,
    audit?: LeasePressureRecord,
  ) => Effect.Effect<MinionJob | null, MinionError>;
  readonly promoteDelayed: () => Effect.Effect<Array<MinionJob>, MinionError>;
  readonly handleStalled: () => Effect.Effect<{ readonly requeued: Array<MinionJob>; readonly dead: Array<MinionJob> }, MinionError>;
  readonly handleTimeouts: () => Effect.Effect<Array<MinionJob>, MinionError>;
  readonly handleWallClockTimeouts: (defaultTimeoutMs: number) => Effect.Effect<Array<MinionJob>, MinionError>;
  readonly updateProgress: (id: number, lockToken: string, progress: unknown) => Effect.Effect<boolean, MinionError>;
  readonly logJob: (id: number, lockToken: string, message: string) => Effect.Effect<boolean, MinionError>;
  readonly deferJob: (id: number, lockToken: string, delayMs: number) => Effect.Effect<boolean, MinionError>;
  readonly updateTokens: (id: number, lockToken: string, update: TokenUpdate) => Effect.Effect<boolean, MinionError>;
  readonly readInbox: (id: number, lockToken: string) => Effect.Effect<Array<InboxMessage>, MinionError>;
  readonly sendMessage: (id: number, payload: unknown, sender: string) => Effect.Effect<InboxMessage | null, MinionError>;
  readonly addAttachment: (id: number, input: AttachmentInput) => Effect.Effect<Attachment, MinionError>;
  readonly listAttachments: (id: number) => Effect.Effect<Array<Attachment>, MinionError>;
  readonly pauseJob: (id: number) => Effect.Effect<MinionJob | null, MinionError>;
  readonly resumeJob: (id: number) => Effect.Effect<MinionJob | null, MinionError>;
  readonly replayJob: (id: number, data?: Record<string, unknown>) => Effect.Effect<MinionJob | null, MinionError>;
}

export class MinionQueueService extends Context.Service<MinionQueueService, MinionQueueEffectService>()(
  '@gbrain/core/minions/MinionQueueService',
) {}

export const makeMinionQueueService = (engine: BrainEngine): MinionQueueEffectService => {
  const queue = new MinionQueue(engine);
  return MinionQueueService.of({
    ensureSchema: () => queueAdapter('ensure_schema', () => queue.ensureSchema()),
    add: (name, data, options, trusted) => queueAdapter('add', () => queue.add(name, data, options, trusted)),
    getJob: (id) => queueAdapter('get_job', () => queue.getJob(id)),
    getJobs: (options) => queueAdapter('get_jobs', () => queue.getJobs(options)),
    removeJob: (id) => queueAdapter('remove_job', () => queue.removeJob(id)),
    cancelJob: (id) => queueAdapter('cancel_job', () => queue.cancelJob(id)),
    retryJob: (id) => queueAdapter('retry_job', () => queue.retryJob(id)),
    prune: (options) => queueAdapter('prune', () => queue.prune(options)),
    getStats: (options) => queueAdapter('get_stats', () => queue.getStats(options)),
    claim: (token, duration, queueName, names) => queueAdapter('claim', () => queue.claim(token, duration, queueName, names)),
    renewLock: (id, token, duration) => queueAdapter('renew_lock', () => queue.renewLock(id, token, duration)),
    completeJob: (id, token, result) => queueAdapter('complete_job', () => queue.completeJob(id, token, result)),
    failJob: (id, token, error, status, backoffMs) => queueAdapter('fail_job', () => queue.failJob(id, token, error, status, backoffMs)),
    releaseLeaseFullJob: (id, token, error, backoffMs, audit) =>
      queueAdapter('release_lease_full_job', () => queue.releaseLeaseFullJob(id, token, error, backoffMs)).pipe(
        Effect.tap((released) =>
          released !== null && audit !== undefined
            ? Effect.promise(() => logLeasePressure(engine, audit))
            : Effect.void),
      ),
    promoteDelayed: () => queueAdapter('promote_delayed', () => queue.promoteDelayed()),
    handleStalled: () => queueAdapter('handle_stalled', () => queue.handleStalled()),
    handleTimeouts: () => queueAdapter('handle_timeouts', () => queue.handleTimeouts()),
    handleWallClockTimeouts: (defaultTimeoutMs) => queueAdapter('handle_wall_clock_timeouts', () => queue.handleWallClockTimeouts(defaultTimeoutMs)),
    updateProgress: (id, token, progress) => queueAdapter('update_progress', () => queue.updateProgress(id, token, progress)),
    logJob: (id, token, message) => queueAdapter('log_job', () => queue.logJob(id, token, message)),
    deferJob: (id, token, delayMs) => queueAdapter('defer_job', () => queue.deferJob(id, token, delayMs)),
    updateTokens: (id, token, update) => queueAdapter('update_tokens', () => queue.updateTokens(id, token, update)),
    readInbox: (id, token) => queueAdapter('read_inbox', () => queue.readInbox(id, token)),
    sendMessage: (id, payload, sender) => queueAdapter('send_message', () => queue.sendMessage(id, payload, sender)),
    addAttachment: (id, input) => queueAdapter('add_attachment', () => queue.addAttachment(id, input)),
    pauseJob: (id) => queueAdapter('pause_job', () => queue.pauseJob(id)),
    resumeJob: (id) => queueAdapter('resume_job', () => queue.resumeJob(id)),
    replayJob: (id, data) => queueAdapter('replay_job', () => queue.replayJob(id, data)),
    listAttachments: (id) => queueAdapter('list_attachments', () => queue.listAttachments(id)),
  });
};

export const makeMinionQueueLayer = (engine: BrainEngine) =>
  Layer.sync(MinionQueueService, () => makeMinionQueueService(engine));

export interface RateLeaseEffectService {
  readonly acquire: (key: string, ownerJobId: number, maximum: number, options?: AcquireOpts) => Effect.Effect<LeaseAcquireResult, MinionError>;
  readonly renew: (leaseId: number, ttlMs?: number) => Effect.Effect<boolean, MinionError>;
  readonly renewWithBackoff: (leaseId: number, ttlMs?: number) => Effect.Effect<boolean, MinionError>;
  readonly release: (leaseId: number) => Effect.Effect<void, MinionError>;
}

export class RateLeaseService extends Context.Service<RateLeaseService, RateLeaseEffectService>()(
  '@gbrain/core/minions/RateLeaseService',
) {}

export const makeRateLeaseLayer = (engine: BrainEngine) =>
  Layer.sync(RateLeaseService, () => RateLeaseService.of({
    acquire: (key, ownerJobId, maximum, options) => acquireLeaseEffect(engine, key, ownerJobId, maximum, options),
    renew: (leaseId, ttlMs) => renewLeaseEffect(engine, leaseId, ttlMs),
    renewWithBackoff: (leaseId, ttlMs) => renewLeaseWithBackoffEffect(engine, leaseId, ttlMs),
    release: (leaseId) => releaseLeaseEffect(engine, leaseId),
  }));
