/**
 * v0.36.0.0 (D6 + C2) — balanced mode bundle now defaults reranker_enabled=true.
 *
 * Pins:
 *  - MODE_BUNDLES.balanced.reranker_enabled === true (the flip)
 *  - applyReranker honors the flag (calls injected rerankerFn)
 *  - Fail-open contract: missing key / network error returns input unchanged
 *  - rerankerFn is called with input_type-equivalent shape for the query path
 */

import { describe, test, expect } from 'bun:test';
import { Effect } from 'effect';
import { MODE_BUNDLES } from '../src/core/search/mode.ts';
import { applyReranker, type RerankerOpts } from '../src/core/search/rerank.ts';
import type { SearchResult } from '../src/core/types.ts';
import { runGatewayTest } from './helpers/ai-gateway.ts';

describe('Mode bundle defaults (D6)', () => {
  test('balanced.reranker_enabled is true (the v0.36.0.0 flip)', () => {
    expect(MODE_BUNDLES.balanced.reranker_enabled).toBe(true);
  });

  test('balanced reranker model is zeroentropyai:zerank-2', () => {
    expect(MODE_BUNDLES.balanced.reranker_model).toBe('zeroentropyai:zerank-2');
  });

  test('conservative reranker stays off (cheap tier)', () => {
    expect(MODE_BUNDLES.conservative.reranker_enabled).toBe(false);
  });

  test('tokenmax reranker still on', () => {
    expect(MODE_BUNDLES.tokenmax.reranker_enabled).toBe(true);
  });
});

function makeResults(n: number): SearchResult[] {
  const out: SearchResult[] = [];
  for (let i = 0; i < n; i++) {
    out.push({
      slug: `doc/${i}`,
      page_id: i + 1,
      title: `Doc ${i}`,
      type: 'note',
      chunk_text: `This is doc ${i}, an example chunk text for rerank testing.`,
      chunk_source: 'compiled_truth',
      chunk_id: i + 100,
      chunk_index: 0,
      score: 1 / (i + 1),
      stale: false,
    });
  }
  return out;
}

describe('applyReranker — fail-open contract (D6 + R8)', () => {
  test('reranker disabled: passthrough', async () => {
    const results = makeResults(5);
    const opts: RerankerOpts = { enabled: false, topNIn: 30, topNOut: null };
    const out = await Effect.runPromise(applyReranker('test query', results, opts));
    expect(out).toEqual(results);
  });

  test('reranker enabled + thrown error: returns input order unchanged', async () => {
    const results = makeResults(5);
    const out = await runGatewayTest(
      applyReranker('test query', results, { enabled: true, topNIn: 30, topNOut: null }),
      { provider: { rerank: async () => { throw { reason: 'auth' }; } } },
    );
    expect(out.map(r => r.slug)).toEqual(results.map(r => r.slug));
  });

  test('reranker enabled + happy path: reorders by relevance_score', async () => {
    const results = makeResults(3);
    const out = await runGatewayTest(
      applyReranker('test query', results, { enabled: true, topNIn: 30, topNOut: null }),
      { provider: { rerank: async () => [
        { index: 2, relevanceScore: 0.95 },
        { index: 1, relevanceScore: 0.50 },
        { index: 0, relevanceScore: 0.10 },
      ] } },
    );
    expect(out.map(r => r.slug)).toEqual(['doc/2', 'doc/1', 'doc/0']);
  });

  test('empty results: passthrough (no upstream call)', async () => {
    let called = false;
    const out = await runGatewayTest(
      applyReranker('test query', [], { enabled: true, topNIn: 30, topNOut: null }),
      { provider: { rerank: async () => { called = true; return []; } } },
    );
    expect(out).toEqual([]);
    expect(called).toBe(false);
  });

  test('preserves un-reranked tail past topNIn (recall protection)', async () => {
    const results = makeResults(10);
    const out = await runGatewayTest(
      applyReranker('test query', results, { enabled: true, topNIn: 3, topNOut: null }),
      { provider: { rerank: async () => [
        { index: 2, relevanceScore: 0.99 },
        { index: 0, relevanceScore: 0.50 },
        { index: 1, relevanceScore: 0.10 },
      ] } },
    );
    expect(out.slice(0, 3).map(r => r.slug)).toEqual(['doc/2', 'doc/0', 'doc/1']);
    expect(out.slice(3).map(r => r.slug)).toEqual([
      'doc/3', 'doc/4', 'doc/5', 'doc/6', 'doc/7', 'doc/8', 'doc/9',
    ]);
  });
});

describe('Reranker invocation receives query + documents', () => {
  test('reranker receives query + document texts from top N', async () => {
    const results = makeResults(5);
    let received: { query: string; documents: string[] } | null = null;
    await runGatewayTest(
      applyReranker('what is foo?', results, { enabled: true, topNIn: 3, topNOut: null }),
      { provider: { rerank: async (_config, input) => {
        received = { query: input.query, documents: [...input.documents] };
        return [
          { index: 0, relevanceScore: 0.9 },
          { index: 1, relevanceScore: 0.5 },
          { index: 2, relevanceScore: 0.1 },
        ];
      } } },
    );
    expect(received).not.toBeNull();
    expect(received!.query).toBe('what is foo?');
    expect(received!.documents.length).toBe(3);
    expect(received!.documents[0]).toContain('doc 0');
  });
});
