/**
 * v0.40.1.0 Track D / T6 — Nightly cross-modal quality probe phase.
 *
 * Once per 24h, runs the canonical quality pipeline:
 *   1. `gbrain eval longmemeval --by-type` against the committed nightly
 *      fixture (test/fixtures/longmemeval-nightly.jsonl) → JSONL output.
 *   2. `gbrain eval cross-modal --batch <jsonl> --max-usd $cap --yes`
 *      → batch summary with verdict.
 *   3. Audit JSONL row recording outcome / cost / pass-fail counts.
 *
 * Default: DISABLED. Opt-in via `gbrain config set
 * autopilot.nightly_quality_probe.enabled true`. Doctor surfaces a
 * paste-ready enable hint when disabled.
 */

import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { tmpdir } from 'node:os';
import { Effect } from 'effect';

import { logQualityProbeEvent, readRecentQualityProbeEvents } from '../audit-quality-probe.ts';

/** Run-once gate window in ms. 24h matches the "nightly" cadence. */
const NIGHTLY_WINDOW_MS = 24 * 60 * 60 * 1000;

/** Default max spend per run; matches eval-cross-modal --max-usd default. */
const DEFAULT_MAX_USD = 5.0;

/** Committed fixture used as the probe's input dataset. */
const NIGHTLY_FIXTURE_REL_PATH = 'test/fixtures/longmemeval-nightly.jsonl';

/** Result reported back to the cycle dispatcher / Minion handler. */
export interface NightlyProbeResult {
  outcome: 'pass' | 'fail' | 'inconclusive' | 'error' | 'budget_exceeded' | 'rate_limited' | 'no_embedding_key' | 'disabled';
  exit_code: number;
  detail?: string;
}

export interface CrossModalProbeSummary {
  pass_count: number;
  fail_count: number;
  inconclusive_count: number;
  error_count: number;
  est_cost_usd: number;
  verdict: string;
}

type ProbeEffect<A, R> = Effect.Effect<A, unknown, R>;

/** Every injectable side effect remains an Effect so the phase composes. */
export interface NightlyProbeDeps<R = never> {
  /** Returns true when the feature config flag is on. */
  isEnabled: () => ProbeEffect<boolean, R>;
  /** Returns true when an embedding provider is configured + reachable. */
  hasEmbeddingProvider: () => ProbeEffect<boolean, R>;
  /** Resolves the cost cap (config override OR DEFAULT_MAX_USD). */
  resolveMaxUsd: () => ProbeEffect<number, R>;
  /** Resolves the repo root so we can find the committed fixture. */
  resolveRepoRoot: () => ProbeEffect<string, R>;
  /** Runs the longmemeval command; returns the path to the JSONL output. */
  runLongMemEval: (args: { fixturePath: string; outputPath: string }) => ProbeEffect<void, R>;
  /** Runs the cross-modal batch; returns its exit code and parsed summary. */
  runCrossModalBatch: (args: {
    batchPath: string;
    summaryPath: string;
    maxUsd: number;
  }) => ProbeEffect<{ exitCode: number; summary?: CrossModalProbeSummary }, R>;
  /** Now provider — overridable for tests of the 24h rate limit. */
  now: () => Date;
}

/**
 * Pure function: decide whether the probe should run given the audit
 * history. Returns reason when skipping.
 */
export function shouldRunNightly(
  now: Date,
  recentEvents: ReadonlyArray<{ ts: string }>,
  windowMs: number = NIGHTLY_WINDOW_MS,
): { run: true } | { run: false; reason: 'rate_limited' } {
  const cutoff = now.getTime() - windowMs;
  for (const ev of recentEvents) {
    const ts = Date.parse(ev.ts);
    if (Number.isFinite(ts) && ts >= cutoff) {
      return { run: false, reason: 'rate_limited' };
    }
  }
  return { run: true };
}

function sha8File(p: string): string | undefined {
  try {
    const content = fs.readFileSync(p);
    return createHash('sha256').update(content).digest('hex').slice(0, 8);
  } catch {
    return undefined;
  }
}

function logProbeEvent(event: Parameters<typeof logQualityProbeEvent>[0]): Effect.Effect<void> {
  return Effect.sync(() => logQualityProbeEvent(event));
}

/**
 * Run the nightly probe. The dependency surface carries all provider and
 * command requirements; only the outer CLI/process edge executes it.
 */
export function runNightlyQualityProbe<R>(
  deps: NightlyProbeDeps<R>,
): Effect.Effect<NightlyProbeResult, never, R> {
  let fixtureSha8: string | undefined;

  const program = Effect.fn('runNightlyQualityProbe')(function* () {
    const enabled = yield* deps.isEnabled();
    if (!enabled) {
      return { outcome: 'disabled' as const, exit_code: 0, detail: 'feature flag off' };
    }

    const now = deps.now();
    const recent = yield* Effect.sync(() => readRecentQualityProbeEvents(2, now));
    const decision = shouldRunNightly(now, recent);
    if (!decision.run) {
      yield* logProbeEvent({
        outcome: 'rate_limited',
        exit_code: 0,
        pass_count: 0,
        fail_count: 0,
        inconclusive_count: 0,
        error_count: 0,
        est_cost_usd: 0,
        detail: 'already ran within 24h window',
      });
      return { outcome: 'rate_limited' as const, exit_code: 0, detail: 'already ran within 24h' };
    }

    const hasEmbed = yield* deps.hasEmbeddingProvider();
    if (!hasEmbed) {
      yield* Effect.sync(() => process.stderr.write(
        '[nightly-quality-probe] no embedding provider configured; skipping. ' +
        'Configure OPENAI_API_KEY / VOYAGE_API_KEY / ZEROENTROPY_API_KEY and re-enable.\n',
      ));
      yield* logProbeEvent({
        outcome: 'no_embedding_key',
        exit_code: 0,
        pass_count: 0,
        fail_count: 0,
        inconclusive_count: 0,
        error_count: 0,
        est_cost_usd: 0,
        detail: 'no embedding provider configured',
      });
      return { outcome: 'no_embedding_key' as const, exit_code: 0, detail: 'no embedding provider' };
    }

    const repoRoot = yield* deps.resolveRepoRoot();
    const fixturePath = path.join(repoRoot, NIGHTLY_FIXTURE_REL_PATH);
    const fixtureExists = yield* Effect.sync(() => fs.existsSync(fixturePath));
    if (!fixtureExists) {
      const detail = `nightly fixture not found at ${fixturePath}`;
      yield* Effect.sync(() => process.stderr.write(`[nightly-quality-probe] ${detail}\n`));
      yield* logProbeEvent({
        outcome: 'error',
        exit_code: 1,
        pass_count: 0,
        fail_count: 0,
        inconclusive_count: 0,
        error_count: 0,
        est_cost_usd: 0,
        detail,
      });
      return { outcome: 'error' as const, exit_code: 1, detail };
    }

    fixtureSha8 = yield* Effect.sync(() => sha8File(fixturePath));
    const maxUsd = (yield* deps.resolveMaxUsd()) ?? DEFAULT_MAX_USD;
    const workDir = yield* Effect.sync(() => fs.mkdtempSync(path.join(tmpdir(), 'nightly-probe-')));
    const lmeOutPath = path.join(workDir, 'lme-output.jsonl');
    const summaryPath = path.join(workDir, 'summary.json');

    const execute = Effect.fn('runNightlyQualityProbe.execute')(function* () {
      yield* deps.runLongMemEval({ fixturePath, outputPath: lmeOutPath });
      const { exitCode, summary } = yield* deps.runCrossModalBatch({
        batchPath: lmeOutPath,
        summaryPath,
        maxUsd,
      });

      const outcome: NightlyProbeResult['outcome'] = (() => {
        if (summary) {
          if (summary.verdict === 'pass') return 'pass';
          if (summary.verdict === 'fail') return 'fail';
          if (summary.verdict === 'inconclusive') return 'inconclusive';
          if (summary.verdict === 'error') return 'error';
        }
        return exitCode === 1 ? 'budget_exceeded' : 'error';
      })();

      yield* logProbeEvent({
        outcome,
        exit_code: exitCode,
        pass_count: summary?.pass_count ?? 0,
        fail_count: summary?.fail_count ?? 0,
        inconclusive_count: summary?.inconclusive_count ?? 0,
        error_count: summary?.error_count ?? 0,
        est_cost_usd: summary?.est_cost_usd ?? 0,
        fixture_sha8: fixtureSha8,
      });
      return { outcome, exit_code: exitCode };
    });

    return yield* execute().pipe(Effect.ensuring(Effect.sync(() => {
      fs.rmSync(workDir, { recursive: true, force: true });
    })));
  })();

  return program.pipe(Effect.catch((cause) => Effect.sync(() => {
    const detail = cause instanceof Error ? cause.message : String(cause);
    process.stderr.write(`[nightly-quality-probe] runtime error: ${detail}\n`);
    logQualityProbeEvent({
      outcome: 'error',
      exit_code: 1,
      pass_count: 0,
      fail_count: 0,
      inconclusive_count: 0,
      error_count: 0,
      est_cost_usd: 0,
      fixture_sha8: fixtureSha8,
      detail,
    });
    return { outcome: 'error' as const, exit_code: 1, detail };
  })));
}
