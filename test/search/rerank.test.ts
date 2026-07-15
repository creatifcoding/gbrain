import { describe, expect, test } from 'bun:test';
import { Effect, Layer } from 'effect';
import {
  AiGateway,
  type AiGatewayService,
} from '../../src/core/ai/gateway.ts';
import {
  applyReranker,
  type RerankerOpts,
} from '../../src/core/search/rerank.ts';
import { AiError } from '../../src/core/effect/errors.ts';
import type { SearchResult } from '../../src/core/types.ts';

function result(slug: string, score: number, chunkText: string): SearchResult {
  return {
    slug,
    page_id: 0,
    title: slug,
    type: 'note',
    chunk_text: chunkText,
    chunk_source: 'compiled_truth',
    chunk_id: 0,
    chunk_index: 0,
    score,
    stale: false,
  };
}

function run(
  query: string,
  results: SearchResult[],
  options: RerankerOpts,
  rerank: AiGatewayService['rerank'],
) {
  return Effect.runPromise(
    applyReranker(query, results, options).pipe(
      Effect.provide(Layer.succeed(AiGateway)({ rerank } as unknown as AiGatewayService)),
    ),
  );
}

const options: RerankerOpts = { enabled: true, topNIn: 3, topNOut: null };

function rerankFailure(reason: AiError['reason']): AiError {
  return new AiError({
    reason,
    provider: 'test',
    operation: 'rerank',
    retryable: reason === 'rate_limited' || reason === 'network_failure' || reason === 'timeout',
  });
}

describe('applyReranker', () => {
  test('reorders the head and preserves its reranker scores', async () => {
    const results = [result('a', 1, 'A'), result('b', 0.9, 'B'), result('c', 0.8, 'C')];
    const reordered = await run('q', results, options, () =>
      Effect.succeed([
        { index: 2, relevanceScore: 0.99 },
        { index: 0, relevanceScore: 0.5 },
        { index: 1, relevanceScore: 0.1 },
      ]),
    );
    expect(reordered.map((item) => item.slug)).toEqual(['c', 'a', 'b']);
    expect(reordered[0]?.rerank_score).toBe(0.99);
    expect(reordered[0]?.reranker_delta).toBe(2);
  });

  test('keeps the un-reranked tail in RRF order', async () => {
    const results = [
      result('head-a', 1, 'A'),
      result('head-b', 0.9, 'B'),
      result('tail-a', 0.5, 'C'),
      result('tail-b', 0.4, 'D'),
    ];
    const reordered = await run('q', results, { ...options, topNIn: 2 }, () =>
      Effect.succeed([
        { index: 1, relevanceScore: 0.9 },
        { index: 0, relevanceScore: 0.8 },
      ]),
    );
    expect(reordered.map((item) => item.slug)).toEqual(['head-b', 'head-a', 'tail-a', 'tail-b']);
  });

  test('honors null and finite topNOut semantics', async () => {
    const results = Array.from({ length: 30 }, (_, index) => result(`p${index}`, 1 - index / 100, `p${index}`));
    const rerank: AiGatewayService['rerank'] = (input) =>
      Effect.succeed(input.documents.map((_, index) => ({ index, relevanceScore: 1 - index / 100 })));
    expect((await run('q', results, { ...options, topNIn: 30 }, rerank)).length).toBe(30);
    expect((await run('q', results, { ...options, topNIn: 30, topNOut: 10 }, rerank)).length).toBe(10);
  });

  test.each([
    'authentication_failed',
    'rate_limited',
    'network_failure',
    'timeout',
    'payload_too_large',
    'invalid_response',
  ] as const)(
    'fails open for %s',
    async (reason) => {
      const results = [result('a', 1, 'A'), result('b', 0.5, 'B')];
      const output = await run(
        'q',
        results,
        { ...options, topNIn: 2 },
        () => Effect.fail(rerankFailure(reason)),
      );
      expect(output).toEqual(results);
    },
  );

  test('fails open for a provider failure and empty responses', async () => {
    const results = [result('a', 1, 'A')];
    expect(await run('q', results, options, () => Effect.fail(rerankFailure('invalid_response')))).toEqual(results);
    expect(await run('q', results, options, () => Effect.succeed([]))).toEqual(results);
  });

  test('does not call gateway for disabled or empty search inputs', async () => {
    let calls = 0;
    const rerank: AiGatewayService['rerank'] = () => Effect.sync(() => {
      calls += 1;
      return [];
    });
    const results = [result('a', 1, 'A')];
    expect(await run('q', results, { ...options, enabled: false }, rerank)).toEqual(results);
    expect(await run('q', [], options, rerank)).toEqual([]);
    expect(calls).toBe(0);
  });
});
