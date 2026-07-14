import { Effect, Scope } from 'effect';
import { BudgetTrackerService } from '../budget/budget-tracker.ts';

import {
  runProgressiveBatch,
  type NoopVerifier,
  type Policy,
  type ProgressiveBatchResult,
  type StageRunner,
} from './orchestrator.ts';

export interface RetrofitWrapOpts<T, E = never, R = never> {
  readonly label: string;
  readonly items: ReadonlyArray<T>;
  readonly costPerItem?: number;
  readonly runner: StageRunner<T, E, R>;
  readonly interactiveAbortMs?: number;
  readonly requireBudgetSafetyNet?: boolean;
}

/** Preserves the no-ramp retrofit policy while returning a composable Effect. */
export const retrofitWrap = Effect.fn('ProgressiveBatch.retrofitWrap')(<T, E, R>(
  opts: RetrofitWrapOpts<T, E, R>,
): Effect.Effect<ProgressiveBatchResult, unknown, R | BudgetTrackerService | Scope.Scope> => {
  const verifier: NoopVerifier<never, never> = { kind: 'noop', costPerItem: () => opts.costPerItem ?? 0 };
  const policy: Policy<never, never> = {
    label: opts.label,
    interactiveAbortMs: opts.interactiveAbortMs ?? 0,
    requireBudgetSafetyNet: opts.requireBudgetSafetyNet ?? false,
  };
  return runProgressiveBatch(opts.items, verifier, policy, opts.runner);
});
