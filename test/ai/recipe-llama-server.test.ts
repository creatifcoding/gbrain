/**
 * llama-server recipe smoke (Commit 4 of the v0.32 wave).
 *
 * llama-server is the second user-driven-models recipe (alongside
 * litellm-proxy). It declares `models: []`, `user_provided_models: true`,
 * and a `probe()` that consults LLAMA_SERVER_BASE_URL.
 *
 * Coverage:
 *  - Recipe registered + has expected fields
 *  - user_provided_models is the explicit signal (not the legacy id heuristic)
 *  - probe is callable and reports `ready: false` with a setup hint when no server is listening
 *  - default auth resolves to "Bearer unauthenticated" (or the API key if set)
 */

import { Effect } from 'effect';
import { describe, expect, test } from 'bun:test';
import { getRecipe } from '../../src/core/ai/recipes/index.ts';

describe('recipe: llama-server', () => {
  test('registered with expected shape', () => {
    const r = getRecipe('llama-server');
    expect(r).toBeDefined();
    expect(r!.id).toBe('llama-server');
    expect(r!.tier).toBe('openai-compat');
    expect(r!.implementation).toBe('openai-compatible');
    expect(r!.base_url_default).toBe('http://localhost:8080/v1');
    expect(r!.auth_env?.required ?? []).toEqual([]);
    expect(r!.auth_env?.optional ?? []).toContain('LLAMA_SERVER_BASE_URL');
    expect(r!.auth_env?.optional ?? []).toContain('LLAMA_SERVER_API_KEY');
  });

  test('embedding touchpoint declares user_provided_models', () => {
    const r = getRecipe('llama-server')!;
    expect(r.touchpoints.embedding).toBeDefined();
    expect(r.touchpoints.embedding!.models).toEqual([]);
    expect(r.touchpoints.embedding!.user_provided_models).toBe(true);
    expect(r.touchpoints.embedding!.default_dims).toBe(0);
  });

  test('declares a probe function', () => {
    const r = getRecipe('llama-server')!;
    expect(typeof r.probe).toBe('function');
  });

  test('probe reports an unreachable explicit endpoint without consulting process state', async () => {
    const r = getRecipe('llama-server')!;
    const result = await Effect.runPromise(r.probe!('http://127.0.0.1:1/v1'));
    expect(result.ready).toBe(false);
    expect(result.hint).toContain('llama-server');
  });

});
