import { Effect } from 'effect';
import { describe, expect, test } from 'bun:test';

import { AiGateway } from '../../src/core/ai/gateway.ts';
import { makeGatewayTestLayer } from '../helpers/ai-gateway.ts';

function runQuery(
  text: string,
  config: Parameters<typeof makeGatewayTestLayer>[0]['config'],
  embed: NonNullable<Parameters<typeof makeGatewayTestLayer>[0]['provider']>['embed'],
  options?: { readonly embeddingModel?: string; readonly dimensions?: number; readonly inputType?: 'query' | 'document' },
) {
  return Effect.runPromise(Effect.gen(function*() {
    return yield* (yield* AiGateway).embedQuery(text, options);
  }).pipe(Effect.provide(makeGatewayTestLayer({ config, provider: { embed } }))));
}

describe('embedQuery at the Effect gateway edge', () => {
  test('returns one Float32Array rather than a batch', async () => {
    const result = await runQuery('hello', { embedding_dimensions: 3 }, async () => [Float32Array.of(1, 2, 3)]);
    expect(result).toEqual(Float32Array.of(1, 2, 3));
  });

  test('passes per-call model, dimensions, and input type to the provider adapter', async () => {
    let receivedOptions: unknown;
    const result = await runQuery(
      'query',
      { embedding_model: 'openai:text-embedding-3-large', embedding_dimensions: 1536 },
      async (_config, _texts, options) => {
        receivedOptions = options;
        return [Float32Array.of(9)];
      },
      { embeddingModel: 'voyage:voyage-3-large', dimensions: 1024, inputType: 'query' },
    );

    expect(result[0]).toBe(9);
    expect(receivedOptions).toEqual({ embeddingModel: 'voyage:voyage-3-large', dimensions: 1024, inputType: 'query' });
  });

  test('does not mutate provider options between document and query layers', async () => {
    const received: unknown[] = [];
    const provider = async (_config: unknown, _texts: readonly string[], options: unknown) => {
      received.push(options);
      return [Float32Array.of(1)];
    };
    await runQuery('document', { embedding_dimensions: 1 }, provider, { inputType: 'document' });
    await runQuery('query', { embedding_dimensions: 1 }, provider, { inputType: 'query' });

    expect(received).toEqual([{ inputType: 'document' }, { inputType: 'query' }]);
  });
});
