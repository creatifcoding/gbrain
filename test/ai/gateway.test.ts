import { Effect } from 'effect';
import { describe, expect, test } from 'bun:test';

import { AiGateway } from '../../src/core/ai/gateway.ts';
import { dimsProviderOptions, isValidVoyageOutputDim, VOYAGE_VALID_OUTPUT_DIMS } from '../../src/core/ai/dims.ts';
import { AIConfigError } from '../../src/core/ai/errors.ts';
import { parseModelId, resolveRecipe } from '../../src/core/ai/model-resolver.ts';
import { makeGatewayTestLayer } from '../helpers/ai-gateway.ts';

describe('Effect AI gateway configuration', () => {
  test('uses an explicit layer config for models and dimensions', async () => {
    const layer = makeGatewayTestLayer({
      config: {
        embedding_model: 'google:gemini-embedding-001',
        embedding_dimensions: 768,
        expansion_model: 'anthropic:claude-haiku-4-5-20251001',
        credentials: {
          GOOGLE_GENERATIVE_AI_API_KEY: 'fake',
          ANTHROPIC_API_KEY: 'fake',
        },
      },
    });
    const values = await Effect.runPromise(Effect.gen(function*() {
      const gateway = yield* AiGateway;
      return yield* Effect.all([
        gateway.getEmbeddingModel(),
        gateway.getEmbeddingDimensions(),
        gateway.isAvailable('expansion'),
      ]);
    }).pipe(Effect.provide(layer)));

    expect(values).toEqual(['google:gemini-embedding-001', 768, true]);
  });

  test('applies defaults inside each independently constructed layer', async () => {
    const values = await Effect.runPromise(Effect.gen(function*() {
      const gateway = yield* AiGateway;
      return yield* Effect.all([gateway.getEmbeddingModel(), gateway.getEmbeddingDimensions()]);
    }).pipe(Effect.provide(makeGatewayTestLayer())));
    expect(values).toEqual(['zeroentropyai:zembed-1', 1280]);
  });

  test('selects availability from the layer credential snapshot', async () => {
    const cases = [
      [{ embedding_model: 'openai:text-embedding-3-large', credentials: { OPENAI_API_KEY: 'sk-fake' } }, 'embedding', true],
      [{ embedding_model: 'openai:text-embedding-3-large', credentials: {} }, 'embedding', false],
      [{ embedding_model: 'google:gemini-embedding-001', credentials: { GOOGLE_GENERATIVE_AI_API_KEY: 'fake-google' } }, 'embedding', true],
      [{ embedding_model: 'ollama:nomic-embed-text', credentials: {} }, 'embedding', true],
      [{ embedding_model: 'anthropic:claude-haiku-4-5-20251001', credentials: { ANTHROPIC_API_KEY: 'fake' } }, 'embedding', false],
      [{ expansion_model: 'anthropic:claude-haiku-4-5-20251001', credentials: { ANTHROPIC_API_KEY: 'fake' } }, 'expansion', true],
    ] as const;

    for (const [config, touchpoint, expected] of cases) {
      const available = await Effect.runPromise(Effect.gen(function*() {
        return yield* (yield* AiGateway).isAvailable(touchpoint);
      }).pipe(Effect.provide(makeGatewayTestLayer({ config }))));
      expect(available).toBe(expected);
    }
  });

  test('does not share adapters, credentials, or results between layers', async () => {
    const one = await Effect.runPromise(Effect.gen(function*() {
      return yield* (yield* AiGateway).embed(['one']);
    }).pipe(Effect.provide(makeGatewayTestLayer({
      config: { credentials: { OPENAI_API_KEY: 'first' } },
      provider: { embed: async () => [Float32Array.of(1)] },
    }))));
    const two = await Effect.runPromise(Effect.gen(function*() {
      return yield* (yield* AiGateway).embed(['two']);
    }).pipe(Effect.provide(makeGatewayTestLayer({
      config: { credentials: { OPENAI_API_KEY: 'second' } },
      provider: { embed: async () => [Float32Array.of(2)] },
    }))));

    expect([one[0]?.[0], two[0]?.[0]]).toEqual([1, 2]);
  });
});

describe('gateway provider boundary', () => {
  test('retries a transient provider failure and preserves a successful response', async () => {
    let attempts = 0;
    const vectors = await Effect.runPromise(Effect.gen(function*() {
      return yield* (yield* AiGateway).embed(['retry']);
    }).pipe(Effect.provide(makeGatewayTestLayer({
      provider: {
        embed: async () => {
          attempts += 1;
          if (attempts < 3) throw { status: 500 };
          return [Float32Array.of(3)];
        },
      },
    }))));

    expect(attempts).toBe(3);
    expect(vectors[0]).toEqual(Float32Array.of(3));
  });

  test('splits a payload-too-large batch after bounded provider retries without reordering', async () => {
    const calls: string[] = [];
    const vectors = await Effect.runPromise(Effect.gen(function*() {
      return yield* (yield* AiGateway).embed(['1', '2', '3']);
    }).pipe(Effect.provide(makeGatewayTestLayer({
      provider: {
        embed: async (_config, texts) => {
          calls.push(texts.join(','));
          if (texts.length > 1) throw { status: 413 };
          return [Float32Array.of(Number(texts[0]))];
        },
      },
    }))));

    expect(vectors.map((vector) => vector[0])).toEqual([1, 2, 3]);
    expect(calls).toEqual(['1,2,3', '1,2,3', '1,2,3', '1,2', '1,2', '1,2', '1', '2', '3']);
  });

  test('fails closed when a test forgets to provide a provider transport', async () => {
    const failure = await Effect.runPromise(Effect.flip(Effect.gen(function*() {
      return yield* (yield* AiGateway).embed(['missing']);
    }).pipe(Effect.provide(makeGatewayTestLayer()))));
    expect(failure.reason).toBe('invalid_response');
  });
});

describe('model resolver', () => {
  test('parseModelId splits on first colon', () => {
    expect(parseModelId('openai:text-embedding-3-large')).toEqual({ providerId: 'openai', modelId: 'text-embedding-3-large' });
  });

  test('parseModelId preserves colons in model ids', () => {
    expect(parseModelId('litellm:azure:gpt-4')).toEqual({ providerId: 'litellm', modelId: 'azure:gpt-4' });
  });

  test('parseModelId rejects malformed ids', () => {
    expect(() => parseModelId('openai-text-embedding-3-large')).toThrow(AIConfigError);
    expect(() => parseModelId(':model')).toThrow(AIConfigError);
    expect(() => parseModelId('provider:')).toThrow(AIConfigError);
  });

  test('resolves known providers and rejects unknown providers', () => {
    const { recipe, parsed } = resolveRecipe('openai:text-embedding-3-large');
    expect([recipe.id, parsed.modelId]).toEqual(['openai', 'text-embedding-3-large']);
    expect(() => resolveRecipe('cohere:embed-v3')).toThrow(AIConfigError);
  });
});

describe('dimension provider options', () => {
  test('maps native providers to their provider-specific dimensions option', () => {
    expect(dimsProviderOptions('native-openai', 'text-embedding-3-large', 1536)).toEqual({ openai: { dimensions: 1536 } });
    expect(dimsProviderOptions('native-google', 'gemini-embedding-001', 768)).toEqual({ google: { outputDimensionality: 768 } });
    expect(dimsProviderOptions('native-openai', 'text-embedding-ada-002', 1536)).toBeUndefined();
    expect(dimsProviderOptions('native-anthropic', 'claude-haiku-4-5', 1536)).toBeUndefined();
  });

  test('maps Voyage flexible dimensions and rejects unsupported values', () => {
    expect(dimsProviderOptions('openai-compatible', 'voyage-4-large', 2048)).toEqual({ openaiCompatible: { dimensions: 2048 } });
    expect(dimsProviderOptions('openai-compatible', 'voyage-4-nano', 512)).toBeUndefined();
    expect(() => dimsProviderOptions('openai-compatible', 'voyage-4-large', 1536)).toThrow(AIConfigError);
    expect([...VOYAGE_VALID_OUTPUT_DIMS]).toEqual([256, 512, 1024, 2048]);
    expect([isValidVoyageOutputDim(256), isValidVoyageOutputDim(2048), isValidVoyageOutputDim(1536)]).toEqual([true, true, false]);
  });
});
