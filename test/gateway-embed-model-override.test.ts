import { Effect } from 'effect';
import { describe, expect, test } from 'bun:test';

import { AiGateway } from '../src/core/ai/gateway.ts';
import type { EmbedOpts } from '../src/core/ai/gateway-contract.ts';
import { makeGatewayTestLayer } from './helpers/ai-gateway.ts';

type Call = { readonly texts: ReadonlyArray<string>; readonly options: Omit<EmbedOpts, 'abortSignal'> | undefined };

function run<T>(
  config: { readonly credentials: Readonly<Record<string, string>> },
  program: Effect.Effect<T, unknown, AiGateway>,
  calls: Call[],
): Promise<T> {
  return Effect.runPromise(program.pipe(Effect.provide(makeGatewayTestLayer({
    config: { embedding_model: 'openai:text-embedding-3-large', embedding_dimensions: 1536, ...config },
    provider: {
      embed: async (_config, texts, options) => {
        calls.push({ texts, options });
        return texts.map(() => new Float32Array(options?.dimensions ?? 1536));
      },
    },
  }))));
}

function query(text: string, options?: Omit<EmbedOpts, 'abortSignal'>) {
  return Effect.gen(function*() {
    return yield* (yield* AiGateway).embedQuery(text, options);
  });
}

function availability(modelOverride?: string) {
  return Effect.gen(function*() {
    return yield* (yield* AiGateway).isAvailable('embedding', modelOverride);
  });
}

describe('embedQuery model overrides', () => {
  test('uses the configured model with no override', async () => {
    const calls: Call[] = [];
    const vector = await run({ credentials: { OPENAI_API_KEY: 'sk-test' } }, query('hello'), calls);
    expect(vector).toHaveLength(1536);
    expect(calls[0]?.options?.embeddingModel).toBeUndefined();
    expect(calls[0]?.texts).toEqual(['hello']);
  });

  test('passes model and dimensions overrides to the scoped provider', async () => {
    const calls: Call[] = [];
    const vector = await run(
      { credentials: { OPENAI_API_KEY: 'sk-test', VOYAGE_API_KEY: 'voy-test' } },
      query('hello', { embeddingModel: 'voyage:voyage-3-large', dimensions: 1024 }),
      calls,
    );
    expect(vector).toHaveLength(1024);
    expect(calls[0]?.options).toMatchObject({ embeddingModel: 'voyage:voyage-3-large', dimensions: 1024, inputType: 'query' });
  });

  test('passes an unrecognized override to the explicit provider boundary', async () => {
    const calls: Call[] = [];
    const vector = await run(
      { credentials: { OPENAI_API_KEY: 'sk-test' } },
      query('hello', { embeddingModel: 'nonexistent:bogus' }),
      calls,
    );
    expect(vector).toHaveLength(1536);
    expect(calls[0]?.options?.embeddingModel).toBe('nonexistent:bogus');
  });
});

describe('availability respects each layer credential snapshot', () => {
  test('reports configured and override models with independent credentials', async () => {
    const calls: Call[] = [];
    await expect(run({ credentials: { OPENAI_API_KEY: 'sk-test', VOYAGE_API_KEY: 'voy-test' } }, availability(), calls)).resolves.toBe(true);
    await expect(run({ credentials: { OPENAI_API_KEY: 'sk-test', VOYAGE_API_KEY: 'voy-test' } }, availability('voyage:voyage-3-large'), calls)).resolves.toBe(true);
    await expect(run({ credentials: { VOYAGE_API_KEY: 'voy-test' } }, availability(), calls)).resolves.toBe(false);
    await expect(run({ credentials: { VOYAGE_API_KEY: 'voy-test' } }, availability('voyage:voyage-3-large'), calls)).resolves.toBe(true);
    await expect(run({ credentials: { OPENAI_API_KEY: 'sk-test' } }, availability('voyage:voyage-3-large'), calls)).resolves.toBe(false);
    await expect(run({ credentials: { OPENAI_API_KEY: 'sk-test' } }, availability('totally:unknown'), calls)).resolves.toBe(false);
  });
});
