/**
 * SkillOpt `--all` cross-skill batch mode + `--target-model multi`
 * cross-model fleet (F4 + F5).
 *
 * `--all`: walk every skill under skillsDir that has skillopt-benchmark.jsonl
 * and run optimization sequentially with a brain-wide BudgetTracker. Same
 * shape as the dream-cycle phase wrapper but driven by the CLI flag.
 *
 * `--target-model multi`: instead of optimizing for a single target model,
 * optimize ONCE and capture per-model receipts so the user can pick the
 * best skill-per-model. Implemented as N parallel runSkillOpt invocations
 * (one per model) with shared optimizer + judge models but different
 * target-models.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { Effect, Result } from 'effect';
import type { BrainEngine } from '../engine.ts';
import { runSkillOpt } from './orchestrator.ts';
import type { RunReceipt, SkillOptOpts } from './types.ts';

export interface BatchAllOpts {
  engine: BrainEngine;
  skillsDir: string;
  /** Per-skill budget (each skill gets its own tracker). */
  perSkillMaxCostUsd: number;
  /** Brain-wide cumulative ceiling. */
  brainWideMaxCostUsd: number;
  /** Common knobs threaded to each skill. */
  optimizerModel: string;
  targetModel: string;
  judgeModel: string;
  epochs: number;
  batchSize: number;
  lr: number;
  lrSchedule: 'cosine' | 'linear' | 'constant';
  split: [number, number, number];
  dryRun: boolean;
  noMutate: boolean;
  allowMutateBundled: boolean;
  force: boolean;
  /** Optional filter — only run skills whose name passes this predicate. */
  filter?: (skillName: string) => boolean;
}

export interface BatchAllResult {
  skills_scanned: number;
  skills_run: number;
  accepted: number;
  no_improvement: number;
  errored: number;
  brain_wide_cap_reached: boolean;
  cumulative_cost_usd: number;
  per_skill: Array<{
    skill: string;
    outcome: 'accepted' | 'no_improvement' | 'aborted' | 'errored' | 'skipped_cap';
    cost_usd: number;
    receipt?: RunReceipt;
    reason?: string;
  }>;
}

export const runBatchAll = Effect.fn('Skillopt.runBatchAll')(function*(opts: BatchAllOpts) {
  const skills = collectSkillsWithBenchmarks(opts.skillsDir).filter(
    (skillName) => !opts.filter || opts.filter(skillName),
  );
  const out: BatchAllResult = {
    skills_scanned: skills.length, skills_run: 0, accepted: 0, no_improvement: 0,
    errored: 0, brain_wide_cap_reached: false, cumulative_cost_usd: 0, per_skill: [],
  };
  for (const skillName of skills) {
    if (out.cumulative_cost_usd >= opts.brainWideMaxCostUsd) {
      out.brain_wide_cap_reached = true;
      out.per_skill.push({ skill: skillName, outcome: 'skipped_cap', cost_usd: 0, reason: 'brain_wide_cap_reached' });
      continue;
    }
    const cap = Math.min(opts.perSkillMaxCostUsd, opts.brainWideMaxCostUsd - out.cumulative_cost_usd);
    const result = yield* Effect.result(runSkillOpt({
      engine: opts.engine, skillName, skillsDir: opts.skillsDir,
      benchmarkPath: path.join(opts.skillsDir, skillName, 'skillopt-benchmark.jsonl'),
      epochs: opts.epochs, batchSize: opts.batchSize, lr: opts.lr, lrSchedule: opts.lrSchedule,
      split: opts.split, optimizerModel: opts.optimizerModel, targetModel: opts.targetModel,
      judgeModel: opts.judgeModel, mode: 'patch', dryRun: opts.dryRun, noMutate: opts.noMutate,
      allowMutateBundled: opts.allowMutateBundled, bootstrapReviewed: false, json: true,
      maxCostUsd: cap, maxRuntimeMin: 30, force: opts.force,
    }));
    if (Result.isFailure(result)) {
      out.errored += 1;
      out.per_skill.push({ skill: skillName, outcome: 'errored', cost_usd: 0, reason: String(result.failure) });
      continue;
    }
    const spent = result.success.receipt.final_cost_usd ?? 0;
    out.cumulative_cost_usd += spent;
    out.skills_run += 1;
    if (result.success.outcome === 'accepted') out.accepted += 1;
    else if (result.success.outcome === 'no_improvement') out.no_improvement += 1;
    else if (result.success.outcome === 'errored') out.errored += 1;
    out.per_skill.push({
      skill: skillName, outcome: result.success.outcome, cost_usd: spent, receipt: result.success.receipt,
    });
  }
  return out;
});

export interface FleetOpts {
  /** Same shape as SkillOptOpts but with N target models instead of 1. */
  engine: BrainEngine;
  skillName: string;
  skillsDir: string;
  benchmarkPath: string;
  targetModels: string[];
  optimizerModel: string;
  judgeModel: string;
  epochs: number;
  batchSize: number;
  lr: number;
  lrSchedule: 'cosine' | 'linear' | 'constant';
  split: [number, number, number];
  dryRun: boolean;
  noMutate: boolean;
  allowMutateBundled: boolean;
  bootstrapReviewed: boolean;
  /** F11: optional held-out test set (one skill, so a single path is valid here). */
  heldOutPath?: string;
  maxCostUsd: number;
  maxRuntimeMin: number;
  force: boolean;
}

export interface FleetResult {
  skill: string;
  per_model: Array<{
    target_model: string;
    outcome: 'accepted' | 'no_improvement' | 'aborted' | 'errored';
    best_sel_score: number;
    final_cost_usd: number;
    receipt: RunReceipt;
  }>;
  best_model?: string;
  best_score?: number;
}

/**
 * Run N parallel SkillOpt invocations against the same skill with
 * different target models. Per-target-model receipts so the operator can
 * see which model the skill optimized best against.
 *
 * IMPORTANT: when targetModels.length > 1 AND noMutate is false, the
 * orchestrator's per-skill DB lock would serialize them anyway. We
 * force `noMutate: true` for fleet runs — the operator picks a winner
 * by inspecting the per-model receipts + best.md from each subdir.
 *
 * Each per-target invocation writes its outputs under
 * `skills/<name>/skillopt/fleet/<model-slug>/` instead of the canonical
 * `skills/<name>/skillopt/` path, so the receipts don't clobber each other.
 */
export const runFleet = Effect.fn('Skillopt.runFleet')(function*(opts: FleetOpts) {
  if (opts.targetModels.length === 0) throw new Error('runFleet: targetModels must be non-empty');
  const settled = yield* Effect.forEach(opts.targetModels, (targetModel) => Effect.result(Effect.gen(function*() {
    const slug = slugifyModel(targetModel);
    const fleetDir = path.join(opts.skillsDir, opts.skillName, 'skillopt', 'fleet', slug);
    fs.mkdirSync(fleetDir, { recursive: true });
    const perModelSkillsDir = path.join(fleetDir, 'staging');
    fs.mkdirSync(path.join(perModelSkillsDir, opts.skillName), { recursive: true });
    fs.copyFileSync(
      path.join(opts.skillsDir, opts.skillName, 'SKILL.md'),
      path.join(perModelSkillsDir, opts.skillName, 'SKILL.md'),
    );
    const result = yield* runSkillOpt({
      engine: opts.engine, skillName: opts.skillName, skillsDir: perModelSkillsDir,
      benchmarkPath: opts.benchmarkPath, epochs: opts.epochs, batchSize: opts.batchSize, lr: opts.lr,
      lrSchedule: opts.lrSchedule, split: opts.split, optimizerModel: opts.optimizerModel, targetModel,
      judgeModel: opts.judgeModel, mode: 'patch', dryRun: opts.dryRun, noMutate: true,
      allowMutateBundled: opts.allowMutateBundled, bootstrapReviewed: opts.bootstrapReviewed,
      ...(opts.heldOutPath ? { heldOutPath: opts.heldOutPath } : {}),
      json: true, maxCostUsd: opts.maxCostUsd, maxRuntimeMin: opts.maxRuntimeMin, force: opts.force,
    });
    return {
      target_model: targetModel,
      outcome: result.outcome,
      best_sel_score: result.receipt.best_sel_score ?? 0,
      final_cost_usd: result.receipt.final_cost_usd ?? 0,
      receipt: result.receipt,
    };
  })), { concurrency: 'unbounded' });
  const per_model = settled.map((result, index) => Result.isSuccess(result)
    ? result.success
    : {
      target_model: opts.targetModels[index]!, outcome: 'errored' as const,
      best_sel_score: 0, final_cost_usd: 0, receipt: {} as RunReceipt,
    });
  const result: FleetResult = { skill: opts.skillName, per_model };
  const winning = per_model.reduce<{ model: string; score: number } | null>((best, item) => {
    if (item.outcome !== 'accepted' && item.outcome !== 'no_improvement') return best;
    return best === null || item.best_sel_score > best.score
      ? { model: item.target_model, score: item.best_sel_score }
      : best;
  }, null);
  if (winning) {
    result.best_model = winning.model;
    result.best_score = winning.score;
  }
  return result;
});

function slugifyModel(model: string): string {
  return model.replace(/[^a-z0-9-]/gi, '-').toLowerCase();
}

function collectSkillsWithBenchmarks(skillsDir: string): string[] {
  if (!fs.existsSync(skillsDir)) return [];
  const out: string[] = [];
  for (const entry of fs.readdirSync(skillsDir)) {
    const dir = path.join(skillsDir, entry);
    let isDir = false;
    try { isDir = fs.statSync(dir).isDirectory(); } catch { /* skip */ }
    if (!isDir) continue;
    const benchPath = path.join(dir, 'skillopt-benchmark.jsonl');
    if (fs.existsSync(benchPath)) out.push(entry);
  }
  return out.sort();
}
