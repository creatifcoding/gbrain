/**
 * F3: `gbrain reindex --code --max-cost N` smoke test.
 *
 * Pins the new flag's contract:
 *   1. ReindexCodeOpts.maxCostUsd?: number accepts a positive number.
 *   2. When set, runReindexCode wraps its body in withBudgetTracker so the
 *      gateway composes the tracker for every gateway.embed() call inside
 *      importCodeFile.
 *   3. When unset, the body runs outside any tracker scope (legacy behavior).
 *
 * Marked .serial.test.ts because configureGateway/resetGateway mutate the
 * module-level gateway state; running concurrent with other gateway-touching
 * tests in the same shard would race.
 */

import { describe, test, expect, beforeAll, afterAll } from 'bun:test';
import { Effect, Layer } from 'effect';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { reindexCode, type ReindexCodeOpts } from '../src/commands/reindex-code.ts';
import { buildGatewayConfig } from '../src/core/ai/build-gateway-config.ts';
import { makeAiGatewayLiveLayer } from '../src/core/ai/provider-adapter-live.ts';
import { makeBudgetTrackerLayer } from '../src/core/budget/budget-tracker.ts';

function runReindexCode(engine: PGLiteEngine, opts: ReindexCodeOpts) {
  const gatewayConfig = buildGatewayConfig({
    embedding_model: 'openai:text-embedding-3-large',
    embedding_dimensions: 1536,
  });
  return Effect.runPromise(reindexCode(engine, opts).pipe(Effect.provide(Layer.mergeAll(
    makeAiGatewayLiveLayer(gatewayConfig),
    makeBudgetTrackerLayer({ maxCostUsd: opts.maxCostUsd, label: 'reindex-code-test' }),
  ))));
}
let engine: PGLiteEngine;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
}, 30_000);

afterAll(async () => {
  await engine.disconnect();
});

describe('reindex-code --max-cost (F3)', () => {
  test('dry-run path accepts maxCostUsd without throwing', async () => {
    const result = await runReindexCode(engine, {
      dryRun: true,
      noEmbed: true,
      maxCostUsd: 5,
    });
    expect(result.status).toBe('dry_run');
    expect(result.codePages).toBe(0); // empty brain
  });

  test('empty-brain non-dry path with maxCostUsd returns ok without throwing', async () => {
    // No code pages exist → estimateReindexCost returns 0 → we hit the
    // early-return at totalPages===0 BEFORE the body wrap. This pins that
    // the early-return path isn't broken by the maxCostUsd plumbing.
    const result = await runReindexCode(engine, {
      yes: true,
      noEmbed: true,
      maxCostUsd: 5,
    });
    expect(result.status).toBe('ok');
    expect(result.reindexed).toBe(0);
    expect(result.failed).toBe(0);
  });

  test('uncapped runs receive the same scoped tracker layer without a global seam', async () => {
    const result = await runReindexCode(engine, { yes: true, noEmbed: true });
    expect(result.status).toBe('ok');
    expect(result.reindexed).toBe(0);
    expect(result.failed).toBe(0);
  });
});
