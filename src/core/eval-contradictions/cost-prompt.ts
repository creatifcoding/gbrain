/**
 * eval-contradictions/cost-prompt — Lane C cost-estimate prompt.
 *
 * Fires before the probe runs when PROMPT_VERSION has changed since the most
 * recent persisted run (so the operator sees the one-time re-judge cost up
 * front instead of being surprised by it inside an autopilot cycle). Pattern
 * mirrors `runPostUpgradeReembedPrompt` in post-upgrade-reembed.ts:
 *
 *   - TTY-only Ctrl-C window (default 10s; override via
 *     GBRAIN_PROBE_PROMPT_GRACE_SECONDS).
 *   - Non-TTY auto-proceeds with a stderr note (autopilot path).
 *   - GBRAIN_NO_PROBE_PROMPT=1 skips entirely.
 *
 * Independent of the runner's `--budget-usd` hard cap: this prompt informs;
 * the cap enforces. Both layers compose — operator sees the estimate, then
 * the runner halts mid-run if the live cost exceeds the cap.
 *
 * @deprecated v0.41.13.0 T16: this module is slated for delete in
 *   v0.41.14.0+ once `gbrain eval suspected-contradictions` is fully
 *   retrofitted onto `src/core/progressive-batch/` (the primitive's
 *   stage-report subsumes this prompt's UX). v0.41.13.0 leaves the
 *   module + its 1 caller unchanged for behavior parity; the retrofit
 *   needs a sampling-stage-aware design pass that didn't fit this PR.
 *   See TODOS.md: "v0.41.14.0: 9-site progressive-batch retrofit".
 */

import { Effect } from 'effect';
import type { BrainEngine } from '../engine.ts';
import { estimateUpperBoundCost } from './cost-tracker.ts';
import { PROMPT_VERSION } from './types.ts';

export interface CostPromptOpts {
  engine: BrainEngine;
  queryCount: number;
  topK: number;
  judgeModel: string;
  /** True when the user passed --yes; skip the prompt entirely. */
  yesOverride?: boolean;
  /** Override TTY detection for testing. */
  isTtyOverride?: boolean;
  /** Override stderr writer for testing. */
  stderrWriter?: (text: string) => void;
  /** Override the wait function for testing (returns 'proceed' or 'abort'). */
  waitFn?: (graceSeconds: number) => Effect.Effect<'proceed' | 'abort'>;
}

export type CostPromptResult =
  | { kind: 'proceed'; reason: 'env_skip' | 'yes_override' | 'no_version_change' | 'non_tty_auto' | 'tty_proceed' }
  | { kind: 'abort'; reason: 'tty_ctrl_c' };

const readLastPromptVersion = Effect.fn('EvalContradictions.readLastPromptVersion')(function*(engine: BrainEngine) {
  const rows = yield* Effect.tryPromise(() => engine.executeRaw<{ prompt_version: string }>(
    `SELECT prompt_version FROM eval_contradictions_runs ORDER BY ran_at DESC LIMIT 1`,
  )).pipe(Effect.catchAll(() => Effect.succeed([])));
  return rows.length > 0 && typeof rows[0]?.prompt_version === 'string'
    ? rows[0].prompt_version
    : null;
});

const defaultWaitFn = (graceSeconds: number): Effect.Effect<'proceed' | 'abort'> =>
  Effect.async((resume) => {
    let finished = false;
    const finish = (result: 'proceed' | 'abort') => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      process.removeListener('SIGINT', onSigint);
      resume(Effect.succeed(result));
    };
    const onSigint = () => finish('abort');
    process.on('SIGINT', onSigint);
    const timer = setTimeout(() => finish('proceed'), graceSeconds * 1000);
    return Effect.sync(() => {
      clearTimeout(timer);
      process.removeListener('SIGINT', onSigint);
    });
  });

/**
 * Public entry. Returns whether the runner should proceed. Honors the
 * --yes override, GBRAIN_NO_PROBE_PROMPT, TTY detection, and the persisted
 * last-run prompt_version comparison.
 */
export const maybePromptForCostBeforeProbe = Effect.fn('EvalContradictions.maybePromptForCostBeforeProbe')(function*(
  opts: CostPromptOpts,
) {
  if (opts.yesOverride) return { kind: 'proceed', reason: 'yes_override' } as const;
  if (process.env.GBRAIN_NO_PROBE_PROMPT === '1') return { kind: 'proceed', reason: 'env_skip' } as const;

  const lastVersion = yield* readLastPromptVersion(opts.engine);
  if (lastVersion === PROMPT_VERSION) return { kind: 'proceed', reason: 'no_version_change' } as const;

  const stderr = opts.stderrWriter ?? ((text: string) => process.stderr.write(text));
  const isTty = opts.isTtyOverride ?? (process.stderr.isTTY === true);
  const conservativePairsPerQuery = (opts.topK * (opts.topK - 1)) / 2 + opts.topK * 2;
  const estimatedCost = estimateUpperBoundCost({
    pairCount: opts.queryCount * conservativePairsPerQuery,
    queryCount: opts.queryCount,
    judgeModel: opts.judgeModel,
  });
  const banner = [
    `[contradiction probe] PROMPT_VERSION changed (${lastVersion ?? 'none'} → ${PROMPT_VERSION}).`,
    `Old verdicts in the persistent cache no longer apply; this run will re-judge from scratch.`,
    `Upper-bound estimate for ${opts.queryCount} queries × top-${opts.topK} on ${opts.judgeModel}: ~$${estimatedCost.toFixed(2)}.`,
    `(--budget-usd N hard-caps the run; default values are conservative.)`,
  ].join('\n');
  if (!isTty) {
    stderr(`${banner}\nNon-TTY: proceeding automatically. Set GBRAIN_NO_PROBE_PROMPT=1 to suppress.\n`);
    return { kind: 'proceed', reason: 'non_tty_auto' } as const;
  }
  const graceRaw = process.env.GBRAIN_PROBE_PROMPT_GRACE_SECONDS;
  const graceSeconds = graceRaw && Number.isFinite(Number(graceRaw)) && Number(graceRaw) >= 0 ? Number(graceRaw) : 10;
  stderr(`${banner}\nPress Ctrl-C within ${graceSeconds}s to abort, or wait to proceed.\n`);
  const decision = yield* (opts.waitFn ?? defaultWaitFn)(graceSeconds);
  if (decision === 'abort') {
    stderr(`[contradiction probe] aborted by Ctrl-C.\n`);
    return { kind: 'abort', reason: 'tty_ctrl_c' } as const;
  }
  return { kind: 'proceed', reason: 'tty_proceed' } as const;
});
