/**
 * v0.41.6.0 D1 — embedding credential preflight.
 *
 * Pure-function tests use explicit immutable gateway configurations. No
 * credential or gateway configuration survives a test boundary.
 */
import { describe, test, expect } from 'bun:test';
import {
  validateEmbeddingCreds,
  formatEmbeddingCredsError,
  EmbeddingCredentialError,
} from '../src/core/embed-preflight.ts';
import { makeGatewayTestConfig } from './helpers/ai-gateway.ts';
import type { GatewayTestConfig } from './helpers/ai-gateway.ts';
import type { AIGatewayConfig } from '../src/core/ai/types.ts';

function baseConfig(overrides: GatewayTestConfig = {}): AIGatewayConfig {
  return makeGatewayTestConfig({
    embedding_model: 'openai:text-embedding-3-small',
    embedding_dimensions: 1536,
    chat_model: 'anthropic:claude-sonnet-4-6',
    expansion_model: 'anthropic:claude-haiku-4-5',
    credentials: {},
    ...overrides,
  });
}

describe('formatEmbeddingCredsError — user_provided_dims_unset (#1292/D6)', () => {
  test('names the dimension fix, not a model fix', () => {
    const msg = formatEmbeddingCredsError({
      ok: false,
      reason: 'user_provided_dims_unset',
      model: 'litellm:bge-large',
      provider: 'litellm',
      recipeId: 'litellm',
    });
    expect(msg).toMatch(/dimension/i);
    // Points at the ACCEPTED remediation, not the hard-rejected `config set`
    // (config.ts refuses to write embedding_dimensions — a schema-sizing field).
    expect(msg).toMatch(/gbrain init --embedding-dimensions/);
    expect(msg).not.toMatch(/config set embedding_dimensions/);
  });
});

function expectCredentialError(config: AIGatewayConfig): EmbeddingCredentialError {
  let caught: unknown;
  try {
    validateEmbeddingCreds(config);
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(EmbeddingCredentialError);
  return caught as EmbeddingCredentialError;
}

describe('validateEmbeddingCreds', () => {
  test('passes when OPENAI_API_KEY is present and openai model is configured', () => {
    expect(() => validateEmbeddingCreds(baseConfig({
      credentials: { OPENAI_API_KEY: 'sk-test' },
    }))).not.toThrow();
  });

  test('throws EmbeddingCredentialError with reason=missing_env when OPENAI_API_KEY is unset', () => {
    const error = expectCredentialError(baseConfig());
    expect(error.diagnosis.ok).toBe(false);
    if (!error.diagnosis.ok && error.diagnosis.reason === 'missing_env') {
      expect(error.diagnosis.missingEnvVars).toEqual(['OPENAI_API_KEY']);
      expect(error.diagnosis.provider).toBe('openai');
    } else {
      expect(error.diagnosis).toEqual(expect.objectContaining({ reason: 'missing_env' }));
    }
  });

  test('throws missing_env for voyage when VOYAGE_API_KEY is unset', () => {
    const error = expectCredentialError(baseConfig({
      embedding_model: 'voyage:voyage-3-large',
    }));
    if (!error.diagnosis.ok && error.diagnosis.reason === 'missing_env') {
      expect(error.diagnosis.missingEnvVars).toEqual(['VOYAGE_API_KEY']);
      expect(error.diagnosis.provider).toBe('voyage');
    } else {
      expect(error.diagnosis).toEqual(expect.objectContaining({ reason: 'missing_env' }));
    }
  });

  test('throws missing_env for google when GOOGLE_GENERATIVE_AI_API_KEY is unset', () => {
    const error = expectCredentialError(baseConfig({
      embedding_model: 'google:text-embedding-004',
    }));
    if (!error.diagnosis.ok && error.diagnosis.reason === 'missing_env') {
      expect(error.diagnosis.missingEnvVars).toEqual(['GOOGLE_GENERATIVE_AI_API_KEY']);
    } else {
      expect(error.diagnosis).toEqual(expect.objectContaining({ reason: 'missing_env' }));
    }
  });

  test('throws no_touchpoint when configured embedding_model points at anthropic', () => {
    const error = expectCredentialError(baseConfig({
      embedding_model: 'anthropic:claude-3-5-sonnet',
      credentials: { ANTHROPIC_API_KEY: 'sk-ant-test' },
    }));
    expect(error.diagnosis).toEqual(expect.objectContaining({ ok: false, reason: 'no_touchpoint' }));
  });

  test('throws unknown_provider when embedding_model uses unknown provider', () => {
    const error = expectCredentialError(baseConfig({ embedding_model: 'fakeprovider:embed-1' }));
    expect(error.diagnosis).toEqual(expect.objectContaining({ ok: false, reason: 'unknown_provider' }));
  });

  test('uses the default model when a configuration has no model override', () => {
    const error = expectCredentialError(makeGatewayTestConfig({
      embedding_model: undefined,
      credentials: {},
    }));
    expect(error.diagnosis).toEqual(expect.objectContaining({
      ok: false,
      reason: 'missing_env',
      model: 'zeroentropyai:zembed-1',
    }));
  });
});

describe('formatEmbeddingCredsError', () => {
  test('missing_env produces paste-ready hint naming the env var + --no-embed option', () => {
    const error = expectCredentialError(baseConfig());
    expect(error.userMessage).toContain('OPENAI_API_KEY');
    expect(error.userMessage).toContain('--no-embed');
    expect(error.userMessage).toContain('export OPENAI_API_KEY');
  });

  test('openai-missing message suggests switching to voyage (not openai)', () => {
    const error = expectCredentialError(baseConfig());
    expect(error.userMessage).toContain('voyage');
    expect(error.userMessage).not.toMatch(/Switch providers:.*openai:/);
  });

  test('voyage-missing message suggests switching to openai', () => {
    const error = expectCredentialError(baseConfig({ embedding_model: 'voyage:voyage-3-large' }));
    expect(error.userMessage).toContain('VOYAGE_API_KEY');
    expect(error.userMessage).toContain('openai:text-embedding-3-small');
  });

  test('ok diagnosis returns an empty string', () => {
    expect(formatEmbeddingCredsError({
      ok: true, model: 'openai:text-embedding-3-small', provider: 'openai', recipeId: 'openai',
    })).toBe('');
  });
});
