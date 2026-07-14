import { describe, expect, test } from 'bun:test';

import { getRecipe, listRecipes } from '../../src/core/ai/recipes/index.ts';

describe('recipe batch-cap declarations', () => {
  test('local and proxy embedding recipes explicitly declare no batch cap', () => {
    for (const id of ['ollama', 'litellm', 'llama-server']) {
      const recipe = getRecipe(id);
      expect(recipe, `recipe missing: ${id}`).toBeDefined();
      expect(recipe?.touchpoints.embedding?.no_batch_cap).toBe(true);
    }
  });

});
