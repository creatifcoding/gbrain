import { Context, Effect, Layer, Ref, Scope, Semaphore } from 'effect';
import { randomUUID } from 'node:crypto';

import { MinionError } from '../effect/errors.ts';
import { AiGateway } from '../ai/gateway.ts';
import { BudgetTrackerService } from '../budget/budget-tracker.ts';
import type {
  EffectMinionHandler,
  EffectMinionJobContext,
  MinionJob,
  MinionWorkerOpts,
  TokenUpdate,
  TranscriptEntry,
} from './types.ts';
import type { MinionQueueEffectService } from './effect-services.ts';
import { calculateBackoff } from './backoff.ts';
import { evaluateQuietHours, type QuietHoursConfig } from './quiet-hours.ts';
import { lockRenewalAudit } from '../audit/lock-renewal-audit.ts';
import { resolveLockRenewalKnobs } from './lock-renewal-tick.ts';
import { RateLeaseUnavailableError } from './handlers/subagent.ts';

type WorkerRequirements = AiGateway | BudgetTrackerService;

export type UnhealthyReason =
  | { readonly reason: 'db_dead'; readonly consecutiveFailures: number; readonly message: string }
  | { readonly reason: 'stalled'; readonly waitingCount: number; readonly idleMinutes: number };

export interface MinionWorkerHealth {
  readonly registered: number;
  readonly running: number;
  readonly stopping: boolean;
  readonly rssWatchdogTriggered: boolean;
  readonly unhealthy: UnhealthyReason | null;
}

export interface MinionWorkerEffectService<Requirements = WorkerRequirements> {
  readonly register: (
    name: string,
    handler: EffectMinionHandler<unknown, Requirements>,
  ) => Effect.Effect<void>;
  readonly registeredNames: Effect.Effect<ReadonlyArray<string>>;
  readonly health: Effect.Effect<MinionWorkerHealth>;
  /** Interrupts the claim loop; in-flight handlers receive Effect interruption. */
  readonly stop: Effect.Effect<void>;
  /** Runs until SIGTERM/SIGINT, stop, or an unhealthy condition. */
  readonly run: Effect.Effect<void, MinionError, Scope.Scope | Requirements>;
}

export class MinionWorkerService extends Context.Service<MinionWorkerService, MinionWorkerEffectService>()(
  '@gbrain/core/minions/MinionWorkerService',
) {}

const quietHoursConfig = (job: MinionJob): QuietHoursConfig | null => {
  const value = job.quiet_hours;
  if (!value || typeof value !== 'object') return null;
  const candidate = value as Record<string, unknown>;
  if (
    typeof candidate.start !== 'number' ||
    typeof candidate.end !== 'number' ||
    typeof candidate.tz !== 'string' ||
    (candidate.policy !== undefined && candidate.policy !== 'defer' && candidate.policy !== 'skip')
  ) return null;
  return {
    start: candidate.start,
    end: candidate.end,
    tz: candidate.tz,
    ...(candidate.policy === undefined ? {} : { policy: candidate.policy }),
  };
};

const message = (error: unknown): string => error instanceof Error ? error.message : String(error);

const asResult = (result: unknown): Record<string, unknown> | undefined => {
  if (result === undefined || result === null) return undefined;
  return typeof result === 'object' ? result as Record<string, unknown> : { value: result };
};

const processSignal = Effect.callback<void>((resume) => {
  const stop = () => resume(Effect.void);
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
  return Effect.sync(() => {
    process.removeListener('SIGTERM', stop);
    process.removeListener('SIGINT', stop);
  });
});

/**
 * A scoped, Effect-native Minion worker. Queue SQL remains behind
 * MinionQueueEffectService; process signals are captured only at this runtime
 * edge. Individual handlers never evaluate Effects themselves.
 */
export const makeMinionWorkerService = <
  Requirements = WorkerRequirements,
>(
  queue: MinionQueueEffectService,
  options: MinionWorkerOpts = {},
): Effect.Effect<MinionWorkerEffectService<Requirements>> =>
  Effect.gen(function*() {
    const handlers = yield* Ref.make(
      new Map<string, EffectMinionHandler<unknown, Requirements>>(),
    );
    const running = yield* Ref.make(0);
    const stopping = yield* Ref.make(false);
    const unhealthy = yield* Ref.make<UnhealthyReason | null>(null);
    const rssWatchdogTriggered = yield* Ref.make(false);
    // These diagnostic refs deliberately track job *kinds* rather than job
    // ids: a watchdog line must identify the likely memory hog without
    // leaking payloads or unbounded per-job state. Counts preserve a kind
    // until its final concurrent instance completes.
    const activeJobNames = yield* Ref.make(new Map<string, number>());
    const peakRssMb = yield* Ref.make(0);
    const rssSoftWarnFired = yield* Ref.make(false);
    const completed = yield* Ref.make(0);
    const lastCompletion = yield* Ref.make(Date.now());
    const semaphore = yield* Semaphore.make(Math.max(1, options.concurrency ?? 1));

    const queueName = options.queue ?? 'default';
    const lockDuration = options.lockDuration ?? 30_000;
    const pollInterval = options.pollInterval ?? 5_000;
    const stalledInterval = options.stalledInterval ?? 30_000;
    const healthInterval = options.healthCheckInterval ?? 60_000;
    const maxRssMb = options.maxRssMb ?? 0;
    const maxStalledCount = options.maxStalledCount ?? 1;
    const getRss = options.getRss ?? (() => process.memoryUsage().rss);

    const register: MinionWorkerEffectService<Requirements>['register'] = (
      name,
      handler,
    ) => Ref.update(handlers, (current) => new Map(current).set(name, handler));

    const registeredNames = Ref.get(handlers).pipe(Effect.map((current) => [...current.keys()]));

    const health: MinionWorkerEffectService<Requirements>['health'] = Effect.gen(function*() {
      const current = yield* Ref.get(handlers);
      return {
        registered: current.size,
        running: yield* Ref.get(running),
        stopping: yield* Ref.get(stopping),
        rssWatchdogTriggered: yield* Ref.get(rssWatchdogTriggered),
        unhealthy: yield* Ref.get(unhealthy),
      };
    });

    const stop = Ref.set(stopping, true);


    const contextFor = (job: MinionJob, lockToken: string): EffectMinionJobContext => ({
      id: job.id,
      name: job.name,
      data: job.data,
      attempts_made: job.attempts_made,
      updateProgress: (progress) => queue.updateProgress(job.id, lockToken, progress).pipe(Effect.asVoid),
      updateTokens: (tokens: TokenUpdate) => queue.updateTokens(job.id, lockToken, tokens).pipe(Effect.asVoid),
      log: (entry: string | TranscriptEntry) => queue.logJob(
        job.id,
        lockToken,
        typeof entry === 'string' ? entry : JSON.stringify(entry),
      ).pipe(Effect.asVoid),
      isActive: () => queue.getJob(job.id).pipe(
        Effect.map((current) => current?.status === 'active' && current.lock_token === lockToken),
      ),
      readInbox: () => queue.readInbox(job.id, lockToken),
    });

    const fail = (job: MinionJob, lockToken: string, error: unknown) => {
      if (error instanceof RateLeaseUnavailableError) {
        const backoffMs = 1000 + Math.floor(Math.random() * 2000);
        return queue.releaseLeaseFullJob(job.id, lockToken, message(error), backoffMs, {
          job_id: job.id,
          lease_key: error.key,
          active_at_bounce: error.active,
          max_concurrent: Number.isFinite(error.max) ? error.max : -1,
          queue_name: job.queue,
          job_name: job.name,
          model: null,
          provider: null,
          root_owner_id: job.parent_job_id ?? null,
        }).pipe(Effect.asVoid);
      }

      const isUnrecoverable =
        (error instanceof Error && error.name === 'UnrecoverableError') ||
        (error instanceof MinionError && !error.retryable);
      const exhausted = job.attempts_made + 1 >= job.max_attempts;
      const status: 'delayed' | 'dead' = isUnrecoverable || exhausted ? 'dead' : 'delayed';
      const backoffMs = status === 'delayed'
        ? calculateBackoff({
          backoff_type: job.backoff_type,
          backoff_delay: job.backoff_delay,
          backoff_jitter: job.backoff_jitter,
          attempts_made: job.attempts_made + 1,
        })
        : 0;
      return queue.failJob(job.id, lockToken, message(error), status, backoffMs).pipe(Effect.asVoid);
    };

    const execute = (
      job: MinionJob,
      lockToken: string,
      handler: EffectMinionHandler<unknown, Requirements>,
    ) =>
      Effect.scoped(
        Effect.gen(function*() {
          const lastSuccessfulRenewal = yield* Ref.make(Date.now());
          const renewalFailures = yield* Ref.make(0);
          const renewalKnobs = resolveLockRenewalKnobs(process.env, lockDuration);
          const audit = (write: () => void) =>
            Effect.sync(write).pipe(Effect.catch(() => Effect.void));
          const renewOnce = queue.renewLock(job.id, lockToken, lockDuration).pipe(
            Effect.timeoutOrElse({
              duration: renewalKnobs.callTimeoutMs,
              orElse: () => Effect.fail(new Error(
                `renewLock timed out after ${renewalKnobs.callTimeoutMs}ms`,
              )),
            }),
            Effect.matchEffect({
              onFailure: (error) => Effect.gen(function*() {
                const failures = yield* Ref.modify(renewalFailures, (count) => {
                  const next = count + 1;
                  return [next, next] as const;
                });
                yield* audit(() => lockRenewalAudit.logFailure(job.id, job.name, failures, error));
                const lastSuccess = yield* Ref.get(lastSuccessfulRenewal);
                const deadline = lockDuration - renewalKnobs.safetyMarginMs;
                if (Date.now() - lastSuccess < deadline) return;
                yield* audit(() => lockRenewalAudit.logGaveUp(job.id, job.name, failures, error));
                return yield* Effect.fail(new MinionError({
                  reason: 'lease_lost',
                  operation: 'lock-renewal-failed',
                  retryable: true,
                }));
              }),
              onSuccess: (renewed) => renewed
                ? Effect.gen(function*() {
                    const failures = yield* Ref.get(renewalFailures);
                    if (failures > 0) {
                      yield* audit(() =>
                        lockRenewalAudit.logSuccessAfterFailure(job.id, job.name, failures));
                      yield* Ref.set(renewalFailures, 0);
                    }
                    yield* Ref.set(lastSuccessfulRenewal, Date.now());
                  })
                : Effect.fail(new MinionError({
                    reason: 'lease_lost',
                    operation: 'renew_lock',
                    retryable: true,
                  })),
            }),
          );
          const renewal = Effect.sleep(Math.max(1, Math.floor(lockDuration / 2))).pipe(
            Effect.andThen(renewOnce),
            Effect.forever,
          );
          const handlerEffect = handler(contextFor(job, lockToken));
          const timed = job.timeout_ms === null
            ? handlerEffect
            : handlerEffect.pipe(Effect.timeoutOrElse({
              duration: job.timeout_ms,
              orElse: () => Effect.fail(new MinionError({
                reason: 'timeout_dead_lettered',
                operation: 'minion_handler',
                retryable: false,
              })),
            }));
          const result = yield* Effect.raceFirst(timed, renewal);
          yield* queue.completeJob(job.id, lockToken, asResult(result)).pipe(Effect.asVoid);
        }).pipe(
          Effect.catch((error) => error instanceof MinionError && error.reason === 'lease_lost'
            ? Effect.void
            : fail(job, lockToken, error),
        ),
      ).pipe(
        Effect.ensuring(Ref.update(activeJobNames, (names) => {
          const next = new Map(names);
          const count = next.get(job.name) ?? 0;
          if (count <= 1) next.delete(job.name);
          else next.set(job.name, count - 1);
          return next;
        })),
        Effect.ensuring(Ref.update(running, (count) => Math.max(0, count - 1))),
        Effect.ensuring(Ref.update(completed, (count) => count + 1)),
        Effect.ensuring(Ref.set(lastCompletion, Date.now())),
        Effect.ensuring(semaphore.release(1)),
      ));

    const monitorQueue = Effect.gen(function*() {
      yield* Effect.sleep(stalledInterval);
      if (yield* Ref.get(stopping)) return;
      yield* queue.handleStalled().pipe(Effect.catch(() => Effect.succeed({ requeued: [], dead: [] })));
      yield* queue.handleTimeouts().pipe(Effect.catch(() => Effect.succeed([])));
      yield* queue.handleWallClockTimeouts(lockDuration).pipe(Effect.catch(() => Effect.succeed([])));
    }).pipe(Effect.forever);

    const monitorHealth = Effect.gen(function*() {
      if (healthInterval <= 0) return;
      yield* Effect.sleep(healthInterval);
      if (yield* Ref.get(stopping)) return;
      const names = yield* registeredNames;
      const dbLive = yield* queue.getStats({ queue: queueName }).pipe(Effect.as(true), Effect.catch(() => Effect.succeed(false)));
      if (!dbLive) {
        yield* Ref.set(unhealthy, {
          reason: 'db_dead',
          consecutiveFailures: options.dbFailExitAfter ?? 1,
          message: 'queue stats probe failed',
        });
        return yield* stop;
      }
      if (process.env.GBRAIN_SUPERVISED === '1') return;
      const active = yield* Ref.get(running);
      const idleMs = Date.now() - (yield* Ref.get(lastCompletion));
      if (active !== 0 || idleMs < (options.stallExitAfterMs ?? 600_000) || names.length === 0) return;
      const waiting = yield* Effect.forEach(names, (name) => queue.getJobs({ status: 'waiting', queue: queueName, name, limit: 1 }).pipe(Effect.map((jobs) => jobs.length))).pipe(
        Effect.map((counts) => counts.reduce((sum, count) => sum + count, 0)),
        Effect.catch(() => Effect.succeed(0)),
      );
      if (waiting > 0) {
        yield* Ref.set(unhealthy, {
          reason: 'stalled',
          waitingCount: waiting,
          idleMinutes: Math.round(idleMs / 60_000),
        });
        yield* stop;
      }
    }).pipe(Effect.forever);

    const monitorRss = Effect.gen(function*() {
      if (maxRssMb <= 0) return;
      yield* Effect.sleep(options.rssCheckInterval ?? 60_000);
      if (yield* Ref.get(stopping)) return;

      const rssMb = Math.round(getRss() / (1024 * 1024));
      const peak = yield* Ref.modify(peakRssMb, (current) => {
        const next = Math.max(current, rssMb);
        return [next, next] as const;
      });
      const inFlightKinds = [...(yield* Ref.get(activeJobNames)).keys()];

      // Re-arm only after memory recedes below the soft line, so a sustained
      // high-water mark produces one actionable warning rather than log spam.
      const softLine = Math.floor(maxRssMb * 0.8);
      if (rssMb < maxRssMb) {
        if (rssMb >= softLine && !(yield* Ref.get(rssSoftWarnFired))) {
          yield* Ref.set(rssSoftWarnFired, true);
          yield* Effect.sync(() => console.warn(
            `[watchdog] approaching cap: rss=${rssMb}MB (${Math.round((rssMb / maxRssMb) * 100)}% of ${maxRssMb}MB) ` +
            `peak=${peak}MB in_flight=${inFlightKinds.join(',') || 'none'} — next overshoot will drain.`,
          ));
        } else if (rssMb < softLine) {
          yield* Ref.set(rssSoftWarnFired, false);
        }
        return;
      }

      yield* Ref.set(rssWatchdogTriggered, true);
      const jobsCompleted = yield* Ref.get(completed);
      yield* Effect.sync(() => console.warn(
        `[watchdog] rss=${rssMb}MB threshold=${maxRssMb}MB peak=${peak}MB ` +
        `jobs_completed=${jobsCompleted} in_flight=${inFlightKinds.join(',') || 'none'} source=periodic — draining`,
      ));
      yield* stop;
    }).pipe(Effect.forever);

    const step = Effect.gen(function*() {
      if (yield* Ref.get(stopping)) return;
      const current = yield* Ref.get(handlers);
      if (current.size === 0) return yield* Effect.sleep(pollInterval);
      yield* queue.promoteDelayed().pipe(Effect.catch(() => Effect.succeed([])));
      yield* semaphore.take(1);
      const lockToken = yield* Effect.sync(randomUUID);
      const job = yield* queue.claim(lockToken, lockDuration, queueName, [...current.keys()]).pipe(
        Effect.catch((error) => semaphore.release(1).pipe(Effect.andThen(Effect.fail(error))),
      ));
      if (job === null) {
        yield* semaphore.release(1);
        return yield* Effect.sleep(pollInterval);
      }
      const handler = current.get(job.name);
      if (!handler) {
        yield* queue.failJob(job.id, lockToken, `No Effect handler registered for ${job.name}`, 'dead');
        return yield* semaphore.release(1);
      }
      const quiet = evaluateQuietHours(quietHoursConfig(job));
      if (quiet === 'skip') {
        yield* queue.cancelJob(job.id);
        return yield* semaphore.release(1);
      }
      if (quiet === 'defer') {
        yield* queue.deferJob(job.id, lockToken, 15 * 60_000);
        return yield* semaphore.release(1);
      }
      yield* Ref.update(running, (count) => count + 1);
      yield* Ref.update(activeJobNames, (names) => {
        const next = new Map(names);
        next.set(job.name, (next.get(job.name) ?? 0) + 1);
        return next;
      });
      yield* Effect.forkScoped(execute(job, lockToken, handler));
    });

    const loop = (): Effect.Effect<void, MinionError, Scope.Scope | Requirements> =>
      Ref.get(stopping).pipe(
        Effect.flatMap((isStopping) =>
          isStopping ? Effect.void : step.pipe(Effect.andThen(loop))
        ),
      );

    const run: MinionWorkerEffectService<Requirements>['run'] = Effect.gen(function*() {
      if ((yield* Ref.get(handlers)).size === 0) {
        return yield* Effect.fail(new MinionError({ reason: 'job_not_found', operation: 'worker.run', retryable: false }));
      }
      yield* queue.ensureSchema();
      yield* Effect.forkScoped(processSignal.pipe(Effect.andThen(stop)));
      yield* Effect.forkScoped(monitorQueue);
      if (healthInterval > 0) yield* Effect.forkScoped(monitorHealth);
      if (maxRssMb > 0) yield* Effect.forkScoped(monitorRss);
      yield* loop();
    });

    return { register, registeredNames, health, stop, run };
  });

export const makeMinionWorkerLayer = (queue: MinionQueueEffectService, options?: MinionWorkerOpts) =>
  Layer.effect(MinionWorkerService, makeMinionWorkerService(queue, options));
