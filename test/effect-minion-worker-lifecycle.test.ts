import { describe, expect, test } from 'bun:test';
import { Effect, Fiber, Ref } from 'effect';

import type { MinionQueueEffectService } from '../src/core/minions/effect-services.ts';
import type { MinionJob } from '../src/core/minions/types.ts';
import { makeMinionWorkerService } from '../src/core/minions/worker-effect.ts';
import { makeGatewayTestRuntimeLayer } from './helpers/ai-gateway.ts';

const makeJob = (id: number, name = 'work', timeoutMs: number | null = null): MinionJob => ({
  id,
  name,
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
  timeout_ms: timeoutMs,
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

const run = <A, E, R>(program: Effect.Effect<A, E, R>) =>
  Effect.runPromise(program.pipe(Effect.provide(makeGatewayTestRuntimeLayer())) as Effect.Effect<A, E, never>);

const queueWith = (jobs: MinionJob[], calls: { renewals: number[]; completed: number[]; failures: number[] }) => ({
  ensureSchema: () => Effect.void,
  promoteDelayed: () => Effect.succeed([]),
  claim: () => Effect.sync(() => jobs.shift() ?? null),
  renewLock: (id: number) => Effect.sync(() => { calls.renewals.push(id); return true; }),
  completeJob: (id: number) => Effect.sync(() => { calls.completed.push(id); return null; }),
  failJob: (id: number) => Effect.sync(() => { calls.failures.push(id); return null; }),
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
} as unknown as MinionQueueEffectService);

describe('EffectMinionWorker lifecycle', () => {
  test('renews the lease while a handler is scoped, then completes its result', async () => {
    const calls = { renewals: [] as number[], completed: [] as number[], failures: [] as number[] };
    const queue = queueWith([makeJob(1)], calls);

    await run(Effect.scoped(Effect.gen(function*() {
      const worker = yield* makeMinionWorkerService(queue, { lockDuration: 4, pollInterval: 1 });
      yield* worker.register('work', () => Effect.sleep(8).pipe(Effect.as({ committed: true })));
      const fiber = yield* Effect.forkScoped(worker.run);
      yield* Effect.sleep(20);
      yield* worker.stop;
      yield* Fiber.join(fiber);
    })));

    expect(calls.renewals).toContain(1);
    expect(calls.completed).toEqual([1]);
    expect(calls.failures).toEqual([]);
  });

  test('stop interrupts an in-flight handler without leaking the worker scope', async () => {
    const calls = { renewals: [] as number[], completed: [] as number[], failures: [] as number[] };
    const queue = queueWith([makeJob(2)], calls);
    const interrupted = await run(Effect.gen(function*() {
      const seen = yield* Ref.make(false);
      yield* Effect.scoped(Effect.gen(function*() {
        const worker = yield* makeMinionWorkerService(queue, { pollInterval: 1 });
        yield* worker.register('work', () => Effect.never.pipe(Effect.onInterrupt(() => Ref.set(seen, true))));
        yield* Effect.forkScoped(worker.run);
        const waitForStart = (): Effect.Effect<void> => worker.health.pipe(Effect.flatMap((health) =>
          health.running === 1 ? Effect.void : Effect.sleep(1).pipe(Effect.andThen(waitForStart)),
        ));
        yield* waitForStart();
        yield* worker.stop;
      }));
      return yield* Ref.get(seen);
    }));

    expect(interrupted).toBe(true);
  });

  test('RSS watchdog requests a graceful worker stop and reports its state', async () => {
    const calls = { renewals: [] as number[], completed: [] as number[], failures: [] as number[] };
    const queue = queueWith([], calls);
    const health = await run(Effect.scoped(Effect.gen(function*() {
      const worker = yield* makeMinionWorkerService(queue, {
        pollInterval: 1,
        maxRssMb: 1,
        getRss: () => 2 * 1024 * 1024,
        rssCheckInterval: 1,
      });
      yield* worker.register('work', () => Effect.void);
      const fiber = yield* Effect.forkScoped(worker.run);
      yield* Effect.sleep(10);
      const value = yield* worker.health;
      yield* Fiber.join(fiber);
      return value;
    })));

    expect(health.rssWatchdogTriggered).toBe(true);
    expect(health.stopping).toBe(true);
  });
});
