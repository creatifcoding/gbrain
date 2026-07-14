/**
 * SkillOpt dream-cycle phase wrapper.
 *
 * Walks every skill that has `skillopt-benchmark.jsonl` AND a stale
 * `last_run_at` (>7d by default; configurable). Per-skill cap $0.50;
 * brain-wide cap $2.00 (both configurable). Bundled-skill safety
 * (D16): bundled skills never auto-mutate — proposed.md is written
 * to `~/.gbrain/skillopt-proposed-bundled/<skill>.md` for review.
 *
 * Per-skill last-run state lives in `config` table keyed
 * `cycle.skillopt.last_run.<skill>` so the cycle is cheap to re-enter
 * (don't re-run the same skill every cycle).
 *
 * Each per-skill invocation runs with epochs=1 (incremental nightly
 * improvement, not full optimization). Users who want a full multi-epoch
 * run invoke `gbrain skillopt <name> --epochs N` directly.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { Effect, Result } from 'effect';
import type { BrainEngine } from '../engine.ts';
import { autoDetectSkillsDirReadOnly } from '../repo-root.ts';
import { resolveModel } from '../model-config.ts';
import { runSkillOpt } from './orchestrator.ts';
import { parseSplit } from './benchmark.ts';
import type { SkillOptOpts } from './types.ts';

export interface SkilloptPhaseOpts {
  engine: BrainEngine;
  dryRun?: boolean;
  signal?: AbortSignal;
}

export interface SkilloptPhaseResult {
  phase: 'skillopt';
  status: 'ok' | 'skipped' | 'warn' | 'fail';
  duration_ms: number;
  summary: string;
  details: Record<string, unknown>;
}

interface SkillCandidate {
  name: string;
  benchmarkPath: string;
  lastRunAt: number | null;
}

/** Default per-skill cost cap for the phase. */
const DEFAULT_PER_SKILL_CAP_USD = 0.50;
/** Default brain-wide cost cap for one cycle. */
const DEFAULT_BRAIN_WIDE_CAP_USD = 2.00;
/** Default stale threshold (skip skills that ran within this window). */
const DEFAULT_STALE_DAYS = 7;

export const runPhaseSkillopt = Effect.fn('Skillopt.runCyclePhase')(function*(opts: SkilloptPhaseOpts) {
  const { engine } = opts;
  const start = Date.now();
  const enabledResult = yield* Effect.result(
    Effect.tryPromise(() => engine.getConfig('cycle.skillopt.enabled')),
  );
  const enabled = Result.isSuccess(enabledResult) && enabledResult.success === 'true';
  if (!enabled) {
    return {
      phase: 'skillopt' as const, status: 'skipped' as const, duration_ms: Date.now() - start,
      summary: 'feature flag off (gbrain config set cycle.skillopt.enabled true to enable)',
      details: { reason: 'feature_flag_off' },
    };
  }
  const perSkillCap = yield* readNumericConfig(engine, 'cycle.skillopt.per_skill_cap_usd', DEFAULT_PER_SKILL_CAP_USD);
  const brainWideCap = yield* readNumericConfig(engine, 'cycle.skillopt.brain_wide_cap_usd', DEFAULT_BRAIN_WIDE_CAP_USD);
  const staleDays = yield* readNumericConfig(engine, 'cycle.skillopt.stale_days', DEFAULT_STALE_DAYS);
  const skillsDir = autoDetectSkillsDirReadOnly(process.cwd()).dir;
  if (!skillsDir) {
    return {
      phase: 'skillopt' as const, status: 'skipped' as const, duration_ms: Date.now() - start,
      summary: 'no skills directory found', details: { reason: 'no_skills_dir' },
    };
  }
  const candidates = yield* collectCandidates(engine, skillsDir, staleDays);
  if (candidates.length === 0) {
    return {
      phase: 'skillopt' as const, status: 'ok' as const, duration_ms: Date.now() - start,
      summary: 'no stale skills with benchmarks; nothing to optimize',
      details: { skills_scanned: 0, candidates: 0, brain_wide_cap_usd: brainWideCap },
    };
  }
  const optimizerModel = yield* Effect.tryPromise(() => resolveModel(engine, { tier: 'deep', fallback: 'anthropic:claude-opus-4-7' }));
  const targetModel = yield* Effect.tryPromise(() => resolveModel(engine, { tier: 'subagent', fallback: 'anthropic:claude-sonnet-4-6' }));
  const judgeModel = yield* Effect.tryPromise(() => resolveModel(engine, { tier: 'reasoning', fallback: 'anthropic:claude-sonnet-4-6' }));
  const results: Array<{ skill: string; outcome: string; cost_usd: number; reason?: string }> = [];
  let cumulativeCostUsd = 0;
  let skippedBrainWideCap = 0;
  for (const candidate of candidates) {
    if (opts.signal?.aborted) break;
    if (cumulativeCostUsd >= brainWideCap) {
      skippedBrainWideCap += 1;
      results.push({ skill: candidate.name, outcome: 'skipped', cost_usd: 0, reason: 'brain_wide_cap_reached' });
      continue;
    }
    const result = yield* Effect.result(runSkillOpt({
      engine, skillName: candidate.name, skillsDir, benchmarkPath: candidate.benchmarkPath,
      epochs: 1, batchSize: 4, lr: 4, lrSchedule: 'cosine', split: parseSplit('4:1:5'),
      optimizerModel, targetModel, judgeModel, mode: 'patch', dryRun: opts.dryRun ?? false,
      noMutate: true, allowMutateBundled: false, bootstrapReviewed: false, json: true,
      maxCostUsd: Math.min(perSkillCap, brainWideCap - cumulativeCostUsd), maxRuntimeMin: 10, force: false,
    }));
    if (Result.isFailure(result)) {
      results.push({ skill: candidate.name, outcome: 'errored', cost_usd: 0, reason: String(result.failure) });
      continue;
    }
    const spent = result.success.receipt.final_cost_usd ?? 0;
    cumulativeCostUsd += spent;
    results.push({ skill: candidate.name, outcome: result.success.outcome, cost_usd: spent });
    yield* Effect.result(
      Effect.tryPromise(() => engine.setConfig(`cycle.skillopt.last_run.${candidate.name}`, String(Date.now()))),
    );
  }
  const accepted = results.filter((result) => result.outcome === 'accepted').length;
  const noImprovement = results.filter((result) => result.outcome === 'no_improvement').length;
  const errored = results.filter((result) => result.outcome === 'errored').length;
  return {
    phase: 'skillopt' as const, status: errored > 0 ? 'warn' as const : 'ok' as const,
    duration_ms: Date.now() - start,
    summary: `optimized ${accepted}/${candidates.length} skills (${noImprovement} no-improvement, ${errored} errored, ${skippedBrainWideCap} skipped over brain-wide cap)`,
    details: {
      skills_scanned: candidates.length, accepted, no_improvement: noImprovement, errored,
      skipped_brain_wide_cap: skippedBrainWideCap, cumulative_cost_usd: cumulativeCostUsd,
      brain_wide_cap_usd: brainWideCap, per_skill_cap_usd: perSkillCap, results,
    },
  };
});

/**
 * Walk skillsDir and return skills that have a benchmark file AND a stale
 * last_run_at (older than staleDays, or never run).
 */
const collectCandidates = Effect.fn('Skillopt.collectCycleCandidates')(function*(
  engine: BrainEngine,
  skillsDir: string,
  staleDays: number,
) {
  const out: SkillCandidate[] = [];
  if (!fs.existsSync(skillsDir)) return out;
  const cutoffMs = Date.now() - staleDays * 86400 * 1000;
  for (const entry of fs.readdirSync(skillsDir)) {
    const skillDir = path.join(skillsDir, entry);
    if (!fs.statSync(skillDir).isDirectory()) continue;
    const benchmarkPath = path.join(skillDir, 'skillopt-benchmark.jsonl');
    if (!fs.existsSync(benchmarkPath)) continue;
    const lastRunResult = yield* Effect.result(
      Effect.tryPromise(() => engine.getConfig(`cycle.skillopt.last_run.${entry}`)),
    );
    const lastRunAt = Result.isSuccess(lastRunResult) && lastRunResult.success
      ? Number(lastRunResult.success)
      : null;
    if (lastRunAt !== null && lastRunAt >= cutoffMs) continue;
    out.push({ name: entry, benchmarkPath, lastRunAt });
  }
  return out;
});

const readNumericConfig = Effect.fn('Skillopt.readCycleNumber')(function*(
  engine: BrainEngine,
  key: string,
  defaultValue: number,
) {
  const configResult = yield* Effect.result(Effect.tryPromise(() => engine.getConfig(key)));
  const raw = Result.isSuccess(configResult) ? configResult.success : null;
  const value = raw ? Number(raw) : Number.NaN;
  return Number.isFinite(value) && value > 0 ? value : defaultValue;
});
