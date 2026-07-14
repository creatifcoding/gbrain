import { Effect } from 'effect';
import { describe, expect, test } from 'bun:test';

import { AiGateway } from '../../src/core/ai/gateway.ts';
import { getRecipe, listRecipes } from '../../src/core/ai/recipes/index.ts';
import { makeGatewayTestLayer } from '../helpers/ai-gateway.ts';

describe('AI recipe registry contracts', () => {
  test('retains the baseline provider recipes', () => {
    const ids = new Set(listRecipes().map((recipe) => recipe.id));
    for (const id of ['anthropic', 'deepseek', 'google', 'groq', 'litellm', 'ollama', 'openai', 'together', 'voyage']) {
      expect(ids.has(id), `missing baseline recipe ${id}`).toBe(true);
    }
  });

  test('makes required embedding credentials observable only through each layer snapshot', async () => {
    for (const recipe of listRecipes()) {
      const embedding = recipe.touchpoints.embedding;
      if (!embedding) continue;
      const model = embedding.models[0] ?? 'user-supplied-model';
      const credentials = Object.fromEntries((recipe.auth_env?.required ?? []).map((key) => [key, 'test-key']));
      const available = await Effect.runPromise(
        Effect.gen(function*() {
          return yield* (yield* AiGateway).isAvailable('embedding');
        }).pipe(Effect.provide(makeGatewayTestLayer({
          config: { embedding_model: `${recipe.id}:${model}`, credentials },
        }))),
      );
      expect(available, `${recipe.id} must see its explicit credential snapshot`).toBe(true);
    }
  });

  test('keeps native providers and Azure auth metadata distinct', () => {
    for (const id of ['openai', 'anthropic', 'google']) {
      const recipe = getRecipe(id);
      expect(recipe?.tier).toBe('native');
      expect(recipe?.resolveAuth).toBeUndefined();
    }
    expect(getRecipe('azure-openai')?.resolveAuth?.({
      AZURE_OPENAI_API_KEY: 'azure-test',
    })).toEqual({ headerName: 'api-key', token: 'azure-test' });
  });

  test('resolves OpenRouter attribution from the explicit configuration environment', () => {
    expect(getRecipe('openrouter')?.resolveDefaultHeaders?.({
      OPENROUTER_REFERER: 'https://fork.example',
      OPENROUTER_TITLE: 'fork',
    })).toEqual({
      'HTTP-Referer': 'https://fork.example',
      'X-OpenRouter-Title': 'fork',
      'X-Title': 'fork',
    });
  });
});
