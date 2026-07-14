import { describe, expect, test } from 'bun:test';
import { Effect, Ref } from 'effect';

import { makeMinionWorkerService } from '../src/core/minions/worker-effect.ts';
import type { MinionQueueEffectService } from '../src/core/minions/effect-services.ts';
import { makeGatewayTestRuntimeLayer } from './helpers/ai-gateway.ts';
import type { MinionJob } from '../src/core/minions/types.ts';

const job = (id: number): MinionJob => ({
  id,
  name: 'work',
  queue: 'test',
  status: 'active',
  priority: 0,
  data: {},
  max_attempts: 1,
  attempts_made: 0,
  attempts_started: 1,
  backoff_type: 'fixed',
  backoff_delay: 0,
  backoff_jitter: 0,
  stalled_counter: 0,
  max_stalled: 1,
  lock_token: null,
  lock_until: null,
  delay_until: null,
  parent_job_id: null,
  on_child_fail: 'fail_parent',
  tokens_input: 0,
  tokens_output: 0,
  tokens_cache_read: 0,
  depth: 0,
  max_children: null,
  timeout_ms: null,
  timeout_at: null,
  remove_on_complete: false,
  remove_on_fail: false,
  idempotency_key: null,
  quiet_hours: null,
  stagger_key: null,
  result: null,
  progress: null,
  error_text: null,
  stacktrace: [],
  created_at: new Date(),
  started_at: new Date(),
  finished_at: null,
  updated_at: new Date(),
});

describe('EffectMinionWorker', () => {
  test('scopes handlers and never exceeds configured concurrency', async () => {
    const pending = [job(1), job(2), job(3), job(4)];
    const completed: number[] = [];
    const queue = {
      ensureSchema: () => Effect.void,
      promoteDelayed: () => Effect.succeed([]),
      claim: () => Effect.sync(() => pending.shift() ?? null),
      renewLock: () => Effect.succeed(true),
      completeJob: (id: number) => Effect.sync(() => {
        completed.push(id);
        return null;
      }),
      failJob: () => Effect.succeed(null),
      cancelJob: () => Effect.succeed(null),
      deferJob: () => Effect.succeed(true),
      getJob: () => Effect.succeed(null),
      updateProgress: () => Effect.succeed(true),
      updateTokens: () => Effect.succeed(true),
      logJob: () => Effect.succeed(true),
      readInbox: () => Effect.succeed([]),
      handleStalled: () => Effect.succeed({ requeued: [], dead: [] }),
      handleTimeouts: () => Effect.succeed([]),
      handleWallClockTimeouts: () => Effect.succeed([]),
      getStats: () => Effect.succeed({}),
      getJobs: () => Effect.succeed([]),
    } as unknown as MinionQueueEffectService;

    const observed = await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
      const worker = yield* makeMinionWorkerService(queue, { queue: 'test', concurrency: 2, pollInterval: 1 });
      const active = yield* Ref.make(0);
      const maximum = yield* Ref.make(0);
      yield* worker.register('work', () => Ref.updateAndGet(active, (value) => value + 1).pipe(
        Effect.tap((value) => Ref.update(maximum, (seen) => Math.max(seen, value))),
        Effect.andThen(Effect.sleep(5)),
        Effect.ensuring(Ref.update(active, (value) => value - 1)),
      ));
      yield* Effect.forkScoped(worker.run);
      const awaitCompleted = (): Effect.Effect<void> => completed.length === 4
        ? Effect.void
        : Effect.sleep(1).pipe(Effect.andThen(awaitCompleted));
      yield* awaitCompleted();
      yield* worker.stop;
      return yield* Ref.get(maximum);
    }).pipe(Effect.provide(makeGatewayTestRuntimeLayer()))));

    expect(completed).toEqual([1, 2, 3, 4]);
    expect(observed).toBeLessThanOrEqual(2);
  });
});
