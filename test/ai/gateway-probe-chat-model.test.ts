import { Effect } from 'effect';
import { describe, expect, test } from 'bun:test';

import { AiGateway } from '../../src/core/ai/gateway.ts';
import { assertTouchpoint, resolveRecipe } from '../../src/core/ai/model-resolver.ts';
import { makeGatewayTestLayer } from '../helpers/ai-gateway.ts';

const REAL = 'anthropic:claude-sonnet-4-6';

describe('chat model selection', () => {
  test('resolves a registered chat model through the recipe registry', () => {
    const { parsed, recipe } = resolveRecipe(REAL);
    expect(parsed.providerId).toBe('anthropic');
    expect(() => assertTouchpoint(recipe, 'chat', parsed.modelId)).not.toThrow();
  });

  test('rejects unknown provider and model identifiers', () => {
    expect(() => resolveRecipe('bogusprovider:x')).toThrow();
    const { recipe } = resolveRecipe(REAL);
    expect(() => assertTouchpoint(recipe, 'chat', 'claude-bogus-9')).toThrow();
  });

  test('makes chat availability depend on each layer credential snapshot', async () => {
    const available = await Effect.runPromise(
      Effect.gen(function*() {
        return yield* (yield* AiGateway).isAvailable('chat');
      }).pipe(Effect.provide(makeGatewayTestLayer({
        config: { chat_model: REAL, credentials: { ANTHROPIC_API_KEY: 'test-key' } },
      }))),
    );
    const unavailable = await Effect.runPromise(
      Effect.gen(function*() {
        return yield* (yield* AiGateway).isAvailable('chat');
      }).pipe(Effect.provide(makeGatewayTestLayer({
        config: { chat_model: REAL, credentials: {} },
      }))),
    );
    expect(available).toBe(true);
    expect(unavailable).toBe(false);
  });
});
