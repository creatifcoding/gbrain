import { Effect } from 'effect';
import { beforeEach, describe, expect, test } from 'bun:test';

import {
  parseFallbackMessages,
  runLlmFallback,
  sampleFallbackBody,
} from '../../src/core/conversation-parser/llm-fallback.ts';
import { _resetLlmCacheForTests } from '../../src/core/conversation-parser/llm-base.ts';
import { makeChatResult } from './helpers.ts';

beforeEach(() => {
  _resetLlmCacheForTests();
});

describe('runLlmFallback', () => {
  test('parses LLM JSON output', () => {
    const result = Effect.runSync(runLlmFallback({
      modelStr: 'claude-haiku-4-5',
      body: 'some-novel-chat-format',
      chatTransport: () => Effect.succeed(makeChatResult(JSON.stringify([
        { speaker: 'Alice', timestamp: '2024-03-15T18:37:00Z', text: 'hello' },
        { speaker: 'Bob', timestamp: '2024-03-15T18:38:00Z', text: 'world' },
      ]))),
    }));

    expect(result).toEqual([
      { speaker: 'Alice', timestamp: '2024-03-15T18:37:00Z', text: 'hello' },
      { speaker: 'Bob', timestamp: '2024-03-15T18:38:00Z', text: 'world' },
    ]);
  });

  test('returns empty array when the LLM rejects a non-chat body', () => {
    const result = Effect.runSync(runLlmFallback({
      modelStr: 'claude-haiku-4-5',
      body: 'This is just a recipe for cookies. Not a chat log.',
      chatTransport: () => Effect.succeed(makeChatResult('[]')),
    }));

    expect(result).toEqual([]);
  });

  test('fails open on malformed output', () => {
    const result = Effect.runSync(runLlmFallback({
      modelStr: 'claude-haiku-4-5',
      body: 'something',
      chatTransport: () => Effect.succeed(makeChatResult('not JSON')),
    }));

    expect(result).toBeNull();
  });

  test('test transport is deterministic and bypasses provider lookup', () => {
    let calls = 0;
    const result = Effect.runSync(runLlmFallback({
      modelStr: 'claude-haiku-4-5',
      body: 'whatever',
      chatTransport: () => {
        calls++;
        return Effect.succeed(makeChatResult('[]'));
      },
    }));

    expect(result).toEqual([]);
    expect(calls).toBe(1);
  });

  test('uses its content hash cache on a repeated call', () => {
    let calls = 0;
    const options = {
      modelStr: 'claude-haiku-4-5',
      body: 'stable-body-for-cache',
      chatTransport: () => {
        calls++;
        return Effect.succeed(makeChatResult('[{"speaker":"A","timestamp":"2024-01-01T00:00:00Z","text":"x"}]'));
      },
    };

    Effect.runSync(runLlmFallback(options));
    Effect.runSync(runLlmFallback(options));
    expect(calls).toBe(1);
  });

  test('filters malformed message values', () => {
    expect(parseFallbackMessages([
      { speaker: 'Alice', timestamp: '2024-03-15T18:37:00Z', text: 'good' },
      { speaker: 42, timestamp: 'x', text: 'bad shape' },
      { timestamp: '2024-03-15T18:38:00Z', text: 'missing speaker' },
      { speaker: 'Bob', timestamp: '2024-03-15T18:39:00Z', text: 'good2' },
    ])).toEqual([
      { speaker: 'Alice', timestamp: '2024-03-15T18:37:00Z', text: 'good' },
      { speaker: 'Bob', timestamp: '2024-03-15T18:39:00Z', text: 'good2' },
    ]);
  });

  test('samples the first non-empty lines only', () => {
    expect(sampleFallbackBody('one\n\n two \nthree', 2)).toBe('one\n two ');
  });
});
