import { Redacted } from 'effect';
import { describe, expect, test } from 'bun:test';

import { hasAnthropicKey } from '../../src/core/ai/anthropic-key.ts';

describe('hasAnthropicKey', () => {
  test('accepts a configured immutable credential snapshot', () => {
    expect(hasAnthropicKey(Redacted.make({ ANTHROPIC_API_KEY: 'sk-test' }))).toBe(true);
  });

  test('does not use unrelated provider credentials', () => {
    expect(hasAnthropicKey(Redacted.make({ OPENAI_API_KEY: 'sk-test' }))).toBe(false);
  });

  test('does not read mutable process configuration', () => {
    expect(hasAnthropicKey(Redacted.make({}))).toBe(false);
  });
});
