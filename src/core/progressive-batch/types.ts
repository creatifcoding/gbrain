import type { Effect } from 'effect';

export type Stage = 'trial' | 'ramp_100' | 'ramp_500' | 'full';
export type StageVerdict =
  | 'proceed'
  | 'abort_data_quality'
  | 'abort_count_mismatch'
  | 'abort_mutation_mismatch'
  | 'abort_error_rate'
  | 'abort_cost_cap'
  | 'abort_user'
  | 'abort_explicit';
export type AbortReason =
  | 'data_quality_sample_failed'
  | 'count_delta_outside_band'
  | 'mutation_count_outside_band'
  | 'error_rate_exceeded'
  | 'cost_projected_over_cap'
  | 'budget_exhausted'
  | 'no_budget_safety_net'
  | 'user_aborted'
  | 'caller_signaled_abort';

export interface QualityVerdict { readonly ok: boolean; readonly reasons?: ReadonlyArray<string> }
export interface OutputCountVerifier<E = never, R = never> {
  readonly kind: 'output_count';
  readonly countBefore: () => Effect.Effect<number, E, R>;
  readonly countAfter: () => Effect.Effect<number, E, R>;
  readonly expectedDelta: (processed: number) => number | null;
  readonly sampleQuality: () => Effect.Effect<QualityVerdict, E, R>;
  readonly costPerItem: (stage: Stage) => number;
}
export interface IdempotentMutationVerifier<E = never, R = never> {
  readonly kind: 'idempotent_mutation';
  readonly mutatedCount: () => Effect.Effect<number, E, R>;
  readonly expectedMutations?: (processed: number) => number | null;
  readonly sampleQuality: () => Effect.Effect<QualityVerdict, E, R>;
  readonly costPerItem: (stage: Stage) => number;
}
export interface NoopVerifier<E = never, R = never> {
  readonly kind: 'noop';
  readonly costPerItem: (stage: Stage) => number;
  readonly sampleQuality?: () => Effect.Effect<QualityVerdict, E, R>;
}
export type Verifier<E = never, R = never> = OutputCountVerifier<E, R> | IdempotentMutationVerifier<E, R> | NoopVerifier<E, R>;

export interface StageReport {
  readonly operationId: string;
  readonly label: string;
  readonly stage: Stage;
  readonly itemsInStage: number;
  readonly itemsProcessedCumulative: number;
  readonly totalItems: number;
  readonly verdict: StageVerdict;
  readonly abortReason?: AbortReason;
  readonly errorRate: number;
  readonly costEstimateRunningUsd: number;
  readonly costProjectedFullUsd: number;
  readonly deltaObserved?: number;
  readonly deltaExpected?: number | null;
  readonly stageMs: number;
  readonly qualityReasons?: ReadonlyArray<string>;
}
export interface StageReportResponse { readonly abort?: boolean; readonly rewriteRemainingStages?: ReadonlyArray<number> }
export interface Policy<E = never, R = never> {
  readonly label: string;
  readonly onStageReport?: (report: StageReport) => Effect.Effect<StageReportResponse | undefined, never, R>;
  readonly maxCostUsd?: number;
  readonly requireBudgetSafetyNet?: boolean;
  readonly maxErrorRate?: number;
  readonly interactiveAbortMs?: number;
  readonly stages?: ReadonlyArray<number>;
  readonly operationId?: string;
}
export interface ProgressiveBatchResult {
  readonly operationId: string;
  readonly label: string;
  readonly totalItems: number;
  readonly itemsProcessed: number;
  readonly stagesCompleted: ReadonlyArray<Stage>;
  readonly abortedAt?: { readonly stage: Stage; readonly verdict: StageVerdict; readonly reason?: AbortReason };
  readonly totalCostUsd: number;
  readonly durationMs: number;
  readonly stageReports: ReadonlyArray<StageReport>;
}
export type StageRunner<T, E = never, R = never> = (
  items: ReadonlyArray<T>,
  stage: Stage,
  operationId: string,
) => Effect.Effect<{ readonly succeeded: number; readonly failed: number; readonly costUsd: number }, E, R>;
