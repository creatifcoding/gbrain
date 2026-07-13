/**
 * Scoped polling for a durable minion terminal state. Polling is deliberately
 * pull-based because arbitrary followers do not own the worker NOTIFY channel.
 */
import { Clock, Effect, Schema } from 'effect';

import type { MinionError } from '../effect/errors.ts';

import type { MinionQueueEffectService } from './effect-services.ts';
import type { MinionJob, MinionJobStatus } from './types.ts';

export class MinionWaitError extends Schema.TaggedErrorClass<MinionWaitError>(
  '@gbrain/core/minions/MinionWaitError',
)(
  'MinionWaitError',
  {
    reason: Schema.Literals(['job_not_found', 'job_disappeared', 'timeout']),
    jobId: Schema.Number,
    elapsedMs: Schema.Number,
  },
) {}

const TERMINAL_STATES: readonly MinionJobStatus[] = ['completed', 'failed', 'dead', 'cancelled'] as const;
const TERMINAL_STATUS: Record<MinionJobStatus, true | undefined> = {
  waiting: undefined,
  active: undefined,
  completed: true,
  failed: true,
  delayed: undefined,
  dead: true,
  paused: undefined,
  cancelled: true,
  'waiting-children': undefined,
};

export interface WaitOpts {
  readonly timeoutMs?: number;
  readonly pollMs?: number;
}

/**
 * Polls through the Effect-native queue service. Both sleep and cancellation
 * are fiber-managed, so closing the parent scope stops the wait immediately.
 */
export const waitForCompletion = (
  queue: MinionQueueEffectService,
  jobId: number,
  opts: WaitOpts = {},
): Effect.Effect<MinionJob, MinionWaitError | MinionError> =>
  Effect.gen(function*() {
    const timeoutMs = opts.timeoutMs ?? 24 * 60 * 60 * 1000;
    const pollMs = opts.pollMs ?? 1000;
    const startedAt = yield* Clock.currentTimeMillis;
    let job = yield* queue.getJob(jobId);
    if (job === null) {
      return yield* Effect.fail(new MinionWaitError({ reason: 'job_not_found', jobId, elapsedMs: 0 }));
    }

    while (TERMINAL_STATUS[job.status] !== true) {
      const now = yield* Clock.currentTimeMillis;
      const elapsedMs = now - startedAt;
      if (elapsedMs >= timeoutMs) {
        return yield* Effect.fail(new MinionWaitError({ reason: 'timeout', jobId, elapsedMs }));
      }
      yield* Effect.sleep(Math.min(pollMs, timeoutMs - elapsedMs));
      job = yield* queue.getJob(jobId);
      if (job === null) {
        const disappearedAt = yield* Clock.currentTimeMillis;
        return yield* Effect.fail(new MinionWaitError({
          reason: 'job_disappeared',
          jobId,
          elapsedMs: disappearedAt - startedAt,
        }));
      }
    }
    return job;
  });

export const __testing = { TERMINAL_STATES };
