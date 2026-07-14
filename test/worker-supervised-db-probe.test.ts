import { describe, expect, test } from 'bun:test';
import { Effect, Fiber } from 'effect';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { MinionError } from '../src/core/effect/errors.ts';
import type { MinionQueueEffectService } from '../src/core/minions/effect-services.ts';
import { makeMinionWorkerService, type UnhealthyReason } from '../src/core/minions/worker-effect.ts';
import { makeGatewayTestRuntimeLayer } from './helpers/ai-gateway.ts';

const run = <A, E, R>(program: Effect.Effect<A, E, R>) =>
  Effect.runPromise(program.pipe(Effect.provide(makeGatewayTestRuntimeLayer())) as Effect.Effect<A, E, never>);

const unavailableQueue = (): MinionQueueEffectService => ({
  ensureSchema: () => Effect.void,
  getStats: () => Effect.fail(new MinionError({ reason: 'retryable_connection_failure', operation: 'health_probe', retryable: true })),
  getJobs: () => Effect.succeed([]),
  promoteDelayed: () => Effect.succeed([]),
  claim: () => Effect.succeed(null),
  renewLock: () => Effect.succeed(true),
  completeJob: () => Effect.succeed(null),
  failJob: () => Effect.succeed(null),
  handleStalled: () => Effect.succeed({ requeued: [], dead: [] }),
  handleTimeouts: () => Effect.succeed([]),
  handleWallClockTimeouts: () => Effect.succeed([]),
} as unknown as MinionQueueEffectService);

async function runUntilUnhealthy(supervised: boolean): Promise<UnhealthyReason | null> {
  const previous = process.env.GBRAIN_SUPERVISED;
  if (supervised) process.env.GBRAIN_SUPERVISED = '1';
  else delete process.env.GBRAIN_SUPERVISED;
  try {
    return await run(Effect.scoped(Effect.gen(function*() {
      const worker = yield* makeMinionWorkerService(unavailableQueue(), {
        pollInterval: 1,
        healthCheckInterval: 1,
        dbFailExitAfter: 3,
      });
      yield* worker.register('noop', () => Effect.void);
      const fiber = yield* Effect.forkScoped(worker.run);
      yield* Fiber.join(fiber);
      return (yield* worker.health).unhealthy;
    })));
  } finally {
    if (previous === undefined) delete process.env.GBRAIN_SUPERVISED;
    else process.env.GBRAIN_SUPERVISED = previous;
  }
}

describe('supervised worker DB self-defense', () => {
  test('a supervised worker with a failed queue probe reports db_dead', async () => {
    expect((await runUntilUnhealthy(true))?.reason).toBe('db_dead');
  });

  test('an unsupervised worker with a failed queue probe also reports db_dead', async () => {
    expect((await runUntilUnhealthy(false))?.reason).toBe('db_dead');
  });

  test('keeps liveness probing under supervision while reserving stall checks for unsupervised mode', () => {
    const source = readFileSync(join(import.meta.dir, '..', 'src/core/minions/worker-effect.ts'), 'utf8');
    expect(source).toMatch(/const dbLive = yield\* queue\.getStats/);
    expect(source).toMatch(/if \(!dbLive\)[\s\S]*?reason: 'db_dead'/);
    expect(source).toMatch(/if \(process\.env\.GBRAIN_SUPERVISED === '1'\) return/);
  });
});
