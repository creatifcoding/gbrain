import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { Effect } from 'effect';

import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { makeMinionQueueService, type MinionQueueEffectService } from '../src/core/minions/effect-services.ts';
import { MinionWaitError, waitForCompletion, __testing } from '../src/core/minions/wait-for-completion.ts';

let engine: PGLiteEngine;
let queue: MinionQueueEffectService;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({ database_url: '' });
  await engine.initSchema();
  queue = makeMinionQueueService(engine);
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
    const exit = await Effect.runPromiseExit(waitForCompletion(queue, 99_999, { pollMs: 10, timeoutMs: 50 }));
    expect(exit._tag).toBe('Failure');
    if (exit._tag === 'Failure') {
      const error = exit.cause.error;
      expect(error).toBeInstanceOf(MinionWaitError);
      expect((error as MinionWaitError).reason).toBe('job_not_found');
    }
  });
});
