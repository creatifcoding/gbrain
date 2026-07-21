import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { Effect } from 'effect';

import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { MinionQueueService, makeMinionQueueLayer, type MinionQueueEffectService } from '../src/core/minions/effect-services.ts'
import { MinionWaitError, waitForCompletion, __testing } from '../src/core/minions/wait-for-completion.ts';

let engine: PGLiteEngine;
let queue: MinionQueueEffectService;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({ database_url: '' });
  await engine.initSchema();
  queue = await Effect.runPromise(Effect.gen(function* () { return yield* MinionQueueService; }).pipe(Effect.provide(makeMinionQueueLayer(engine))));
}, 60_000);

afterAll(async () => {
  await engine.disconnect();
});

beforeEach(async () => {
  await engine.executeRaw('DELETE FROM minion_jobs');
});

describe('waitForCompletion Effect contract', () => {
  test('terminal states stay exhaustive', () => {
    expect(__testing.TERMINAL_STATES).toEqual(['completed', 'failed', 'dead', 'cancelled']);
  });

  test('returns completed jobs without waiting a poll cycle', async () => {
    const job = await Effect.runPromise(queue.add('t', {}));
    const claimed = await Effect.runPromise(queue.claim('tok', 30_000, 'default', ['t']));
    await Effect.runPromise(queue.completeJob(claimed!.id, 'tok', { ok: true }));

    const started = Date.now();
    const terminal = await Effect.runPromise(waitForCompletion(queue, job.id, { pollMs: 500 }));
    expect(terminal.status).toBe('completed');
    expect(Date.now() - started).toBeLessThan(300);
  });

  test('returns every pre-terminal state without scheduling a timer', async () => {
    const job = await Effect.runPromise(queue.add('t', {}));
    const claimed = await Effect.runPromise(queue.claim('tok', 30_000, 'default', ['t']));
    await Effect.runPromise(queue.failJob(claimed!.id, 'tok', 'boom', 'failed'));

    const terminal = await Effect.runPromise(waitForCompletion(queue, job.id, { pollMs: 1 }));
    expect(terminal.status).toBe('failed');
  });

  test('fails missing jobs with a schema-backed identity', async () => {
    const error = await Effect.runPromise(waitForCompletion(queue, 99_999, {
      pollMs: 10,
      timeoutMs: 50,
    }).pipe(Effect.catchTag('MinionWaitError', Effect.succeed)));
    expect(error).toBeInstanceOf(MinionWaitError);
    if (!(error instanceof MinionWaitError)) {
      throw new Error('expected MinionWaitError');
    }
    expect(error.reason).toBe('job_not_found');
  });
});
