import { Effect, Ref, Scope } from 'effect';

import { BudgetTrackerService, type BudgetSnapshot } from '../budget/budget-tracker.ts';
import { logProgressiveBatchEvent } from './audit.ts';
import { defaultStageReport } from './stage-report.ts';
import type {
  AbortReason,
  Policy,
  ProgressiveBatchResult,
  QualityVerdict,
  Stage,
  StageReport,
  StageReportResponse,
  StageRunner,
  StageVerdict,
  Verifier,
} from './types.ts';

const DEFAULT_STAGES = [10, 100, 500] as const;
const STAGES: ReadonlyArray<Stage> = ['trial', 'ramp_100', 'ramp_500', 'full'];

const operationId = () => Math.floor(Math.random() * 0xffffffff).toString(16).padStart(8, '0');

export function parseEnvStages(raw: string | undefined): number[] | null {
  if (!raw?.trim()) return null;
  const parsed = raw.split(',').map((part) => part.trim());
  if (parsed.some((part) => !/^[1-9]\d*$/.test(part))) return null;
  return parsed.map(Number);
}

export function resolveStages(policy: Pick<Policy<unknown, unknown>, 'stages'>): number[] {
  return parseEnvStages(process.env.GBRAIN_PROGRESSIVE_BATCH_STAGES) ?? [...(policy.stages ?? DEFAULT_STAGES)];
}

export function sliceIntoStages<T>(items: ReadonlyArray<T>, stages: ReadonlyArray<number>): Record<Stage, ReadonlyArray<T>> {
  const slices: Record<Stage, ReadonlyArray<T>> = { trial: [], ramp_100: [], ramp_500: [], full: [] };
  let cursor = 0;
  for (const [index, stage] of (['trial', 'ramp_100', 'ramp_500'] as const).entries()) {
    const count = stages[index];
    if (count === undefined) break;
    slices[stage] = items.slice(cursor, cursor + count);
    cursor += slices[stage].length;
  }
  slices.full = items.slice(cursor);
  return slices;
}

export function resolveCostCap(
  policy: { readonly maxCostUsd?: number; readonly requireBudgetSafetyNet?: boolean },
  snapshot: BudgetSnapshot,
): { readonly capUsd: number; readonly source: 'policy' | 'tracker' | 'min' | 'uncapped' } | null {
  if (policy.requireBudgetSafetyNet === false) {
    return policy.maxCostUsd === undefined
      ? { capUsd: Infinity, source: 'uncapped' }
      : { capUsd: policy.maxCostUsd, source: 'policy' };
  }
  const trackerCap = snapshot.maxCostUsd === undefined
    ? undefined
    : Math.max(0, snapshot.maxCostUsd - snapshot.cumulativeCostUsd);
  if (policy.maxCostUsd === undefined && trackerCap === undefined) return null;
  if (policy.maxCostUsd === undefined) return { capUsd: trackerCap!, source: 'tracker' };
  if (trackerCap === undefined) return { capUsd: policy.maxCostUsd, source: 'policy' };
  return { capUsd: Math.min(policy.maxCostUsd, trackerCap), source: 'min' };
}

/** Grace period remains interruptible because Effect sleep is cancelable. */
export const awaitInteractiveAbort = Effect.fn('ProgressiveBatch.awaitInteractiveAbort')((ms: number) =>
  Effect.as(Effect.sleep(Math.max(0, ms)), false),
);

interface Verification {
  readonly observed?: number;
  readonly expected?: number | null;
  readonly quality: QualityVerdict;
  readonly verdict: StageVerdict;
  readonly reason?: AbortReason;
  readonly nextMutationCount: number;
}

const mismatch = (actual: number, expected: number | null) =>
  expected !== null && (actual < Math.floor(expected * 0.9) || actual > Math.ceil(expected * 1.1));

const evaluateVerifier = <E, R>(
  verifier: Verifier<E, R>,
  stage: Stage,
  processed: number,
  countBefore: number,
  mutationBefore: number,
): Effect.Effect<Verification, never, R> =>
  Effect.gen(function* () {
    let observed: number | undefined;
    let expected: number | null = null;
    let verdict: StageVerdict = 'proceed';
    let reason: AbortReason | undefined;
    let nextMutationCount = mutationBefore;
    if (verifier.kind === 'output_count') {
      const after = yield* verifier.countAfter().pipe(Effect.orDie);
      observed = after - countBefore;
      expected = verifier.expectedDelta(processed);
      if (mismatch(observed, expected)) {
        verdict = 'abort_count_mismatch';
        reason = 'count_delta_outside_band';
      }
    } else if (verifier.kind === 'idempotent_mutation') {
      const after = yield* verifier.mutatedCount().pipe(Effect.orDie);
      observed = after - mutationBefore;
      nextMutationCount = after;
      expected = (verifier.expectedMutations ?? ((value: number) => value))(processed);
      if (mismatch(observed, expected)) {
        verdict = 'abort_mutation_mismatch';
        reason = 'mutation_count_outside_band';
      }
    }
    const probe = verifier.kind === 'noop' ? verifier.sampleQuality : verifier.sampleQuality;
    const quality = probe
      ? yield* probe().pipe(Effect.catch(() => Effect.succeed({ ok: false, reasons: ['sampleQuality failed'] })))
      : { ok: true };
    if (verdict === 'proceed' && !quality.ok) {
      verdict = 'abort_data_quality';
      reason = 'data_quality_sample_failed';
    }
    return { observed, expected, quality, verdict, reason, nextMutationCount };
  });

const emitStageReport = <E, R>(policy: Policy<E, R>, report: StageReport): Effect.Effect<StageReportResponse | undefined, never, R> => {
  const handler = policy.onStageReport ?? ((entry: StageReport) => Effect.sync(() => { defaultStageReport(entry); return undefined; }));
  return handler(report).pipe(Effect.catch(() => Effect.succeed(undefined)));
};

const audit = (report: StageReport) => Effect.sync(() => logProgressiveBatchEvent({
  operation_id: report.operationId,
  label: report.label,
  stage: report.stage,
  items_in_stage: report.itemsInStage,
  items_processed_cumulative: report.itemsProcessedCumulative,
  total_items: report.totalItems,
  verdict: report.verdict,
  abort_reason: report.abortReason,
  error_rate: report.errorRate,
  cost_running_usd: report.costEstimateRunningUsd,
  cost_projected_full_usd: report.costProjectedFullUsd,
  delta_observed: report.deltaObserved,
  delta_expected: report.deltaExpected,
  stage_ms: report.stageMs,
  quality_reasons: report.qualityReasons ? [...report.qualityReasons] : undefined,
}));

const result = (
  id: string,
  label: string,
  total: number,
  processed: number,
  completed: ReadonlyArray<Stage>,
  cost: number,
  started: number,
  reports: ReadonlyArray<StageReport>,
  abortedAt?: ProgressiveBatchResult['abortedAt'],
): ProgressiveBatchResult => ({
  operationId: id, label, totalItems: total, itemsProcessed: processed, stagesCompleted: completed,
  totalCostUsd: cost, durationMs: Date.now() - started, stageReports: reports, ...(abortedAt ? { abortedAt } : {}),
});

/** Structured, fail-closed progressive operation with no exported Promise seam. */
export const runProgressiveBatch = Effect.fn('ProgressiveBatch.run')(<T, E, R>(
  items: ReadonlyArray<T>,
  verifier: Verifier<E, R>,
  policy: Policy<E, R>,
  runner: StageRunner<T, E, R>,
): Effect.Effect<ProgressiveBatchResult, unknown, R | BudgetTrackerService | Scope.Scope> =>
  Effect.gen(function* () {
    const budget = yield* BudgetTrackerService;
    const exhausted = yield* Ref.make(false);
    yield* budget.onExhausted(Ref.set(exhausted, true));
    const cap = resolveCostCap(policy, yield* budget.snapshot());
    const id = policy.operationId ?? operationId();
    const started = Date.now();
    const reports: StageReport[] = [];
    const completed: Stage[] = [];
    if (cap === null) {
      const report: StageReport = { operationId: id, label: policy.label, stage: 'trial', itemsInStage: 0, itemsProcessedCumulative: 0, totalItems: items.length, verdict: 'abort_cost_cap', abortReason: 'no_budget_safety_net', errorRate: 0, costEstimateRunningUsd: 0, costProjectedFullUsd: 0, stageMs: 0 };
      reports.push(report);
      yield* emitStageReport(policy, report);
      yield* audit(report);
      return result(id, policy.label, items.length, 0, completed, 0, started, reports, { stage: 'trial', verdict: 'abort_cost_cap', reason: 'no_budget_safety_net' });
    }

    let countBefore = verifier.kind === 'output_count' ? yield* verifier.countBefore().pipe(Effect.orDie) : 0;
    let mutationBefore = verifier.kind === 'idempotent_mutation' ? yield* verifier.mutatedCount().pipe(Effect.orDie) : 0;
    const disabled = process.env.GBRAIN_PROGRESSIVE_BATCH_DISABLED === '1';
    const slices = sliceIntoStages(items, disabled ? [] : resolveStages(policy));
    let processed = 0;
    let failed = 0;
    let spent = 0;
    for (const stage of STAGES) {
      const slice = slices[stage];
      if (slice.length === 0) continue;
      const stageStarted = Date.now();
      const outcome = yield* Effect.exit(runner(slice, stage, id));
      const stageResult = outcome._tag === 'Success'
        ? outcome.value
        : { succeeded: 0, failed: slice.length, costUsd: 0 };
      processed += slice.length;
      failed += stageResult.failed;
      spent += stageResult.costUsd;
      const verification = yield* evaluateVerifier(verifier, stage, slice.length, countBefore, mutationBefore);
      mutationBefore = verification.nextMutationCount;
      if (verifier.kind === 'output_count' && verification.observed !== undefined) countBefore += verification.observed;
      const errorRate = processed === 0 ? 0 : failed / processed;
      const projected = processed === 0 ? 0 : spent + (spent / processed) * (items.length - processed);
      let verdict = verification.verdict;
      let abortReason = verification.reason;
      if (verdict === 'proceed' && errorRate > (policy.maxErrorRate ?? 0.02)) { verdict = 'abort_error_rate'; abortReason = 'error_rate_exceeded'; }
      if (verdict === 'proceed' && (yield* Ref.get(exhausted))) { verdict = 'abort_cost_cap'; abortReason = 'budget_exhausted'; }
      if (verdict === 'proceed' && cap.capUsd !== Infinity && (spent > cap.capUsd || projected > cap.capUsd)) { verdict = 'abort_cost_cap'; abortReason = 'cost_projected_over_cap'; }
      const report: StageReport = { operationId: id, label: policy.label, stage, itemsInStage: slice.length, itemsProcessedCumulative: processed, totalItems: items.length, verdict, abortReason, errorRate, costEstimateRunningUsd: spent, costProjectedFullUsd: projected, deltaObserved: verification.observed, deltaExpected: verification.expected, stageMs: Date.now() - stageStarted, qualityReasons: verification.quality.reasons };
      const response = yield* emitStageReport<E, R>(policy, report);
      const finalReport = verdict === 'proceed' && response?.abort
        ? { ...report, verdict: 'abort_explicit' as const, abortReason: 'caller_signaled_abort' as const }
        : report;
      reports.push(finalReport);
      yield* audit(finalReport);
      if (finalReport.verdict !== 'proceed') return result(id, policy.label, items.length, processed, completed, spent, started, reports, { stage, verdict: finalReport.verdict, reason: finalReport.abortReason });
      completed.push(stage);
      if (policy.interactiveAbortMs && policy.interactiveAbortMs > 0 && stage !== 'full') {
        const interrupted = yield* awaitInteractiveAbort(policy.interactiveAbortMs);
        if (interrupted) return result(id, policy.label, items.length, processed, completed, spent, started, reports, { stage, verdict: 'abort_user', reason: 'user_aborted' });
      }
    }
    return result(id, policy.label, items.length, processed, completed, spent, started, reports);
  }),
);

export type { AbortReason, IdempotentMutationVerifier, NoopVerifier, OutputCountVerifier, Policy, ProgressiveBatchResult, QualityVerdict, Stage, StageReport, StageReportResponse, StageRunner, StageVerdict, Verifier } from './types.ts';
