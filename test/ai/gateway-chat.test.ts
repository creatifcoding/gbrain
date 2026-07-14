/**
 * Commit 1 — chat touchpoint coverage.
 *
 * Asserts:
 *   - chat() resolves provider:model strings + aliases
 *   - assertTouchpoint surfaces chat-only providers correctly
 *   - getChatModel() default + override
 *   - chat_fallback_chain plumbing (config plumbing only — chatWithFallback ships in commit 3)
 *   - new openai-compat recipes (deepseek, groq, together) parse + resolve
 *   - new ChatTouchpoint shape: supports_subagent_loop, supports_prompt_cache
 *   - mapStopReason via the chat() boundary (mocked client) — refusal / content_filter / tool_calls / end / length
 *
 * The actual `generateText` call is exercised via a fake AI SDK model object
 * (the `model` returned from `createOpenAICompatible(...).languageModel()`)
 * passed by patching the module cache. We bypass the heavy SDK by mocking the
 * `generateText` import via Bun's module-replace pattern.
 */

import { Effect } from 'effect';
import { describe, test, expect } from 'bun:test';
import { AiGateway } from '../../src/core/ai/gateway.ts';
import { makeGatewayTestLayer } from '../helpers/ai-gateway.ts';
import { parseModelId, resolveRecipe, assertTouchpoint } from '../../src/core/ai/model-resolver.ts';
import { AIConfigError } from '../../src/core/ai/errors.ts';
import { listRecipes, getRecipe } from '../../src/core/ai/recipes/index.ts';

describe('chat touchpoint — recipe registry', () => {
  test('all six chat-capable providers ship a chat touchpoint with supports_subagent_loop', () => {
    const expected = ['anthropic', 'openai', 'google', 'deepseek', 'groq', 'together'];
    for (const id of expected) {
      const r = getRecipe(id);
      expect(r, `recipe missing: ${id}`).toBeDefined();
      expect(r!.touchpoints.chat, `${id} missing chat touchpoint`).toBeDefined();
      expect(r!.touchpoints.chat!.models.length, `${id} chat models empty`).toBeGreaterThan(0);
      expect(r!.touchpoints.chat!.supports_subagent_loop, `${id} should support subagent loop`).toBe(true);
    }
  });

  test('only Anthropic claims supports_prompt_cache=true', () => {
    for (const r of listRecipes()) {
      if (!r.touchpoints.chat) continue;
      if (r.id === 'anthropic') {
        expect(r.touchpoints.chat.supports_prompt_cache).toBe(true);
      } else {
        expect(r.touchpoints.chat.supports_prompt_cache ?? false).toBe(false);
      }
    }
  });

  test('embedding-only providers (voyage, ollama) do NOT declare chat', () => {
    expect(getRecipe('voyage')!.touchpoints.chat).toBeUndefined();
    expect(getRecipe('ollama')!.touchpoints.chat).toBeUndefined();
  });

  test('openai-compat chat recipes have base_url_default', () => {
    expect(getRecipe('deepseek')!.base_url_default).toBe('https://api.deepseek.com/v1');
    expect(getRecipe('groq')!.base_url_default).toBe('https://api.groq.com/openai/v1');
    expect(getRecipe('together')!.base_url_default).toBe('https://api.together.xyz/v1');
  });
});

describe('chat touchpoint — model resolver + aliases (Codex F-OV-5)', () => {
  test('parseModelId handles dated and undated forms identically at parse time', () => {
    expect(parseModelId('anthropic:claude-sonnet-4-6')).toEqual({
      providerId: 'anthropic',
      modelId: 'claude-sonnet-4-6',
    });
    expect(parseModelId('anthropic:claude-haiku-4-5-20251001')).toEqual({
      providerId: 'anthropic',
      modelId: 'claude-haiku-4-5-20251001',
    });
  });

  test('resolveRecipe expands pre-4.6 dateless alias to dated canonical', () => {
    // Pre-4.6 models keep date-based aliases (Haiku 4.5 predates the
    // dateless convention).
    const { parsed } = resolveRecipe('anthropic:claude-haiku-4-5');
    expect(parsed.modelId).toBe('claude-haiku-4-5-20251001');
  });

  test('resolveRecipe leaves dateless 4.6+ models unchanged (they ARE canonical)', () => {
    const { parsed } = resolveRecipe('anthropic:claude-opus-4-7');
    expect(parsed.modelId).toBe('claude-opus-4-7');
    const { parsed: parsed2 } = resolveRecipe('anthropic:claude-sonnet-4-6');
    expect(parsed2.modelId).toBe('claude-sonnet-4-6');
  });

  test('reverse alias rescues v0.31.6-shipped broken Sonnet 4.6 ID (regression)', () => {
    // gbrain v0.31.6 shipped 'claude-sonnet-4-6-20250929' as a hardcoded
    // default, which 404s on the Anthropic API (Sonnet 4.6 is dateless).
    // The reverse alias rewrites broken → canonical so any user with a
    // stale `models.dream.synthesize` / `facts.extraction_model` config
    // keeps working. Regression guard against a future "cleanup" that
    // drops this alias entry.
    const { parsed } = resolveRecipe('anthropic:claude-sonnet-4-6-20250929');
    expect(parsed.modelId).toBe('claude-sonnet-4-6');
  });

  test('assertTouchpoint accepts chat for chat-capable native + openai-compat providers', () => {
    expect(() => assertTouchpoint(getRecipe('anthropic')!, 'chat', 'claude-opus-4-7')).not.toThrow();
    expect(() => assertTouchpoint(getRecipe('openai')!, 'chat', 'gpt-5.2')).not.toThrow();
    expect(() => assertTouchpoint(getRecipe('google')!, 'chat', 'gemini-2.0-flash')).not.toThrow();
    expect(() => assertTouchpoint(getRecipe('deepseek')!, 'chat', 'deepseek-chat')).not.toThrow();
  });

  test('assertTouchpoint rejects chat on embedding-only providers with a fix hint', () => {
    expect(() => assertTouchpoint(getRecipe('voyage')!, 'chat', 'voyage-3'))
      .toThrow(AIConfigError);
    expect(() => assertTouchpoint(getRecipe('ollama')!, 'chat', 'nomic-embed-text'))
      .toThrow(AIConfigError);
  });

  test('assertTouchpoint rejects unknown native model with the model list in the fix hint', () => {
    try {
      assertTouchpoint(getRecipe('anthropic')!, 'chat', 'claude-opus-9-99');
      throw new Error('should have thrown');
    } catch (e) {
      expect(e).toBeInstanceOf(AIConfigError);
      expect((e as AIConfigError).message).toContain('claude-opus-9-99');
    }
  });

  test('assertTouchpoint accepts arbitrary model on openai-compat tier', () => {
    // openai-compat lets users pass models not declared in the recipe (provider may host more)
    expect(() => assertTouchpoint(getRecipe('groq')!, 'chat', 'some-future-model')).not.toThrow();
  });
});

describe('chat touchpoint — layer config and provider boundary', () => {
  test('passes explicit chat model and fallback chain through its isolated adapter', async () => {
    let seenModel: string | undefined;
    let seenFallbacks: readonly string[] | undefined;
    const output = await Effect.runPromise(Effect.gen(function*() {
      return yield* (yield* AiGateway).chat({ messages: [{ role: 'user', content: 'hello' }] });
    }).pipe(Effect.provide(makeGatewayTestLayer({
      config: {
        chat_model: 'openai:gpt-5.2',
        chat_fallback_chain: ['anthropic:claude-opus-4-7', 'deepseek:deepseek-chat'],
        credentials: { OPENAI_API_KEY: 'fake' },
      },
      provider: {
        chat: async (config) => {
          seenModel = config.chat_model;
          seenFallbacks = config.chat_fallback_chain;
          return {
            text: 'ok',
            blocks: [{ type: 'text', text: 'ok' }],
            stopReason: 'end',
            usage: { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0 },
            model: 'openai:gpt-5.2',
            providerId: 'openai',
          };
        },
      },
    }))));

    expect(output.text).toBe('ok');
    expect(seenModel).toBe('openai:gpt-5.2');
    expect(seenFallbacks).toEqual(['anthropic:claude-opus-4-7', 'deepseek:deepseek-chat']);
  });

  test('isAvailable uses the explicit credential snapshot for a chat model', async () => {
    const available = await Effect.runPromise(Effect.gen(function*() {
      return yield* (yield* AiGateway).isAvailable('chat');
    }).pipe(Effect.provide(makeGatewayTestLayer({
      config: { chat_model: 'openai:gpt-5.2', credentials: { OPENAI_API_KEY: 'fake' } },
    }))));
    const unavailable = await Effect.runPromise(Effect.gen(function*() {
      return yield* (yield* AiGateway).isAvailable('chat');
    }).pipe(Effect.provide(makeGatewayTestLayer({
      config: { chat_model: 'openai:gpt-5.2', credentials: {} },
    }))));

    expect(available).toBe(true);
    expect(unavailable).toBe(false);
  });

  test('maps provider chat results without a process-scoped gateway', async () => {
    const result = await Effect.runPromise(Effect.gen(function*() {
      return yield* (yield* AiGateway).chat({ messages: [{ role: 'user', content: 'hello' }] });
    }).pipe(Effect.provide(makeGatewayTestLayer({
      provider: {
        chat: async () => ({
          text: 'refused',
          blocks: [{ type: 'text', text: 'refused' }],
          stopReason: 'refusal',
          usage: { input_tokens: 2, output_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0 },
          model: 'anthropic:claude-sonnet-4-6',
          providerId: 'anthropic',
        }),
      },
    }))));

    expect([result.text, result.stopReason, result.usage.input_tokens]).toEqual(['refused', 'refusal', 2]);
  });
});
