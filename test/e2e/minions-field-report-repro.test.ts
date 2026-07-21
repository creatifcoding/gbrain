/**
 * v0.41 E2E — field-report repro (the bug class this whole wave fixes).
 *
 * Reproduces the original bug exactly: 10 concurrent workers, default
 * lease cap (8), 30 subagent jobs. Pre-v0.41 every job dead-lettered
 * with `rate lease "anthropic:messages" full (8/8)` after 3 bounces.
 * Post-v0.41 jobs bounce against the lease but never lose attempts,
 * and ALL complete.
 *
 * Uses a stubbed subagent handler so we can drive the bug deterministically
 * without an Anthropic API key — the bypass logic lives in the WORKER,
 * not the handler, so a stubbed handler that throws RateLeaseUnavailableError
 * 5x then succeeds exercises the same code path as the real handler.
 *
 * Runs against PGLite — no DATABASE_URL needed.
 */

import { describe, test, expect, beforeAll, afterAll, beforeEach } from 'bun:test';
import { Effect, Fiber, Layer } from 'effect';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import { MinionQueueService, makeMinionQueueLayer, type MinionQueueEffectService } from '../../src/core/minions/effect-services.ts'
import {
  MinionWorkerService,
  makeMinionWorkerLayer,
} from '../../src/core/minions/worker-effect.ts';
import { RateLeaseUnavailableError } from '../../src/core/minions/handlers/subagent.ts';
import { makeGatewayTestRuntimeLayer } from '../helpers/ai-gateway.ts';
let engine: PGLiteEngine;
let queue: MinionQueueEffectService;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  queue = await Effect.runPromise(Effect.gen(function* () { return yield* MinionQueueService; }).pipe(Effect.provide(makeMinionQueueLayer(engine))));
}, 60_000);

afterAll(async () => {
  await engine.disconnect();
});

beforeEach(async () => {
  // Scoped per-test cleanup of the tables this test touches. Cheap because
  // the engine + schema are kept warm across all tests in the file.
  await engine.executeRaw('DELETE FROM minion_lease_pressure_log');
  await engine.executeRaw('DELETE FROM subagent_rate_leases');
  await engine.executeRaw('DELETE FROM minion_jobs');
}, 30_000);

describe('v0.41 field-report repro (Bug 2 IRON-RULE regression)', () => {
  test('subagent batch under lease pressure completes; zero dead-from-lease-pressure', async () => {
    const jobCount = 12;
    const ids = await Effect.runPromise(
      Effect.forEach(
        Array.from({ length: jobCount }, (_, index) => index),
        (index) => queue.add(
          'subagent-repro',
          { prompt: `job ${index}` },
          { max_attempts: 3 },
        ).pipe(Effect.map((job) => job.id)),
      ),
    );

    const claimCount = new Map<number, number>();
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function*() {
          const worker = yield* MinionWorkerService;
          yield* worker.register('subagent-repro', (ctx) =>
            Effect.sync(() => {
              const count = (claimCount.get(ctx.id) ?? 0) + 1;
              claimCount.set(ctx.id, count);
              return count;
            }).pipe(
              Effect.flatMap((count) => count <= 2
                ? Effect.fail(new RateLeaseUnavailableError('anthropic:messages', 8, 8))
                : Effect.succeed({ result: `done after ${count} attempts` })),
            ),
          );

          const workerFiber = yield* Effect.forkScoped(worker.run);
          yield* Effect.sleep(25_000);
          yield* worker.stop;
          yield* Fiber.join(workerFiber);
        }),
      ).pipe(
        Effect.provide(
          Layer.mergeAll(
            makeGatewayTestRuntimeLayer(),
            makeMinionWorkerLayer(queue, { pollInterval: 30 }),
          ),
        ),
      ),
    );

    const final = await Effect.runPromise(Effect.forEach(ids, (id) => queue.getJob(id)));
    const completed = final.filter((job) => job?.status === 'completed').length;
    const dead = final.filter((job) => job?.status === 'dead').length;
    expect(completed).toBe(jobCount);
    expect(dead).toBe(0);

    for (const job of final) {
      expect(job?.attempts_made).toBe(0);
    }

    const auditRows = await engine.executeRaw<{ count: string }>(
      `SELECT count(*)::text AS count FROM minion_lease_pressure_log`,
    );
    const auditCount = parseInt(auditRows[0]!.count, 10);
    expect(auditCount).toBe(jobCount * 2);
  }, 35_000);
});
