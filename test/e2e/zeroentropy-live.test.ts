import { Effect } from 'effect';
import { describe, expect, test } from 'bun:test';

import { AiGateway } from '../../src/core/ai/gateway.ts';
import { embed, embedQuery } from '../../src/core/embedding.ts';
import { makeGatewaySdkTestLayer, runGatewayTest } from '../helpers/ai-gateway.ts';

const API_KEY = process.env.ZEROENTROPY_API_KEY;
const skipAll = !API_KEY;
const ZE_RERANK_TIMEOUT_MS = 25_000;
const ZE_TEST_TIMEOUT_MS = 30_000;

function withZe<T>(
  program: Effect.Effect<T, unknown, AiGateway>,
  dimensions = 2560,
): Promise<T> {
  return runGatewayTest(
    program,
    makeGatewaySdkTestLayer({
      embedding_model: 'zeroentropyai:zembed-1',
      embedding_dimensions: dimensions,
      reranker_model: 'zeroentropyai:zerank-2',
      credentials: { ZEROENTROPY_API_KEY: API_KEY ?? '' },
    }),
  );
}

function requireKey(): boolean {
  if (!skipAll) return true;
  console.warn('[skip] ZEROENTROPY_API_KEY not set');
  return false;
}

describe('ZE live — embed round-trip', () => {
  test('embed(["text"]) returns Float32Array[2560]', async () => {
    if (!requireKey()) return;
    const [vector] = await withZe(embed(['hello world']));
    expect(vector).toBeInstanceOf(Float32Array);
    expect(vector?.length).toBe(2560);
    expect(Array.from(vector ?? []).some(value => value !== 0)).toBe(true);
  });

  test('embedQuery("text") returns Float32Array[2560] (query side)', async () => {
    if (!requireKey()) return;
    const vector = await withZe(embedQuery('what is foo'));
    expect(vector).toBeInstanceOf(Float32Array);
    expect(vector.length).toBe(2560);
    expect(Array.from(vector).some(value => value !== 0)).toBe(true);
  });

  test('embed batch of 3 returns distinct vectors in order', async () => {
    if (!requireKey()) return;
    const vectors = await withZe(embed(['one', 'two', 'three']));
    expect(vectors).toHaveLength(3);
    for (const vector of vectors) {
      expect(vector).toBeInstanceOf(Float32Array);
      expect(vector.length).toBe(2560);
    }
    expect(vectors[0]).not.toEqual(vectors[1]);
    expect(vectors[1]).not.toEqual(vectors[2]);
  });
});

describe('ZE live — rerank round-trip', () => {
  test('rerank returns scores and excludes irrelevant document from first place', async () => {
    if (!requireKey()) return;
    const result = await withZe(Effect.gen(function*() {
      const gateway = yield* AiGateway;
      return yield* gateway.rerank({
        query: 'how does photosynthesis work',
        documents: [
          'Photosynthesis is the process by which plants convert sunlight to energy.',
          'My cat likes to eat tuna fish.',
          'Chlorophyll absorbs red and blue light during photosynthesis.',
        ],
        timeoutMs: ZE_RERANK_TIMEOUT_MS,
      });
    }));
    expect(result).toHaveLength(3);
    for (const entry of result) {
      expect(typeof entry.index).toBe('number');
      expect(entry.relevanceScore).toBeGreaterThanOrEqual(0);
      expect(entry.relevanceScore).toBeLessThanOrEqual(1);
    }
    expect(result[0]?.index).not.toBe(1);
  }, ZE_TEST_TIMEOUT_MS);

  test('rerank topN limits the result set', async () => {
    if (!requireKey()) return;
    const result = await withZe(Effect.gen(function*() {
      const gateway = yield* AiGateway;
      return yield* gateway.rerank({
        query: 'photosynthesis',
        documents: ['photosynthesis a', 'cats b', 'photosynthesis c'],
        topN: 2,
        timeoutMs: ZE_RERANK_TIMEOUT_MS,
      });
    }));
    expect(result.length).toBeLessThanOrEqual(2);
  }, ZE_TEST_TIMEOUT_MS);
});

describe('ZE live — flexible dims', () => {
  test('1280-dim embedding returns Float32Array[1280]', async () => {
    if (!requireKey()) return;
    const [vector] = await withZe(embed(['1280 dim test']), 1280);
    expect(vector?.length).toBe(1280);
  });
});
