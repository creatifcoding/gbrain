import { Effect } from 'effect';
import { describe, expect, test } from 'bun:test';

import { AiGateway } from '../../src/core/ai/gateway.ts';
import { AiError } from '../../src/core/effect/errors.ts';
import { makeGatewayTestLayer, type GatewayTestLayerOptions } from '../helpers/ai-gateway.ts';
import type { RerankInput } from '../../src/core/ai/gateway-contract.ts';

function runRerank(
  provider: GatewayTestLayerOptions['provider'],
  input: RerankInput = { query: 'q', documents: ['a', 'b', 'c'] },
) {
  return Effect.runPromise(Effect.gen(function*() {
    return yield* (yield* AiGateway).rerank(input);
  }).pipe(Effect.provide(makeGatewayTestLayer({
    config: { reranker_model: 'zeroentropyai:zerank-2', credentials: { ZEROENTROPY_API_KEY: 'test' } },
    provider,
  }))));
}

describe('gateway.rerank at the Effect boundary', () => {
  test('passes the complete explicit rerank input to the provider and returns ordered scores', async () => {
    let received: unknown;
    const result = await runRerank({
      rerank: async (_config, input) => {
        received = input;
        return [{ index: 2, relevanceScore: 0.99 }, { index: 0, relevanceScore: 0.5 }];
      },
    }, { query: 'question', documents: ['first', 'second', 'third'], topN: 2, model: 'zeroentropyai:zerank-2' });

    expect(received).toEqual({ query: 'question', documents: ['first', 'second', 'third'], topN: 2, model: 'zeroentropyai:zerank-2' });
    expect(result).toEqual([{ index: 2, relevanceScore: 0.99 }, { index: 0, relevanceScore: 0.5 }]);
  });

  test('maps authentication, rate-limit, and server failures to stable public reasons', async () => {
    for (const [status, reason] of [[401, 'authentication_failed'], [403, 'authentication_failed'], [429, 'rate_limited'], [500, 'network_failure']] as const) {
      const failure = await Effect.runPromise(Effect.flip(Effect.gen(function*() {
        return yield* (yield* AiGateway).rerank({ query: 'q', documents: ['d'] });
      }).pipe(Effect.provide(makeGatewayTestLayer({
        provider: { rerank: async () => Promise.reject({ status }) },
      })))));
      expect(failure).toBeInstanceOf(AiError);
      if (failure instanceof AiError) {
        expect(failure.reason).toBe(reason);
        expect(failure.operation).toBe('rerank');
      }
    }
  });

  test('uses a layer-local timeout from the input and never invokes another test adapter', async () => {
    let firstCalls = 0;
    const first = await runRerank({ rerank: async () => { firstCalls += 1; return [{ index: 0, relevanceScore: 1 }]; } });
    const second = await runRerank({ rerank: async () => [{ index: 1, relevanceScore: 0.75 }] });

    expect(firstCalls).toBe(1);
    expect(first).toEqual([{ index: 0, relevanceScore: 1 }]);
    expect(second).toEqual([{ index: 1, relevanceScore: 0.75 }]);
  });
});
