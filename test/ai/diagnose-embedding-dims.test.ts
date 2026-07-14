import { describe, expect, test } from 'bun:test';

import { diagnoseEmbedding } from '../../src/core/ai/gateway.ts';
import { makeGatewayTestConfig } from '../helpers/ai-gateway.ts';

describe('diagnoseEmbedding dimensions-presence guard', () => {
  test('accepts a user-provided model when dimensions are explicit', () => {
    const diagnosis = diagnoseEmbedding(makeGatewayTestConfig({
      embedding_model: 'litellm:bge-large',
      embedding_dimensions: 1024,
      credentials: {},
    }));
    expect(diagnosis.ok).toBe(true);
  });

  test('fails closed when a user-provided model omits dimensions', () => {
    const diagnosis = diagnoseEmbedding(makeGatewayTestConfig({
      embedding_model: 'litellm:bge-large',
      credentials: {},
    }));
    expect(diagnosis).toMatchObject({ ok: false, reason: 'user_provided_dims_unset' });
  });

  test('accepts a fixed-dimension provider without an explicit dimensions override', () => {
    const diagnosis = diagnoseEmbedding(makeGatewayTestConfig({
      embedding_model: 'openai:text-embedding-3-small',
      credentials: { OPENAI_API_KEY: 'test' },
    }));
    expect(diagnosis.ok).toBe(true);
  });
});
