import { describe, expect, test } from 'bun:test';
import { Effect, Scope } from 'effect';

import { makeBudgetTrackerLayer } from '../../src/core/budget/budget-tracker.ts';
import {
  awaitInteractiveAbort,
  parseEnvStages,
  resolveCostCap,
  runProgressiveBatch,
  sliceIntoStages,
} from '../../src/core/progressive-batch/orchestrator.ts';
import type { BudgetSnapshot } from '../../src/core/budget/budget-tracker.ts';

const run = <A, E>(effect: Effect.Effect<A, E, Scope.Scope>) => Effect.runPromise(effect.pipe(Effect.scoped));
const budget = (maxCostUsd?: number) => makeBudgetTrackerLayer({ label: 'progressive-test', maxCostUsd });
const snapshot = (maxCostUsd?: number): BudgetSnapshot => ({ cumulativeCostUsd: 0, startedAt: 0, elapsedMs: 0, maxCostUsd, maxRuntimeMs: undefined, callsRecorded: 0 });

describe('progressive batch helpers', () => {
  test('parses stages and preserves ordered, disjoint slices', () => {
    expect(parseEnvStages('10,100,500')).toEqual([10, 100, 500]);
    expect(parseEnvStages('10,nope')).toBeNull();
    const slices = sliceIntoStages(Array.from({ length: 50 }, (_, index) => index), [10, 100, 500]);
    expect([slices.trial.length, slices.ramp_100.length, slices.ramp_500.length, slices.full.length]).toEqual([10, 40, 0, 0]);
  });

  test('fails closed without a policy cap or remaining budget', () => {
    expect(resolveCostCap({}, snapshot())).toBeNull();
    expect(resolveCostCap({ maxCostUsd: 2 }, snapshot())).toEqual({ capUsd: 2, source: 'policy' });
    expect(resolveCostCap({ maxCostUsd: 100 }, snapshot(5))).toEqual({ capUsd: 5, source: 'min' });
  });

  test('uses cancelable Effect delay for the non-interactive path', async () => {
    expect(await run(awaitInteractiveAbort(0))).toBe(false);
  });
});

describe('runProgressiveBatch', () => {
  test('runs an Effect runner through one bounded stage with a budget service', async () => {
    const reports: string[] = [];
    const result = await run(
      runProgressiveBatch(
        [1, 2, 3],
        { kind: 'noop', costPerItem: () => 0 },
        { label: 'happy', onStageReport: (report) => Effect.sync(() => { reports.push(report.verdict); return undefined; }) },
        (items) => Effect.succeed({ succeeded: items.length, failed: 0, costUsd: 0.003 }),
      ).pipe(Effect.provide(budget(1))),
    );
    expect(result.itemsProcessed).toBe(3);
    expect(result.abortedAt).toBeUndefined();
    expect(reports).toEqual(['proceed']);
  });

  test('maps an Effect runner failure into a bounded failure-rate abort', async () => {
    const result = await run(
      runProgressiveBatch(
        [1, 2, 3],
        { kind: 'noop', costPerItem: () => 0 },
        { label: 'failure', maxCostUsd: 1 },
        () => Effect.fail(new Error('runner failed')),
      ).pipe(Effect.provide(budget(1))),
    );
    expect(result.abortedAt).toMatchObject({ verdict: 'abort_error_rate', reason: 'error_rate_exceeded' });
    expect(result.stageReports[0]?.errorRate).toBe(1);
  });

  test('aborts projected cost before later stages', async () => {
    const result = await run(
      runProgressiveBatch(
        Array.from({ length: 11 }, (_, index) => index),
        { kind: 'noop', costPerItem: () => 0 },
        { label: 'cap', maxCostUsd: 0.1 },
        (items) => Effect.succeed({ succeeded: items.length, failed: 0, costUsd: 1 }),
      ).pipe(Effect.provide(budget(100))),
    );
    expect(result.abortedAt).toMatchObject({ verdict: 'abort_cost_cap', reason: 'cost_projected_over_cap' });
    expect(result.stagesCompleted).toEqual([]);
  });
});
