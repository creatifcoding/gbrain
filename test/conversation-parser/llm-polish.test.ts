import { Effect } from 'effect';
import { beforeEach, describe, expect, test } from 'bun:test';

import { _resetLlmCacheForTests } from '../../src/core/conversation-parser/llm-base.ts';
import { applyPolish, runLlmPolish } from '../../src/core/conversation-parser/llm-polish.ts';
import { makeBudgetTrackerLayer } from '../../src/core/budget/budget-tracker.ts';
import type { MatchedMessage } from '../../src/core/conversation-parser/types.ts';
import { makeChatResult } from './helpers.ts';

const SAMPLE: MatchedMessage[] = [
  { speaker: 'Alice', timestamp: '2024-03-15T18:37:00Z', text: 'hello' },
  { speaker: 'Alice', timestamp: '2024-03-15T18:37:30Z', text: 'continuation' },
  { speaker: 'system', timestamp: '2024-03-15T18:38:00Z', text: 'Bob joined' },
  { speaker: 'Bob', timestamp: '2024-03-15T18:39:00Z', text: 'world (edited)' },
];

beforeEach(() => {
  _resetLlmCacheForTests();
});

describe('applyPolish', () => {
  test('merges, drops, and edits without mutating its input', () => {
    const result = applyPolish(SAMPLE, {
      merge_indices: [[0, 1]],
      drop_indices: [2],
      edits: [{ index: 3, field: 'text', value: 'world' }],
    });

    expect(result.messages).toEqual([
      { speaker: 'Alice', timestamp: '2024-03-15T18:37:00Z', text: 'hello\ncontinuation' },
      { speaker: 'Bob', timestamp: '2024-03-15T18:39:00Z', text: 'world' },
    ]);
    expect(result.delta).toEqual({ merged: 1, dropped: 1, edits: 1 });
    expect(SAMPLE[0].text).toBe('hello');
  });

  test('ignores operations that cannot target an emitted message', () => {
    const result = applyPolish(SAMPLE, {
      merge_indices: [[2, 3]],
      drop_indices: [2],
      edits: [{ index: 2, field: 'text', value: 'ignored' }],
    });

    expect(result.messages).toHaveLength(3);
    expect(result.messages[2].text).toBe('world (edited)');
  });
});

describe('runLlmPolish', () => {
  test('uses a deterministic budget Layer and applies validated LLM operations', () => {
    const result = Effect.runSync(runLlmPolish({
      modelStr: 'claude-haiku-4-5',
      body: 'full body',
      messages: SAMPLE,
      patternId: 'imessage-slack',
      chatTransport: () => Effect.succeed(makeChatResult(JSON.stringify({
        merge_indices: [[0, 1]],
        drop_indices: [2],
        edits: [{ index: 3, field: 'text', value: 'world' }],
      }))),
    }).pipe(Effect.provide(makeBudgetTrackerLayer({ label: 'unit' }))));

    expect(result.messages).toHaveLength(2);
    expect(result.delta).toEqual({ merged: 1, dropped: 1, edits: 1 });
  });

  test('skips without calling the transport when budget headroom is exhausted', () => {
    let calls = 0;
    const result = Effect.runSync(runLlmPolish({
      modelStr: 'claude-haiku-4-5',
      body: 'body',
      messages: SAMPLE,
      patternId: 'imessage-slack',
      chatTransport: () => {
        calls++;
        return Effect.succeed(makeChatResult('{"merge_indices":[],"drop_indices":[],"edits":[]}'));
      },
    }).pipe(Effect.provide(makeBudgetTrackerLayer({ label: 'unit', maxCostUsd: 0.05 }))));

    expect(result.skipped).toBe('headroom');
    expect(result.messages).toBe(SAMPLE);
    expect(calls).toBe(0);
  });

  test('fails open when the LLM returns an invalid operation object', () => {
    const result = Effect.runSync(runLlmPolish({
      modelStr: 'claude-haiku-4-5',
      body: 'body',
      messages: SAMPLE,
      patternId: 'imessage-slack',
      chatTransport: () => Effect.succeed(makeChatResult('{"merge_indices":"bad","drop_indices":[],"edits":[]}')),
    }).pipe(Effect.provide(makeBudgetTrackerLayer({ label: 'unit' }))));

    expect(result.skipped).toBe('provider');
    expect(result.messages).toEqual(SAMPLE);
  });

  test('uses the cache for the same body and pattern', () => {
    let calls = 0;
    const options = {
      modelStr: 'claude-haiku-4-5',
      body: 'stable',
      messages: SAMPLE,
      patternId: 'imessage-slack',
      chatTransport: () => {
        calls++;
        return Effect.succeed(makeChatResult('{"merge_indices":[],"drop_indices":[],"edits":[]}'));
      },
    };
    const layer = makeBudgetTrackerLayer({ label: 'unit' });

    Effect.runSync(runLlmPolish(options).pipe(Effect.provide(layer)));
    Effect.runSync(runLlmPolish(options).pipe(Effect.provide(layer)));
    expect(calls).toBe(1);
  });
});
