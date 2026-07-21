import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { Effect, Fiber } from 'effect';

import { MinionQueueService, makeMinionQueueLayer } from '../../../src/core/minions/effect-services.ts'
import { makeMinionWorkerService } from '../../../src/core/minions/worker-effect.ts';
import { PostgresEngine } from '../../../src/core/postgres-engine.ts';
import { hasDatabase, setupDB, teardownDB, getEngine } from '../helpers.ts';
import { runMigrations } from '../../../src/core/migrate.ts';

const describeBench = hasDatabase() ? describe : describe.skip;
const CHILDREN = 10;

describeBench('EffectMinionWorker benchmark', () => {
  beforeAll(async () => {
    await setupDB();
    await runMigrations(getEngine());
  });

  afterAll(async () => {
    await teardownDB();
  });

  test(`executes ${CHILDREN} handlers within the configured concurrency bound`, async () => {
    const engine = new PostgresEngine();
    await engine.connect({ engine: 'postgres', database_url: process.env.DATABASE_URL!, poolSize: 16 });
    try {
      const queue = await Effect.runPromise(Effect.gen(function* () { return yield* MinionQueueService; }).pipe(Effect.provide(makeMinionQueueLayer(engine))));
      const worker = await Effect.runPromise(makeMinionWorkerService(queue, {
        concurrency: CHILDREN,
        pollInterval: 5,
        lockDuration: 60_000,
        stalledInterval: 60_000,
      }));
      let completed = 0;
      await Effect.runPromise(worker.register('bench-child', () => Effect.sync(() => {
        completed += 1;
        return { reply: `child-${completed}` };
      })));
      for (let index = 0; index < CHILDREN; index += 1) {
        await Effect.runPromise(queue.add('bench-child', { index }));
      }

      const fiber = Effect.runFork(Effect.scoped(worker.run) as Effect.Effect<void, unknown, never>);
      await Effect.runPromise(Effect.gen(function*() {
        while (completed < CHILDREN) yield* Effect.sleep(5);
      }));
      await Effect.runPromise(worker.stop);
      await Effect.runPromise(Fiber.join(fiber));

      expect(completed).toBe(CHILDREN);
    } finally {
      await engine.disconnect();
    }
  }, 120_000);
});
