import { describe, expect, test } from 'bun:test';
import { Effect } from 'effect';

import { fit } from '../../../src/core/diarize/payload-fitter.ts';

const run = <A, E>(effect: Effect.Effect<A, E, never>) => Effect.runPromise(effect);

describe('fit batch', () => {
  test('returns input items unchanged when all fit', async () => {
    const items = ['short', 'also-short', 'tiny'];
    const result = await run(fit({ items, strategy: 'batch', maxTokensPerCall: 1000, estimateTokens: (item) => item.length }));
    expect(result.fitted).toEqual(items);
    expect(result.dropped).toBe(0);
    expect(result.degraded).toBe(false);
    expect(result.success_ratio).toBe(1);
  });

  test('reports dropped count for over-budget items', async () => {
    const items = ['a'.repeat(10), 'b'.repeat(2000), 'c'.repeat(50)];
    const result = await run(fit({ items, strategy: 'batch', maxTokensPerCall: 100, estimateTokens: (item) => item.length }));
    expect(result.dropped).toBe(1);
    expect(result.success_ratio).toBeCloseTo(2 / 3, 6);
    expect(result.degraded).toBe(false);
  });

  test('empty input is a no-op success', async () => {
    const result = await run(fit({ items: [], strategy: 'batch', maxTokensPerCall: 100, estimateTokens: () => 0 }));
    expect(result.fitted).toEqual([]);
    expect(result.success_ratio).toBe(1);
  });
  test('deterministic — same input yields the same fitted list', async () => {
    const items = ['one', 'two', 'three'];
    const options = { items, strategy: 'batch' as const, maxTokensPerCall: 100, estimateTokens: (item: string) => item.length };
    const first = await run(fit(options));
    const second = await run(fit(options));
    expect(first.fitted).toEqual(second.fitted);
  });
});

describe('fit invalid strategy', () => {
  test('fails through the Effect error channel', async () => {
    await expect(run(fit({
      items: ['x'],
      strategy: 'mystery' as never,
      maxTokensPerCall: 100,
      estimateTokens: (item) => item.length,
    }))).rejects.toThrow(/Unknown payload fitting strategy/);
  });
});
