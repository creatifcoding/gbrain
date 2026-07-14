import { Effect } from 'effect';
import { beforeEach, describe, expect, test } from 'bun:test';

import {
  _resetLlmCacheForTests,
  getLlmCacheStats,
  parseLlmJson,
  probeLlmAvailability,
  runLlmCall,
} from '../../src/core/conversation-parser/llm-base.ts';
import { AiError } from '../../src/core/effect/errors.ts';
import { makeChatResult } from './helpers.ts';

beforeEach(() => {
  _resetLlmCacheForTests();
});

describe('probeLlmAvailability', () => {
  test('returns null without an Anthropic key', () => {
    const previous = process.env.ANTHROPIC_API_KEY;
    delete process.env.ANTHROPIC_API_KEY;
    try {
      expect(probeLlmAvailability('claude-haiku-4-5')).toBeNull();
      expect(probeLlmAvailability('anthropic:claude-haiku-4-5')).toBeNull();
    } finally {
      if (previous === undefined) delete process.env.ANTHROPIC_API_KEY;
      else process.env.ANTHROPIC_API_KEY = previous;
    }
  });

  test('normalizes a configured Anthropic model', () => {
    const previous = process.env.ANTHROPIC_API_KEY;
    process.env.ANTHROPIC_API_KEY = 'test-key';
    try {
      expect(probeLlmAvailability('claude-haiku-4-5')).toBe('anthropic:claude-haiku-4-5');
    } finally {
      if (previous === undefined) delete process.env.ANTHROPIC_API_KEY;
      else process.env.ANTHROPIC_API_KEY = previous;
    }
  });

  test('returns null for an unknown provider', () => {
    expect(probeLlmAvailability('madeup-provider:foo-model')).toBeNull();
  });
});

describe('runLlmCall', () => {
  test('calls the Effect transport, parses, and caches', () => {
    let calls = 0;
    const options = {
      shape: 'fallback' as const,
      modelStr: 'claude-haiku-4-5',
      content: 'hello',
      system: 'test',
      parse: (text: string) => parseLlmJson<{ ok: boolean }>(text),
      chatTransport: () => {
        calls++;
        return Effect.succeed(makeChatResult('{"ok":true}'));
      },
    };

    expect(Effect.runSync(runLlmCall(options))).toEqual({ ok: true });
    expect(Effect.runSync(runLlmCall(options))).toEqual({ ok: true });
    expect(calls).toBe(1);
    expect(getLlmCacheStats()).toEqual({ hits: 1, misses: 1, size: 1 });
  });

  test('fails open when the transport fails', () => {
    const result = Effect.runSync(runLlmCall({
      shape: 'fallback',
      modelStr: 'claude-haiku-4-5',
      content: 'hello',
      system: 'test',
      parse: () => ({}),
      chatTransport: () => Effect.fail(new AiError({
        reason: 'network_failure',
        provider: 'test',
        operation: 'chat',
        retryable: true,
      })),
    }));

    expect(result).toBeNull();
  });

  test('does not cache parse failures', () => {
    let calls = 0;
    const options = {
      shape: 'fallback' as const,
      modelStr: 'claude-haiku-4-5',
      content: 'hello',
      system: 'test',
      parse: () => null,
      chatTransport: () => {
        calls++;
        return Effect.succeed(makeChatResult('garbage'));
      },
    };

    expect(Effect.runSync(runLlmCall(options))).toBeNull();
    expect(Effect.runSync(runLlmCall(options))).toBeNull();
    expect(calls).toBe(2);
  });
});

describe('parseLlmJson', () => {
  test('parses direct and fenced objects', () => {
    expect(parseLlmJson<{ a: number }>('{"a":1}')).toEqual({ a: 1 });
    expect(parseLlmJson<{ a: number }>('```json\n{"a":1}\n```')).toEqual({ a: 1 });
  });

  test('finds embedded objects and arrays', () => {
    expect(parseLlmJson<{ a: number }>('output: {"a":1} done')).toEqual({ a: 1 });
    expect(parseLlmJson<number[]>('output: [1,2,3] done', { array: true })).toEqual([1, 2, 3]);
  });

  test('returns null for invalid values', () => {
    expect(parseLlmJson<unknown>('not json')).toBeNull();
    expect(parseLlmJson<unknown>('')).toBeNull();
  });
});
