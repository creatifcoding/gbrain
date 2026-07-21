import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { Effect, Fiber } from 'effect';

import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { MinionQueueService, makeMinionQueueLayer } from '../src/core/minions/effect-services.ts'
import { makeMinionWorkerService } from '../src/core/minions/worker-effect.ts';
import { makeGatewayTestRuntimeLayer } from './helpers/ai-gateway.ts';

let engine: PGLiteEngine;

const run = <A, E, R>(program: Effect.Effect<A, E, R>) =>
  Effect.runPromise(program.pipe(Effect.provide(makeGatewayTestRuntimeLayer())) as Effect.Effect<A, E, never>);

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
}, 30_000);

afterAll(async () => {
  await engine.disconnect();
});

const startAndStop = () => run(Effect.scoped(Effect.gen(function*() {
  const worker = yield* makeMinionWorkerService(yield* MinionQueueService, {
    queue: 'test-no-disconnect',
    pollInterval: 1,
  });
  yield* worker.register('noop', () => Effect.succeed({ ok: true }));
  const fiber = yield* Effect.forkScoped(worker.run);
  yield* Effect.sleep(25);
  yield* worker.stop;
  yield* Fiber.join(fiber);
})));

describe('Effect worker engine-ownership invariant', () => {
  test('stopping a worker does not call engine.disconnect()', async () => {
    const disconnectSpy = spyOn(engine, 'disconnect');
    await startAndStop();
    expect(disconnectSpy).not.toHaveBeenCalled();
    disconnectSpy.mockRestore();
  });

  test('the caller-owned engine remains usable after the worker scope completes', async () => {
    await startAndStop();
    const rows = await engine.executeRaw('SELECT 1 as ok');
    expect(rows.length).toBe(1);
    expect(rows[0]).toEqual({ ok: 1 });
  });
});
