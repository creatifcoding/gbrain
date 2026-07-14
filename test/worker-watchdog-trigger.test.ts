import { describe, expect, test } from 'bun:test';
import { Effect, Fiber } from 'effect';

import type { MinionQueueEffectService } from '../src/core/minions/effect-services.ts';
import { makeMinionWorkerService } from '../src/core/minions/worker-effect.ts';
import { makeGatewayTestRuntimeLayer } from './helpers/ai-gateway.ts';

const MB = 1024 * 1024;
const run = <A, E, R>(program: Effect.Effect<A, E, R>) =>
  Effect.runPromise(program.pipe(Effect.provide(makeGatewayTestRuntimeLayer())) as Effect.Effect<A, E, never>);

const idleQueue = (): MinionQueueEffectService => ({
  ensureSchema: () => Effect.void,
  promoteDelayed: () => Effect.succeed([]),
  claim: () => Effect.succeed(null),
  renewLock: () => Effect.succeed(true),
  completeJob: () => Effect.succeed(null),
  failJob: () => Effect.succeed(null),
  getStats: () => Effect.succeed({}),
  getJobs: () => Effect.succeed([]),
  handleStalled: () => Effect.succeed({ requeued: [], dead: [] }),
  handleTimeouts: () => Effect.succeed([]),
  handleWallClockTimeouts: () => Effect.succeed([]),
} as unknown as MinionQueueEffectService);

describe('Effect worker RSS watchdog', () => {
  test('crossing the cap marks the watchdog and drains the scoped worker', async () => {
    const health = await run(Effect.scoped(Effect.gen(function*() {
      const worker = yield* makeMinionWorkerService(idleQueue(), {
        maxRssMb: 100,
        getRss: () => 500 * MB,
        rssCheckInterval: 1,
        healthCheckInterval: 0,
        pollInterval: 1,
      });
      yield* worker.register('noop', () => Effect.void);
      const fiber = yield* Effect.forkScoped(worker.run);
      yield* Fiber.join(fiber);
      return yield* worker.health;
    })));
    expect(health.rssWatchdogTriggered).toBe(true);
    expect(health.stopping).toBe(true);
  });

  test('a soft-cap crossing warns once and does not drain', async () => {
    const warnings: string[] = [];
    const originalWarn = console.warn;
    console.warn = (...values: unknown[]) => { warnings.push(values.join(' ')); };
    try {
      const health = await run(Effect.scoped(Effect.gen(function*() {
        const worker = yield* makeMinionWorkerService(idleQueue(), {
          maxRssMb: 100,
          getRss: () => 85 * MB,
          rssCheckInterval: 1,
          healthCheckInterval: 0,
          pollInterval: 1,
        });
        yield* worker.register('noop', () => Effect.void);
        const fiber = yield* Effect.forkScoped(worker.run);
        yield* Effect.sleep(10);
        const value = yield* worker.health;
        yield* worker.stop;
        yield* Fiber.join(fiber);
        return value;
      })));
      expect(warnings.filter((warning) => warning.includes('approaching cap')).length).toBe(1);
      expect(warnings.join(' ')).toContain('85%');
      expect(health.rssWatchdogTriggered).toBe(false);
    } finally {
      console.warn = originalWarn;
    }
  });
});
