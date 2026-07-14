import { describe, expect, test } from 'bun:test';
import { Effect } from 'effect';

import { fit } from '../../../src/core/diarize/payload-fitter.ts';
import type { ChatResult } from '../../../src/core/ai/gateway.ts';

interface ItemShape { readonly id: string; readonly text: string }
interface StubChat {
  readonly fn: (opts: unknown) => Effect.Effect<ChatResult, Error>;
  readonly state: { calls: number };
}

const fakeEmbed = (text: string) => Effect.sync(() => {
  const vector = new Float32Array(4);
  const seed = (text.length % 7) + 1;
  for (let index = 0; index < vector.length; index += 1) vector[index] = (seed * (index + 1)) % 5;
  return vector;
});

const resultFor = (call: number): ChatResult => ({
  text: `summary-${call}`,
  blocks: [{ type: 'text', text: `summary-${call}` }],
  stopReason: 'end',
  model: 'fake-haiku',
  providerId: 'fake',
  usage: { input_tokens: 100, output_tokens: 50, cache_read_tokens: 0, cache_creation_tokens: 0 },
});

function makeOkChat(): StubChat {
  const state = { calls: 0 };
  return { fn: () => Effect.sync(() => resultFor(++state.calls)), state };
}

function makeFailingChat(failOnCallIndexes: ReadonlySet<number>): StubChat {
  const state = { calls: 0 };
  return {
    fn: () => Effect.sync(() => {
      state.calls += 1;
      if (failOnCallIndexes.has(state.calls)) throw new Error(`fake provider error on call ${state.calls}`);
      return resultFor(state.calls);
    }),
    state,
  };
}

const wrapSummary = (summary: string): ItemShape => ({ id: 'summary', text: summary });
const options = (items: ReadonlyArray<ItemShape>, chat: StubChat, overrides: Partial<{ parallelism: number; min_success_ratio: number }> = {}) => ({
  items,
  strategy: 'summarize' as const,
  maxTokensPerCall: 1000,
  estimateTokens: (item: ItemShape) => item.text.length,
  embedFn: fakeEmbed,
  chatFn: chat.fn,
  itemToText: (item: ItemShape) => item.text,
  summaryToItem: wrapSummary,
  parallelism: 4,
  ...overrides,
});
const corpus = () => Array.from({ length: 20 }, (_, index): ItemShape => ({ id: String(index), text: `item-${index}` }));
const run = <A, E>(effect: Effect.Effect<A, E, never>) => Effect.runPromise(effect);

describe('fit summarize', () => {
  test('preserves a complete, bounded cluster result', async () => {
    const chat = makeOkChat();
    const result = await run(fit(options(corpus(), chat)));
    expect(result.dropped).toBe(0);
    expect(result.degraded).toBe(false);
    expect(result.success_ratio).toBe(1);
    expect(result.fitted).toHaveLength(5);
    expect(chat.state.calls).toBe(5);
  });

  test('captures partial failures without failing the whole fitting operation', async () => {
    const result = await run(fit(options(corpus(), makeFailingChat(new Set([3])))));
    expect(result.dropped).toBe(1);
    expect(result.success_ratio).toBeCloseTo(0.8, 6);
    expect(result.degraded).toBe(false);
    expect(result.fitted).toHaveLength(4);
  });

  test('marks results degraded below the quality threshold', async () => {
    const result = await run(fit(options(corpus(), makeFailingChat(new Set([1, 2, 3])))));
    expect(result.dropped).toBe(3);
    expect(result.success_ratio).toBeCloseTo(0.4, 6);
    expect(result.degraded).toBe(true);
    expect(result.fitted).toHaveLength(2);
  });

  test('honors a caller-provided quality threshold', async () => {
    const result = await run(fit(options(corpus(), makeFailingChat(new Set([3])), { min_success_ratio: 0.9 })));
    expect(result.degraded).toBe(true);
  });

  test('fails configuration through the typed Effect error channel', async () => {
    await expect(run(fit({ items: corpus(), strategy: 'summarize', maxTokensPerCall: 100, estimateTokens: () => 1 }))).rejects.toThrow(/requires embedFn/);
  });
});
