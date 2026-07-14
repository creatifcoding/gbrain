import { Redacted } from 'effect';
import { describe, expect, test } from 'bun:test';

import { providerHeaders } from '../../src/core/ai/provider-auth.ts';
import { getRecipe } from '../../src/core/ai/recipes/index.ts';

describe('provider header assembly', () => {
  test('constructs bearer headers only from the explicit redacted credential snapshot', () => {
    const credentials = Redacted.make({
      OPENAI_API_KEY: 'openai-test',
      ZEROENTROPY_API_KEY: 'ze-test',
    });

    expect(providerHeaders('openai', credentials)).toEqual({ Authorization: 'Bearer openai-test' });
    expect(providerHeaders('zeroentropyai', credentials)).toEqual({ Authorization: 'Bearer ze-test' });
    expect(providerHeaders('azure-openai', credentials)).toEqual({ 'api-key': 'openai-test' });
  });

  test('resolves recipe attribution headers from the explicit configuration environment', () => {
    const recipe = getRecipe('openrouter');
    expect(recipe?.resolveDefaultHeaders?.({
      OPENROUTER_REFERER: 'https://example.test',
      OPENROUTER_TITLE: 'test-gbrain',
    })).toEqual({
      'HTTP-Referer': 'https://example.test',
      'X-OpenRouter-Title': 'test-gbrain',
      'X-Title': 'test-gbrain',
    });
  });
});
