/**
 * test/e2e/worker-abort-recovery.test.ts — E2E smoke test for worker
 * recovery after handler timeout.
 *
 * Exercises the full path: submit job → handler runs → timeout fires →
 * abort propagates → worker recovers → claims next job.
 *
 * This is the end-to-end regression test for the 2026-04-24 incident
 * where a stuck autopilot-cycle handler wedged the worker with 98 jobs
 * waiting and 0 active.
 *
 * Uses PGLite (in-memory), no external services needed.
 */

import { describe, test, expect, beforeAll, afterAll, beforeEach } from 'bun:test';
import { Effect, Fiber, Layer } from 'effect';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import { MinionQueueService, makeMinionQueueLayer, type MinionQueueEffectService } from '../../src/core/minions/effect-services.ts'
import {
  MinionWorkerService,
  makeMinionWorkerLayer,
} from '../../src/core/minions/worker-effect.ts';
import { makeGatewayTestRuntimeLayer } from '../helpers/ai-gateway.ts';

let engine: PGLiteEngine;
let queue: MinionQueueEffectService;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({ database_url: '' });
  await engine.initSchema();
  queue = await Effect.runPromise(Effect.gen(function* () { return yield* MinionQueueService; }).pipe(Effect.provide(makeMinionQueueLayer(engine))));
});

afterAll(async () => {
  await engine.disconnect();
});

beforeEach(async () => {
  await engine.executeRaw('DELETE FROM minion_jobs');
});

const workerTestLayer = (options: { readonly concurrency?: number }) =>
  Layer.mergeAll(
    makeGatewayTestRuntimeLayer(),
    makeMinionWorkerLayer(queue, {
      pollInterval: 50,
      concurrency: options.concurrency,
    }),
  );

describe('E2E: worker abort recovery (2026-04-24 regression)', () => {
  test('worker recovers from timed-out handler and processes next job', async () => {
    const slowJob = await Effect.runPromise(queue.add('slow-handler', { type: 'slow' }, {
      timeout_ms: 200,
      max_attempts: 1,
    }));
    const fastJob = await Effect.runPromise(queue.add('fast-handler', { type: 'fast' }, {
      max_attempts: 1,
    }));

    let slowHandlerAborted = false;
    let fastHandlerExecuted = false;
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function*() {
          const worker = yield* MinionWorkerService;
          yield* worker.register(
            'slow-handler',
            () => Effect.never.pipe(Effect.onInterrupt(() => Effect.sync(() => {
              slowHandlerAborted = true;
            }))),
          );
          yield* worker.register('fast-handler', () =>
            Effect.sync(() => {
              fastHandlerExecuted = true;
            }).pipe(Effect.as({ done: true })));
          const workerFiber = yield* Effect.forkScoped(worker.run);
          yield* Effect.sleep(1_000);
          yield* worker.stop;
          yield* Fiber.join(workerFiber);
        }),
      ).pipe(Effect.provide(workerTestLayer({ concurrency: 1 }))),
    );

    expect(slowHandlerAborted).toBe(true);
    expect(fastHandlerExecuted).toBe(true);
    const slowResult = await Effect.runPromise(queue.getJob(slowJob.id));
    expect(slowResult?.status).toBe('dead');
    const fastResult = await Effect.runPromise(queue.getJob(fastJob.id));
    expect(fastResult?.status).toBe('completed');
    expect(fastResult?.result).toEqual({ done: true });
  });

  test('concurrency=2 worker still processes jobs while one slot is timing out', async () => {
    const slowJob = await Effect.runPromise(queue.add('slow-c2', {}, {
      timeout_ms: 200,
      max_attempts: 1,
    }));
    const fastJob = await Effect.runPromise(queue.add('fast-c2', {}, { max_attempts: 1 }));

    let slowAborted = false;
    let fastDone = false;
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function*() {
          const worker = yield* MinionWorkerService;
          yield* worker.register(
            'slow-c2',
            () => Effect.never.pipe(Effect.onInterrupt(() => Effect.sync(() => {
              slowAborted = true;
            }))),
          );
          yield* worker.register('fast-c2', () =>
            Effect.sync(() => {
              fastDone = true;
            }).pipe(Effect.as({ fast: true })));
          const workerFiber = yield* Effect.forkScoped(worker.run);
          yield* Effect.sleep(600);
          yield* worker.stop;
          yield* Fiber.join(workerFiber);
        }),
      ).pipe(Effect.provide(workerTestLayer({ concurrency: 2 }))),
    );

    expect(slowAborted).toBe(true);
    expect(fastDone).toBe(true);
    expect((await Effect.runPromise(queue.getJob(slowJob.id)))?.status).toBe('dead');
    expect((await Effect.runPromise(queue.getJob(fastJob.id)))?.status).toBe('completed');
  });

  test('multiple timeouts in sequence dont permanently wedge worker', async () => {
    await Effect.runPromise(Effect.forEach(
      Array.from({ length: 3 }),
      () => queue.add('multi-slow', {}, { timeout_ms: 100, max_attempts: 1 }),
    ));
    const fast = await Effect.runPromise(queue.add('multi-fast', {}, { max_attempts: 1 }));

    let timeoutsHit = 0;
    let fastDone = false;
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function*() {
          const worker = yield* MinionWorkerService;
          yield* worker.register(
            'multi-slow',
            () => Effect.never.pipe(Effect.onInterrupt(() => Effect.sync(() => {
              timeoutsHit++;
            }))),
          );
          yield* worker.register('multi-fast', () =>
            Effect.sync(() => {
              fastDone = true;
            }).pipe(Effect.as({ ok: true })));
          const workerFiber = yield* Effect.forkScoped(worker.run);
          yield* Effect.sleep(2_000);
          yield* worker.stop;
          yield* Fiber.join(workerFiber);
        }),
      ).pipe(Effect.provide(workerTestLayer({ concurrency: 1 }))),
    );

    expect(timeoutsHit).toBe(3);
    expect(fastDone).toBe(true);
    expect((await Effect.runPromise(queue.getJob(fast.id)))?.status).toBe('completed');
  });
});
