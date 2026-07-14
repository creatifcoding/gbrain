/**
 * SkillOpt validation gate (D12 + D4).
 *
 * D12 — median-of-3 judge runs per sel-task + epsilon=0.05 margin.
 * D4 — parallel sel-task scoring via runWithLimit cap=4.
 *
 * Pseudocode:
 *
 *   For each sel-task t in selSet:
 *     scores[t] = median(await Promise.all([
 *       scoreTrajectory(rollout(candidate, t), judge),  // run 1
 *       scoreTrajectory(rollout(candidate, t), judge),  // run 2
 *       scoreTrajectory(rollout(candidate, t), judge),  // run 3
 *     ]))
 *   sel_score = mean(scores)
 *   if sel_score > best_score + 0.05: ACCEPT
 *   else: REJECT
 *
 * The 3 rollout calls per sel-task share the same candidate-skill prompt
 * which is cached (D11), so the effective cost ~1.3x not 3x.
 */

import { Effect, Result } from 'effect';
import { isMustAbortError } from '../worker-pool.ts';
import { runRollout } from './rollout.ts';
import { scoreTrajectory } from './score.ts';
import type { BenchmarkTask, GateInput, GateResult, ScoredRollout } from './types.ts';
import { VALIDATION_EPSILON, VALIDATION_RUNS_PER_TASK } from './types.ts';
import type { BrainEngine } from '../engine.ts';

export interface ValidateGateOpts extends Omit<GateInput, 'selSet'> {
  selSet: BenchmarkTask[];
  engine: BrainEngine;
  targetModel: string;
  judgeModel?: string;
  /** D4: max in-flight sel-task evaluations. Default 4. */
  concurrency?: number;
  /**
   * Runs per task for the median-of-N. Default `VALIDATION_RUNS_PER_TASK` (3)
   * for sel-side acceptance gates. The orchestrator's forward pass passes 1
   * because we only need a rough partition into successes/failures, not noise
   * rejection. Must be >= 1.
   */
  runsPerTask?: number;
  abortSignal?: AbortSignal;
  /** Test seam — substitute rollout. */
  rolloutFn?: typeof runRollout;
  /** Test seam — substitute scoreTrajectory. */
  scoreFn?: typeof scoreTrajectory;
}

/**
 * Run the validation gate against a candidate skill. Returns GateResult
 * with accept/reject + per-task medians for the audit JSONL.
 */
export const runValidationGate = Effect.fn('Skillopt.runValidationGate')(function*(opts: ValidateGateOpts) {
  const rolloutFn = opts.rolloutFn ?? runRollout;
  const scoreFn = opts.scoreFn ?? scoreTrajectory;
  const concurrency = opts.concurrency ?? 4;
  // Forward pass uses 1; sel/baseline use VALIDATION_RUNS_PER_TASK (3). Floor
  // at 1 (a runsPerTask of 0 would silently produce an empty median).
  const runsPerTask = Math.max(1, opts.runsPerTask ?? VALIDATION_RUNS_PER_TASK);
  interface PerTask {
    task_id: string;
    median: number;
    runs: number[];
    rollouts: ScoredRollout[];
  }

  const settled = yield* Effect.forEach(
    opts.selSet,
    (task) => Effect.result(Effect.gen(function*() {
      const runs: number[] = [];
      const rollouts: ScoredRollout[] = [];
      for (let index = 0; index < runsPerTask; index++) {
        const trajectory = yield* rolloutFn({
          engine: opts.engine,
          skillText: opts.candidateSkillText,
          task,
          targetModel: opts.targetModel,
          abortSignal: opts.abortSignal,
        });
        const scored = yield* scoreFn(trajectory, task.judge, { judgeModel: opts.judgeModel });
        runs.push(scored.score);
        rollouts.push(scored);
      }
      return { task_id: task.task_id, median: median(runs), runs, rollouts } satisfies PerTask;
    })),
    { concurrency },
  );

  // Budget/pricing failures are semantic aborts, never pessimistic scoring noise.
  const aborter = settled.find((result) => Result.isFailure(result) && isMustAbortError(result.failure));
  if (aborter && Result.isFailure(aborter)) return yield* Effect.fail(aborter.failure);

  const perTaskMedians = settled.map((result, index) =>
    Result.isSuccess(result)
      ? { task_id: result.success.task_id, median: result.success.median, runs: result.success.runs }
      : { task_id: opts.selSet[index]!.task_id, median: 0, runs: [] },
  );
  const scoredRollouts = settled.flatMap((result) => Result.isSuccess(result) ? result.success.rollouts : []);
  const selScore = perTaskMedians.length === 0
    ? 0
    : perTaskMedians.reduce((acc, row) => acc + row.median, 0) / perTaskMedians.length;
  const threshold = opts.bestScore + VALIDATION_EPSILON;
  const accepted = selScore > threshold;
  const reason: GateResult['reason'] = !accepted
    ? selScore <= opts.bestScore ? 'below_baseline' : 'no_margin'
    : undefined;
  return { accepted, perTaskMedians, selScore, scoredRollouts, ...(reason ? { reason } : {}) };
});

export interface ScoreOnTasksOpts {
  engine: BrainEngine;
  skillText: string;
  tasks: BenchmarkTask[];
  targetModel: string;
  judgeModel?: string;
  /** Median-of-N runs per task. Defaults to `VALIDATION_RUNS_PER_TASK` (3). */
  runsPerTask?: number;
  abortSignal?: AbortSignal;
  rolloutFn?: typeof runRollout;
  scoreFn?: typeof scoreTrajectory;
}

/**
 * Score a skill on an arbitrary task set and return the mean-of-per-task-medians
 * (`selScore`). The single primitive for "how good is this skill on these tasks?"
 * — used by the orchestrator's baseline + final-test eval, the held-out gate, and
 * the Track B eval harnesses, so they can't drift on scoring semantics. Thin
 * wrapper over `runValidationGate({ bestScore: -1 })` (any score "accepts"; we
 * only read `.selScore`).
 */
export const scoreSkillOnTasks = Effect.fn('Skillopt.scoreSkillOnTasks')(function*(opts: ScoreOnTasksOpts) {
  const gate = yield* runValidationGate({
    engine: opts.engine,
    candidateSkillText: opts.skillText,
    selSet: opts.tasks,
    bestScore: -1,
    targetModel: opts.targetModel,
    ...(opts.judgeModel !== undefined ? { judgeModel: opts.judgeModel } : {}),
    ...(opts.runsPerTask !== undefined ? { runsPerTask: opts.runsPerTask } : {}),
    ...(opts.abortSignal ? { abortSignal: opts.abortSignal } : {}),
    ...(opts.rolloutFn ? { rolloutFn: opts.rolloutFn } : {}),
    ...(opts.scoreFn ? { scoreFn: opts.scoreFn } : {}),
  });
  return gate.selScore;
});

/** Pure median for an array of numbers. Returns 0 for empty array. */
export function median(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? sorted[mid]!
    : (sorted[mid - 1]! + sorted[mid]!) / 2;
}
