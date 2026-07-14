import { Effect } from 'effect';
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { AiGateway } from '../src/core/ai/gateway.ts';
import type { EmbedOpts } from '../src/core/ai/gateway-contract.ts';
import { makeGatewayTestLayer } from './helpers/ai-gateway.ts';

type Captured = Omit<EmbedOpts, 'abortSignal'> | undefined;

function run<T>(model: string, program: Effect.Effect<T, unknown, AiGateway>, capture: (options: Captured) => void): Promise<T> {
  return Effect.runPromise(program.pipe(Effect.provide(makeGatewayTestLayer({
    config: {
      embedding_model: model,
      embedding_dimensions: model.startsWith('zeroentropyai:') ? 1280 : 1024,
      credentials: model.startsWith('zeroentropyai:') ? { ZEROENTROPY_API_KEY: 'sk-fake' } : { OPENAI_API_KEY: 'sk-fake' },
    },
    provider: {
      embed: async (_config, texts, options) => {
        capture(options);
        return texts.map(() => new Float32Array(options?.dimensions ?? (model.startsWith('zeroentropyai:') ? 1280 : 1024)));
      },
    },
  }))));
}

function query(text: string) {
  return Effect.gen(function*() { return yield* (yield* AiGateway).embedQuery(text); });
}

function document(text: string) {
  return Effect.gen(function*() { return yield* (yield* AiGateway).embed([text]); });
}

describe('asymmetric encoding contract', () => {
  test('query embedding passes query input type to the provider', async () => {
    let captured: Captured;
    await run('zeroentropyai:zembed-1', query('what does foo bar do?'), options => { captured = options; });
    expect(captured?.inputType).toBe('query');
  });

  test('index embedding leaves input type to the provider document default', async () => {
    let captured: Captured;
    await run('zeroentropyai:zembed-1', document('indexed document'), options => { captured = options; });
    expect(captured?.inputType).toBeUndefined();
  });

  test('symmetric OpenAI query remains an explicit query at the gateway boundary', async () => {
    let captured: Captured;
    await run('openai:text-embedding-3-large', query('hello'), options => { captured = options; });
    expect(captured?.inputType).toBe('query');
  });
});

describe('search read path contract', () => {
  test('hybrid search consumes the scoped AiGateway query operation', () => {
    const source = readFileSync(resolve(process.cwd(), 'src/core/search/hybrid.ts'), 'utf8');
    expect(source).toContain("import { AiGateway } from '../ai/gateway.ts'");
    expect(source).toMatch(/gateway\.embedQuery\s*\(/);
  });

  test('embedding exports Effect operations for document and query paths', () => {
    const source = readFileSync(resolve(process.cwd(), 'src/core/embedding.ts'), 'utf8');
    expect(source).toMatch(/export const embed\s*=/);
    expect(source).toMatch(/export const embedQuery\s*=/);
  });
});
