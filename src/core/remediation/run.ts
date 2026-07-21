// src/core/remediation/run.ts
//
// The remediation orchestrator is a domain Effect. CLI and operation adapters
// provide its gateway and budget services, render hooks, and decide exit codes.

import crypto from 'crypto';
import { Effect } from 'effect';

import type { BrainEngine } from '../engine.ts';
import { BrainEngineError } from '../effect/errors.ts';
import {
  computeRecommendations,
  type RecommendationContext,
} from '../brain-score-recommendations.ts';
import {
  BudgetExhausted,
  BudgetTrackerService,
} from '../budget/budget-tracker.ts';
import {
  clearRemediationCheckpoint,
  computePlanHash,
  listRemediationCheckpoints,
  loadRemediationCheckpoint,
  saveRemediationCheckpoint,
} from '../remediation-checkpoint.ts';
import { MinionQueueService, makeMinionQueueLayer, type MinionQueueEffectService } from '../minions/effect-services.ts'
import { waitForCompletion } from '../minions/wait-for-completion.ts';
import type { RemediationStep } from '../remediation-step.ts';
import { loadRecommendationContext } from './context.ts';
import { computeRemediationPlan } from './plan.ts';
import type {
  RemediationHooks,
  RemediationOpts,
  RemediationResult,
  StepResult,
} from './types.ts';

const engineEffect = <A>(operation: string, run: () => Promise<A>) =>
  Effect.tryPromise({
    try: run,
    catch: () => new BrainEngineError({
      reason: 'domain_method_failed',
      operation,
      retryable: false,
    }),
  });

const checkpointEffect = <A>(operation: string, run: () => A) =>
  Effect.try({
    try: run,
    catch: () => new BrainEngineError({
      reason: 'domain_method_failed',
      operation,
      retryable: false,
    }),
  });

const errorMessage = (cause: unknown): string =>
  cause instanceof Error ? cause.message : String(cause);

interface RemediationRunState {
  recs: RemediationStep[];
  readonly submitted: StepResult[];
  readonly abortedIds: Set<string>;
  readonly completedFromCheckpoint: ReadonlySet<string>;
  readonly hooks: RemediationHooks;
  readonly planHash: string;
  readonly doctorRunId: string;
  readonly maxJobs: number;
  readonly context: RecommendationContext;
}

interface CheckpointInput {
  readonly state: Pick<RemediationRunState, 'submitted' | 'planHash' | 'doctorRunId'>;
  readonly targetScore: number;
  readonly budgetSnapshot?: NonNullable<RemediationResult['budget_exhausted']>;
}

const saveBudgetCheckpoint = Effect.fn('Remediation.saveBudgetCheckpoint')(
  function*({ state, targetScore, budgetSnapshot }: CheckpointInput) {
    yield* checkpointEffect('remediation_checkpoint.save', () =>
      saveRemediationCheckpoint({
        schema_version: 1,
        plan_hash: state.planHash,
        doctor_run_id: state.doctorRunId,
        target_score: targetScore,
        started_at: new Date().toISOString(),
        completed: state.submitted
          .filter((step) => step.status === 'completed')
          .map((step) => ({ id: step.id, job: '', status: step.status, job_id: step.job_id ?? null })),
        aborted_at: new Date().toISOString(),
        abort_reason: 'budget_exhausted',
        budget_snapshot: budgetSnapshot
          ? {
            spent: budgetSnapshot.spent,
            cap: budgetSnapshot.cap,
            reason: budgetSnapshot.reason,
            model_id: budgetSnapshot.model_id,
          }
          : undefined,
      }),
    );
  },
);

const loadCompletedSteps = Effect.fn('Remediation.loadCompletedSteps')(
  function*(planHash: string, requestedPlanHash: string | undefined) {
    let checkpoint = yield* checkpointEffect('remediation_checkpoint.load', () =>
      requestedPlanHash ? loadRemediationCheckpoint(requestedPlanHash) : null,
    );

    if (!checkpoint && !requestedPlanHash) {
      const recent = yield* checkpointEffect('remediation_checkpoint.list', listRemediationCheckpoints);
      for (const entry of recent) {
        const candidate = yield* checkpointEffect('remediation_checkpoint.load', () =>
          loadRemediationCheckpoint(entry.plan_hash),
        );
        if (candidate?.plan_hash === planHash) {
          checkpoint = candidate;
          break;
        }
      }
    }

    return checkpoint?.plan_hash === planHash ? checkpoint : null;
  },
);

const runRemediationLoop = Effect.fn('Remediation.runLoop')(
  function*(engine: BrainEngine, queue: MinionQueueEffectService, state: RemediationRunState) {
    let stepCount = 0;
    const totalSteps = state.recs.length;
    const pollMs = engine.kind === 'pglite' ? 250 : 1000;
    const budget = yield* BudgetTrackerService;

    while (state.recs.length > 0 && stepCount < state.maxJobs) {
      const step = state.recs[0];
      if (!step) break;
      stepCount++;
      yield* budget.checkRuntime('remediation.run');

      if (state.completedFromCheckpoint.has(step.id)) {
        const result: StepResult = { step: stepCount, id: step.id, job_id: null, status: 'completed' };
        state.submitted.push(result);
        yield* Effect.sync(() => state.hooks.onStepEnd?.(result));
        state.recs.shift();
        continue;
      }

      if (step.depends_on?.some((dependency) => state.abortedIds.has(dependency))) {
        const result: StepResult = { step: stepCount, id: step.id, job_id: null, status: 'skipped_dep_aborted' };
        state.submitted.push(result);
        state.abortedIds.add(step.id);
        yield* Effect.sync(() => state.hooks.onStepEnd?.(result));
        state.recs.shift();
        continue;
      }

      yield* Effect.sync(() => state.hooks.onStepStart?.(stepCount, totalSteps, step));
      yield* queue.add(
        step.job,
        { ...step.params, doctor_run_id: state.doctorRunId },
        {
          queue: 'default',
          idempotency_key: step.idempotency_key,
          max_attempts: 2,
          maxWaiting: 1,
        },
        step.protected ? { allowProtectedSubmit: true } : undefined,
      ).pipe(
        Effect.tap((job) => Effect.sync(() => {
          state.submitted.push({
            step: stepCount,
            id: step.id,
            job_id: job.id,
            status: 'submitted',
          });
        })),
        Effect.flatMap((job) =>
          waitForCompletion(queue, job.id, {
            pollMs,
            timeoutMs: (step.est_seconds + 60) * 1000,
          }),
        ),
        Effect.tap((terminal) => Effect.sync(() => {
          const submittedResult = state.submitted[state.submitted.length - 1];
          if (!submittedResult) return;
          submittedResult.status = terminal.status;
          if (terminal.status !== 'completed') state.abortedIds.add(step.id);
          state.hooks.onStepEnd?.(submittedResult);
        })),
        Effect.catch((error) => {
          if (error instanceof BudgetExhausted) return Effect.fail(error);
          return Effect.sync(() => {
            const result: StepResult = {
              step: stepCount,
              id: step.id,
              job_id: null,
              status: `error: ${errorMessage(error).slice(0, 100)}`,
            };
            state.submitted.push(result);
            state.abortedIds.add(step.id);
            state.hooks.onStepEnd?.(result);
          });
        }),
      );

      state.recs.shift();
      if (state.recs.length === 0 || stepCount >= state.maxJobs) break;
      const freshHealth = yield* engineEffect('remediation.get_health', () => engine.getHealth());
      state.recs = computeRecommendations(freshHealth, state.context)
        .filter((recommendation) => recommendation.status === 'remediable');
    }
  },
);

const runRemediationScoped = Effect.fn('Remediation.runScoped')(
  function*(engine: BrainEngine, opts: RemediationOpts = {}, hooks: RemediationHooks = {}) {
    const targetScore = opts.targetScore ?? 90;
    const maxJobs = opts.maxJobs ?? Infinity;
    const maxUsd = opts.maxUsd;
    const resumeMode = opts.resume ?? false;
    const resumePlanHash = opts.resumePlanHash;

    const context = yield* loadRecommendationContext(engine);
    const initialPlan = yield* computeRemediationPlan(engine, { targetScore });
    if (initialPlan.target_unreachable) {
      yield* Effect.sync(() => hooks.onTargetUnreachable?.(targetScore, initialPlan.max_reachable_score));
      return {
        doctor_run_id: crypto.randomUUID(),
        brain_score_initial: initialPlan.brain_score_current,
        brain_score_final: initialPlan.brain_score_current,
        brain_score_target: targetScore,
        target_reached: false,
        submitted: [],
        aborted_count: 0,
        target_unreachable: { target: targetScore, ceiling: initialPlan.max_reachable_score },
      } satisfies RemediationResult;
    }

    const initialHealth = yield* engineEffect('remediation.get_health', () => engine.getHealth());
    const recs = computeRecommendations(initialHealth, context)
      .filter((recommendation) => recommendation.status === 'remediable');
    if (recs.length === 0) {
      yield* Effect.sync(() => hooks.onNothingToDo?.(initialHealth.brain_score, targetScore));
      return {
        doctor_run_id: crypto.randomUUID(),
        brain_score_initial: initialHealth.brain_score,
        brain_score_final: initialHealth.brain_score,
        brain_score_target: targetScore,
        target_reached: initialHealth.brain_score >= targetScore,
        submitted: [],
        aborted_count: 0,
      } satisfies RemediationResult;
    }

    const planHash = computePlanHash(recs.map((recommendation) => recommendation.id));
    let completedFromCheckpoint = new Set<string>();
    if (resumeMode) {
      const checkpoint = yield* loadCompletedSteps(planHash, resumePlanHash);
      if (!checkpoint) {
        yield* Effect.sync(() => hooks.onResumeMissed?.(planHash, resumePlanHash));
        return {
          doctor_run_id: crypto.randomUUID(),
          brain_score_initial: initialHealth.brain_score,
          brain_score_final: initialHealth.brain_score,
          brain_score_target: targetScore,
          target_reached: false,
          submitted: [],
          aborted_count: 0,
          target_unreachable: { target: targetScore, ceiling: initialPlan.max_reachable_score },
        } satisfies RemediationResult;
      }
      completedFromCheckpoint = new Set(checkpoint.completed.map((completed) => completed.id));
      yield* Effect.sync(() => hooks.onResumeLoaded?.(
        planHash,
        completedFromCheckpoint.size,
        recs.length - completedFromCheckpoint.size,
      ));
    }

    const estimatedTotalUsd = recs.reduce((sum, recommendation) => sum + (recommendation.est_usd_cost ?? 0), 0);
    if (maxUsd !== undefined && estimatedTotalUsd > maxUsd) {
      yield* Effect.sync(() => hooks.onBudgetRefused?.(estimatedTotalUsd, maxUsd));
      return {
        doctor_run_id: crypto.randomUUID(),
        brain_score_initial: initialHealth.brain_score,
        brain_score_final: initialHealth.brain_score,
        brain_score_target: targetScore,
        target_reached: false,
        submitted: [],
        aborted_count: 0,
      } satisfies RemediationResult;
    }

    if (opts.dryRun ?? false) {
      return {
        doctor_run_id: crypto.randomUUID(),
        brain_score_initial: initialHealth.brain_score,
        brain_score_final: initialHealth.brain_score,
        brain_score_target: targetScore,
        target_reached: false,
        submitted: recs.map((recommendation, index) => ({
          step: index + 1,
          id: recommendation.id,
          job_id: null,
          status: 'dry_run',
        })),
        aborted_count: 0,
      } satisfies RemediationResult;
    }

    const submitted: StepResult[] = [];
    const state: RemediationRunState = {
      recs,
      submitted,
      abortedIds: new Set<string>(),
      completedFromCheckpoint,
      hooks,
      planHash,
      doctorRunId: crypto.randomUUID(),
      maxJobs,
      context,
    };
    const budget = yield* BudgetTrackerService;
    yield* budget.onExhausted(
      saveBudgetCheckpoint({ state, targetScore }).pipe(Effect.catch(() => Effect.void)),
    );

    let budgetAbort: NonNullable<RemediationResult['budget_exhausted']> | undefined;
    yield* runRemediationLoop(engine, yield* MinionQueueService, state).pipe(
      Effect.catch((error) => {
        if (!(error instanceof BudgetExhausted)) return Effect.fail(error);
        budgetAbort = {
          spent: error.spent,
          cap: error.cap,
          reason: error.reason,
          model_id: error.modelId,
          plan_hash: planHash,
        };
        return saveBudgetCheckpoint({ state, targetScore, budgetSnapshot: budgetAbort }).pipe(
          Effect.andThen(Effect.sync(() => hooks.onBudgetExhausted?.(planHash, budgetAbort!))),
        );
      }),
    );

    if (!budgetAbort) {
      yield* checkpointEffect('remediation_checkpoint.clear', () => clearRemediationCheckpoint(planHash));
    }

    const finalHealth = yield* engineEffect('remediation.get_health', () => engine.getHealth());
    return {
      doctor_run_id: state.doctorRunId,
      brain_score_initial: initialHealth.brain_score,
      brain_score_final: finalHealth.brain_score,
      brain_score_target: targetScore,
      target_reached: finalHealth.brain_score >= targetScore,
      submitted,
      aborted_count: state.abortedIds.size,
      budget_exhausted: budgetAbort,
    } satisfies RemediationResult;
  },
);

/**
 * Submit ordered remediation jobs sequentially, resuming matching checkpoints
 * and stopping dependents after failed steps. Requires AiGateway and
 * BudgetTrackerService; process adapters provide both at the runtime edge.
 */
export const runRemediation = Effect.fn('Remediation.run')(
  function*(engine: BrainEngine, opts: RemediationOpts = {}, hooks: RemediationHooks = {}) {
    return yield* Effect.scoped(runRemediationScoped(engine, opts, hooks));
  },
);
