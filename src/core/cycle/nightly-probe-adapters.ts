/**
 * Bridge between `NightlyProbeDeps` (object-shape) and the existing CLI
 * functions (argv-shape) for `runEvalLongMemEval` + `runEvalCrossModal`.
 *
 * The adapter is still a domain Effect: it translates arguments, yields the
 * command Effects, and parses the controlled summary artifact. The outer CLI
 * owns gateway construction and Effect execution.
 */

import { readFileSync, existsSync } from 'node:fs';
import { Effect } from 'effect';
import { runEvalLongMemEval } from '../../commands/eval-longmemeval.ts';
import { runEvalCrossModal } from '../../commands/eval-cross-modal.ts';
import { AiGateway } from '../ai/gateway.ts';

/** Arguments accepted by the longmemeval adapter. */
export interface LongMemEvalProbeArgs {
  fixturePath: string;
  outputPath: string;
}

/** Arguments accepted by the cross-modal adapter. */
export interface CrossModalProbeArgs {
  batchPath: string;
  summaryPath: string;
  maxUsd: number;
}

/** Cross-modal batch summary shape (matches `--batch --json`'s envelope). */
export interface CrossModalBatchSummary {
  pass_count: number;
  fail_count: number;
  inconclusive_count: number;
  error_count: number;
  est_cost_usd: number;
  verdict: string;
}
export function runLongMemEvalForProbe(
  args: LongMemEvalProbeArgs,
): Effect.Effect<void, unknown, AiGateway> {
  return Effect.fn('runLongMemEvalForProbe')(function* () {
    yield* runEvalLongMemEval([args.fixturePath, '--output', args.outputPath]);
  })();
}
export function runCrossModalBatchForProbe(
  args: CrossModalProbeArgs,
): Effect.Effect<{ exitCode: number; summary: CrossModalBatchSummary }, unknown, AiGateway> {
  return Effect.fn('runCrossModalBatchForProbe')(function* () {
    const exitCode = yield* runEvalCrossModal([
      '--batch',
      args.batchPath,
      '--output',
      args.summaryPath,
      '--max-usd',
      String(args.maxUsd),
      '--yes',
      '--json',
    ]);

    if (!existsSync(args.summaryPath)) {
      return yield* Effect.fail(new Error(
        `nightly-probe-adapter: cross-modal --batch finished (exit ${exitCode}) but ` +
        `summary file is missing at ${args.summaryPath}. ` +
        'Hint: confirm the batch input JSONL is valid and writable.',
      ));
    }

    const raw = yield* Effect.try({
      try: () => readFileSync(args.summaryPath, 'utf-8'),
      catch: (cause) => new Error(
        `nightly-probe-adapter: could not read cross-modal summary at ${args.summaryPath}: ` +
        `${cause instanceof Error ? cause.message : String(cause)}`,
      ),
    });
    const parsed = yield* Effect.try({
      try: () => JSON.parse(raw) as unknown,
      catch: (cause) => new Error(
        `nightly-probe-adapter: cross-modal summary at ${args.summaryPath} is malformed JSON: ` +
        `${cause instanceof Error ? cause.message : String(cause)}. First 200 chars: ${raw.slice(0, 200)}`,
      ),
    });
    if (typeof parsed !== 'object' || parsed === null) {
      return yield* Effect.fail(new Error(
        `nightly-probe-adapter: cross-modal summary at ${args.summaryPath} is not a JSON object`,
      ));
    }

    const obj = parsed as Record<string, unknown>;
    return {
      exitCode,
      summary: {
        pass_count: Number(obj.pass_count ?? 0),
        fail_count: Number(obj.fail_count ?? 0),
        inconclusive_count: Number(obj.inconclusive_count ?? 0),
        error_count: Number(obj.error_count ?? 0),
        est_cost_usd: Number(obj.est_cost_usd ?? 0),
        verdict: typeof obj.verdict === 'string' ? obj.verdict : 'unknown',
      },
    };
  })();
}
