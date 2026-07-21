import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { Effect } from 'effect';

import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { MinionQueueService, makeMinionQueueLayer } from '../src/core/minions/effect-services.ts'
import { makeMinionWorkerService } from '../src/core/minions/worker-effect.ts';
import { registerBuiltinHandlers } from '../src/commands/jobs.ts';

let engine: PGLiteEngine;
let registeredNames: ReadonlyArray<string>;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  registeredNames = await Effect.runPromise(
    Effect.gen(function*() {
      const worker = yield* makeMinionWorkerService(yield* MinionQueueService, { queue: 'test' });
      yield* registerBuiltinHandlers(worker, engine, { quiet: true });
      return yield* worker.registeredNames;
    }).pipe(Effect.provide(makeMinionQueueLayer(engine))),
  );
}, 30_000);

afterAll(async () => {
  await engine.disconnect();
});

describe('registerBuiltinHandlers', () => {
  test('registers every canonical Effect handler', () => {
    expect(registeredNames).toEqual(expect.arrayContaining([
      'sync',
      'embed',
      'lint',
      'import',
      'extract',
      'backlinks',
      'autopilot-cycle',
      'subagent',
      'subagent_aggregator',
    ]));
  });

  test('has no duplicate registrations', () => {
    expect(new Set(registeredNames).size).toBe(registeredNames.length);
  });
});
