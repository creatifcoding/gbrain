import { describe, expect, test } from 'bun:test';
import { Effect, Layer } from 'effect';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import {
  BudgetExhausted,
  BudgetTrackerService,
  makeBudgetTrackerLayer,
} from '../../../src/core/budget/budget-tracker.ts';

function layer(opts: { readonly maxCostUsd?: number; readonly maxRuntimeMs?: number } = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'gbrain-budget-service-'));
  const auditPath = join(directory, 'budget.jsonl');
  return {
    auditPath,
    directory,
    layer: makeBudgetTrackerLayer({ label: 'budget-service-test', auditPath, ...opts }),
  };
}

function withTracker<A, E>(
  budgetLayer: Layer.Layer<BudgetTrackerService>,
  program: Effect.Effect<A, E, BudgetTrackerService>,
): Promise<A> {
  return Effect.runPromise(program.pipe(Effect.provide(budgetLayer)));
}

describe('BudgetTrackerService', () => {
  test('reserves known pricing and preserves the v1 audit schema', async () => {
    const fixture = layer({ maxCostUsd: 1 });
    try {
      await withTracker(
        fixture.layer,
        Effect.gen(function*() {
          const budget = yield* BudgetTrackerService;
          yield* budget.reserve({
            modelId: 'claude-haiku-4-5-20251001',
            estimatedInputTokens: 1_000,
            maxOutputTokens: 1_000,
            kind: 'chat',
          });
          return yield* budget.snapshot();
        }),
      );
      const entries = readFileSync(fixture.auditPath, 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      expect(entries).toHaveLength(1);
      expect(entries[0]?.schema_version).toBe(1);
      expect(entries[0]?.event).toBe('reserve');
    } finally {
      rmSync(fixture.directory, { recursive: true, force: true });
    }
  });

  test('hard-fails unknown pricing before a capped provider call', async () => {
    const fixture = layer({ maxCostUsd: 1 });
    try {
      const error = await Effect.runPromise(
        Effect.flip(
          Effect.gen(function*() {
            const budget = yield* BudgetTrackerService;
            return yield* budget.reserve({
              modelId: 'mystery:unpriced',
              estimatedInputTokens: 1,
              maxOutputTokens: 1,
              kind: 'chat',
            });
          }).pipe(Effect.provide(fixture.layer)),
        ),
      );
      expect(error).toBeInstanceOf(BudgetExhausted);
      expect((error as BudgetExhausted).reason).toBe('no_pricing');
    } finally {
      rmSync(fixture.directory, { recursive: true, force: true });
    }
  });

  test('records an under-estimated call before failing the hard cost cap', async () => {
    const fixture = layer({ maxCostUsd: 0.000001 });
    try {
      const error = await Effect.runPromise(
        Effect.flip(
          Effect.gen(function*() {
            const budget = yield* BudgetTrackerService;
            return yield* budget.record({
              modelId: 'claude-haiku-4-5-20251001',
              inputTokens: 10_000,
              outputTokens: 10_000,
              kind: 'chat',
            });
          }).pipe(Effect.provide(fixture.layer)),
        ),
      );
      expect(error).toBeInstanceOf(BudgetExhausted);
      expect((error as BudgetExhausted).reason).toBe('cost');
      expect(existsSync(fixture.auditPath)).toBe(true);
      expect(readFileSync(fixture.auditPath, 'utf8')).toContain('"event":"record"');
    } finally {
      rmSync(fixture.directory, { recursive: true, force: true });
    }
  });

  test('runs an exhaustion observer once and releases it with its Effect scope', async () => {
    const fixture = layer({ maxCostUsd: 1 });
    let notifications = 0;
    try {
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function*() {
            const budget = yield* BudgetTrackerService;
            yield* budget.onExhausted(Effect.sync(() => { notifications += 1; }));
            const error = yield* budget.reserve({
              modelId: 'mystery:unpriced',
              estimatedInputTokens: 1,
              maxOutputTokens: 1,
              kind: 'chat',
            }).pipe(Effect.flip);
            expect(error.reason).toBe('no_pricing');
          }).pipe(Effect.provide(fixture.layer)),
        ),
      );
      expect(notifications).toBe(1);
    } finally {
      rmSync(fixture.directory, { recursive: true, force: true });
    }
  });
});
