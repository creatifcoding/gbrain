import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { Effect, Layer, Redacted } from 'effect';

import { AiProviderAdapter, makeAiGatewayLayer, type AiProviderAdapterService } from '../src/core/ai/gateway.ts';
import { makeBudgetTrackerLayer } from '../src/core/budget/budget-tracker.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { runChronicleEval } from '../src/eval/chronicle/harness.ts';

const gatewayLayer = makeAiGatewayLayer({
  embedding_model: 'openai:text-embedding-3-large',
  credentials: Redacted.make({ OPENAI_API_KEY: 'chronicle-test' }),
}).pipe(
  Layer.provide(Layer.succeed(AiProviderAdapter)({
    embed: async (_config, texts) => texts.map(() => Float32Array.of(0)),
    embedMultimodal: async (_config, inputs) => inputs.map(() => Float32Array.of(0)),
    chat: async () => ({ text: '', blocks: [], stopReason: 'end', model: 'test', providerId: 'test', usage: { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0 } }),
    expand: async () => [],
    toolLoop: async () => ({ finalText: '', totalTurns: 0, totalUsage: { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0 }, stopReason: 'end', messages: [] }),
    rerank: async () => [],
  } satisfies AiProviderAdapterService)),
  Layer.provide(makeBudgetTrackerLayer({ label: 'chronicle-eval-test' })),
);

let engine: PGLiteEngine;
beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({ database_url: '' });
  await engine.initSchema();
}, 30_000);
afterAll(async () => { await engine.disconnect(); });

describe('runChronicleEval', () => {
  test('scores a perfect 6/6 on the synthetic corpus (the value proof)', async () => {
    const result = await Effect.runPromise(runChronicleEval(engine).pipe(Effect.provide(gatewayLayer)));
    const failed = result.tasks.filter((task) => !task.passed).map((task) => `${task.id}: ${task.detail}`);
    expect(failed).toEqual([]);
    expect(result.score).toBe(1);
    expect(result.total).toBe(6);
  });
});
