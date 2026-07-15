import { describe, test, expect, beforeAll, afterAll, beforeEach } from 'bun:test';
import { Effect } from 'effect';

import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { AiGateway } from '../src/core/ai/gateway.ts';
import { makeEmbedBackfillHandler } from '../src/core/minions/handlers/embed-backfill.ts';
import { tryAcquireDbLock } from '../src/core/db-lock.ts';
import { type BudgetTrackerService } from '../src/core/budget/budget-tracker.ts';
import { makeGatewayTestRuntimeLayer } from './helpers/ai-gateway.ts';
import type { EffectMinionJobContext } from '../src/core/minions/types.ts';

let engine: PGLiteEngine;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
}, 30000);

afterAll(async () => {
  await engine.disconnect();
});

beforeEach(async () => {
  await engine.executeRaw('DELETE FROM minion_jobs');
  await engine.executeRaw(`DELETE FROM gbrain_cycle_locks WHERE id LIKE 'gbrain-embed-backfill:%'`);
});

/** Build a minimal EffectMinionJobContext for testing. */
function fakeJob(data: Record<string, unknown>): EffectMinionJobContext {
  return {
    id: 1,
    name: 'embed-backfill',
    data,
    attempts_made: 0,
    updateProgress: () => Effect.void,
    updateTokens: () => Effect.void,
    log: () => Effect.void,
    isActive: () => Effect.succeed(true),
    readInbox: () => Effect.succeed([]),
  };
}

const run = <A, E>(effect: Effect.Effect<A, E, AiGateway | BudgetTrackerService>) => Effect.runPromise(
  effect.pipe(Effect.provide(makeGatewayTestRuntimeLayer({
    budget: { label: 'test:embed-backfill', maxCostUsd: 10 },
  }))),
);

describe('embed-backfill Effect handler', () => {
  test('zero stale chunks completes with an Effect-owned budget service', async () => {
    const result = await run(makeEmbedBackfillHandler(engine)(fakeJob({ sourceId: 'default' })));
    expect(result).toMatchObject({
      status: 'success',
      sourceId: 'default',
      embedded: 0,
      chunksProcessed: 0,
      pagesProcessed: 0,
      spentUsd: 0,
    });
  });

  test('fails inside the returned Effect when sourceId is missing', async () => {
    await expect(run(makeEmbedBackfillHandler(engine)(fakeJob({})))).rejects.toThrow(/sourceId is required/);
  });

  test('fails inside the returned Effect when sourceId is empty', async () => {
    await expect(run(makeEmbedBackfillHandler(engine)(fakeJob({ sourceId: '' })))).rejects.toThrow(/sourceId is required/);
  });

  test('returns already_in_progress when the source lock is held', async () => {
    const lock = await tryAcquireDbLock(engine, 'gbrain-embed-backfill:default', 60);
    expect(lock).not.toBeNull();
    try {
      const result = await run(makeEmbedBackfillHandler(engine)(fakeJob({ sourceId: 'default' })));
      expect(result).toMatchObject({
        status: 'already_in_progress',
        sourceId: 'default',
        embedded: 0,
        spentUsd: 0,
      });
    } finally {
      await lock?.release();
    }
  });

  test('does not contend across source locks', async () => {
    await engine.executeRaw(
      `INSERT INTO sources (id, name, config) VALUES ('other-src', 'other-src', '{"federated":true}') ON CONFLICT (id) DO NOTHING`,
    );

    const lock = await tryAcquireDbLock(engine, 'gbrain-embed-backfill:default', 60);
    expect(lock).not.toBeNull();
    try {
      const result = await run(makeEmbedBackfillHandler(engine)(fakeJob({ sourceId: 'other-src' })));
      expect(result.status).toBe('success');
    } finally {
      await lock?.release();
    }
  });

  test('releases the lock when the Effect completes', async () => {
    await run(makeEmbedBackfillHandler(engine)(fakeJob({ sourceId: 'default' })));
    const lock = await tryAcquireDbLock(engine, 'gbrain-embed-backfill:default', 60);
    expect(lock).not.toBeNull();
    await lock?.release();
  });
});
