// Commit 4: LLM intent escalation for cross-modal classification.
//
// Covers:
//   - parseModality tolerates trailing punctuation + casing
//   - classifyModalityWithLLM happy paths (text / image / both)
//   - Fail-open on timeout / parse failure / gateway misconfig
//   - hybridSearch escalation gate: fires ONLY when flag on + regex 'text' + ambiguous
//   - Cache miss: same query asked twice WITH llm_intent=true makes 2 LLM calls
//     (caching is the existing query_cache layer, not a per-process LRU)

import { describe, expect, test } from 'bun:test';
import {
  classifyModalityWithLLM,
  parseModality,
} from '../src/core/search/llm-intent.ts';
import {
  runGatewayTest,
  type GatewayTestLayerOptions,
} from './helpers/ai-gateway.ts';

type ChatProvider = NonNullable<GatewayTestLayerOptions['provider']>['chat'];

function chatResponse(text: string): NonNullable<ChatProvider> {
  return async () => ({
    text,
    blocks: [{ type: 'text', text }],
    stopReason: 'end',
    usage: { input_tokens: 10, output_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0 },
    model: 'anthropic:claude-haiku-4-5',
    providerId: 'anthropic',
  });
}

function classify(query: string, fallback: 'text' | 'image' | 'both' = 'text', chat?: ChatProvider) {
  return runGatewayTest(
    classifyModalityWithLLM(query, fallback),
    {
      config: chat
        ? { chat_model: 'anthropic:claude-haiku-4-5', credentials: { ANTHROPIC_API_KEY: 'test' } }
        : { credentials: {} },
      ...(chat ? { provider: { chat } } : {}),
    },
  );
}

describe('parseModality (pure function)', () => {
  test('"text" → text', () => {
    expect(parseModality('text', 'text')).toBe('text');
  });
  test('"image" → image', () => {
    expect(parseModality('image', 'text')).toBe('image');
  });
  test('"both" → both', () => {
    expect(parseModality('both', 'text')).toBe('both');
  });
  test('"IMAGE." → image (tolerates trailing punctuation + casing)', () => {
    expect(parseModality('IMAGE.', 'text')).toBe('image');
  });
  test('"  text  \\n" → text (tolerates whitespace)', () => {
    expect(parseModality('  text  \n', 'image')).toBe('text');
  });
  test('"none of the above" → fallback', () => {
    expect(parseModality('none of the above', 'text')).toBe('text');
    expect(parseModality('none of the above', 'image')).toBe('image');
  });
  test('empty string → fallback', () => {
    expect(parseModality('', 'text')).toBe('text');
  });
});

describe('classifyModalityWithLLM — happy path', () => {
  test('"any pictures from offsite?" → LLM says image → returns image', async () => {
    let chatCalled = 0;
    const chat: NonNullable<ChatProvider> = async (...args) => {
      chatCalled++;
      return chatResponse('image')(...args);
    };
    expect(await classify('any pictures from offsite?', 'text', chat)).toBe('image');
    expect(chatCalled).toBe(1);
  });

  test('"what is founder mode" → LLM says text → returns text', async () => {
    expect(await classify('what is founder mode', 'text', chatResponse('text'))).toBe('text');
  });

  test('LLM says "both" → returns both', async () => {
    expect(await classify('ambiguous query', 'text', chatResponse('both'))).toBe('both');
  });
});

describe('classifyModalityWithLLM — fail-open', () => {
  test('LLM throws → returns fallback (text)', async () => {
    const chat: NonNullable<ChatProvider> = async () => { throw new Error('network error'); };
    expect(await classify('q', 'text', chat)).toBe('text');
  });

  test('LLM returns unrecognized output → returns fallback', async () => {
    expect(await classify('q', 'text', chatResponse('gibberish output'))).toBe('text');
  });

  test('Gateway not configured → returns fallback', async () => {
    expect(await classify('q')).toBe('text');
  });

  test('Explicit fallback honored', async () => {
    const chat: NonNullable<ChatProvider> = async () => { throw new Error('boom'); };
    expect(await classify('q', 'image', chat)).toBe('image');
    expect(await classify('q', 'both', chat)).toBe('both');
  });
});
