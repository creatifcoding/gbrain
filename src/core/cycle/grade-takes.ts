/**
 * v0.36.1.0 (T4) — grade_takes cycle phase.
 *
 * Walks unresolved takes that are old enough to have outcome data, retrieves
 * evidence from the brain, asks a judge model to verdict each one. Writes
 * verdicts to take_grade_cache. Optionally — only when operator has flipped
 * the opt-in config flag — auto-applies high-confidence verdicts to the
 * canonical takes table via engine.resolveTake.
 *
 * Auto-resolve posture (D17 — auto-resolve disabled by default):
 *   On a fresh install, grade_takes runs and writes verdicts to the cache,
 *   but `applied=false` on every row. Operator reviews the queue, then flips
 *   `cycle.grade_takes.auto_resolve.enabled: true` once trust is earned.
 *
 * Conservative threshold (D12):
 *   When auto_resolve.enabled is true, a verdict auto-applies only when
 *   confidence >= 0.95 (single-judge path; T5 ensemble path tightens this
 *   further). Schema enforces monotonic config tightening: tightening
 *   thresholds is always free, loosening requires --allow-loosen-confidence
 *   flag because relaxing after data accumulates silently shifts which
 *   historical resolutions count as auto-applied.
 *
 * Evidence retrieval status (v0.36.1.0 ship state):
 *   The default evidence retriever returns an "evidence-retrieval not yet
 *   wired" placeholder. Most verdicts produced by the stub-judge against
 *   the stub-evidence will be 'unresolvable'. Real retrieval (hybrid search
 *   over pages newer than the take's since_date, optionally augmented by a
 *   gateway web-search recipe in v0.37+) lands as a follow-up. The phase
 *   ships now so the wiring is real and the cache table accumulates
 *   verdicts even if early ones are conservative; operators get the
 *   end-to-end loop running ahead of the tuned-prompt arrival.
 *
 * Test seam: opts.judge + opts.evidenceRetriever are injected so the
 * phase runs hermetically in unit tests.
 */

import { Effect } from 'effect';
import { createHash } from 'node:crypto';
import { BaseCyclePhase, type ScopedReadOpts, type BasePhaseOpts } from './base-phase.ts';
import { AiGateway } from '../ai/gateway.ts';
import type { BudgetTrackerServiceShape } from '../budget/budget-tracker.ts';
import { GBrainError } from '../types.ts';
import { writeIncorrectResolution } from '../calibration/gstack-coupling.ts';
import type { OperationContext } from '../operations.ts';
import type { BrainEngine, Take, TakeResolution } from '../engine.ts';
import type { PhaseResult, PhaseStatus, CyclePhase } from '../cycle.ts';

/**
 * Bump when the judge prompt or the JSON output shape changes. Old verdicts
 * stay valid (composite cache key includes prompt_version); new runs re-spend
 * LLM tokens.
 */
export const GRADE_TAKES_PROMPT_VERSION = 'v0.36.1.0-stub';

export const GRADE_TAKE_PROMPT = `[v0.36.1.0-stub] You are grading a single forecasting take. The author
made this claim on the given date. Based on the evidence provided, did the
claim turn out to be:
- correct        (the world plays out as predicted)
- incorrect      (the world clearly contradicts the prediction)
- partial        (some aspects right, some wrong; or right direction wrong magnitude)
- unresolvable   (insufficient evidence; outcome still pending)

Output ONLY one JSON object with these fields:
- verdict        ('correct' | 'incorrect' | 'partial' | 'unresolvable')
- confidence     (number in [0,1]) — your self-reported confidence in this verdict.
- reasoning      (string, <=400 chars) — one short paragraph explaining what evidence drove the verdict.

If the evidence is sparse or ambiguous, return verdict='unresolvable' with
confidence reflecting the lack of evidence (NOT certainty of unresolvable).

TAKE:
  Claim:    {CLAIM}
  Kind:     {KIND}
  Holder:   {HOLDER}
  Made on:  {SINCE_DATE}
  Weight:   {WEIGHT}

EVIDENCE:
{EVIDENCE_BLOCK}
`;

/** Verdict from a single judge model. */
export interface JudgeVerdict {
  verdict: 'correct' | 'incorrect' | 'partial' | 'unresolvable';
  confidence: number;
  reasoning: string;
}

/** Effect-native judge seam; production requires AiGateway. */
export type JudgeFn = (input: {
  take: Take;
  evidence: string;
  modelHint?: string;
}) => Effect.Effect<JudgeVerdict, unknown, AiGateway>;

/**
 * Multi-judge ensemble verdict aggregation (E2, T5).
 *
 * Per D17 + D12 conservative posture: an ensemble verdict auto-applies only
 * when ALL three model verdicts agree AND the minimum confidence across the
 * three is >= the ensemble threshold (default 0.85). Anything less → cache
 * with applied=false (review-queue posture).
 *
 * 'unresolvable' verdicts NEVER count toward consensus (a single
 * 'unresolvable' result drops the agreement count). This is intentional —
 * one model saying "I can't tell" plus two saying "correct" should NOT
 * auto-apply 'correct'.
 */
export interface EnsembleVerdict {
  verdict: JudgeVerdict['verdict'];
  minConfidence: number;
  agreement: number; // 0..3, count of models that returned this verdict
  modelVerdicts: Array<{ modelId: string; verdict: JudgeVerdict['verdict']; confidence: number; failed?: boolean }>;
}

/**
 * Aggregate per-model verdicts into an EnsembleVerdict. Pure function.
 *
 * Algorithm:
 *  1. Filter out failed model responses (rejected promises in the caller).
 *  2. Tally verdict labels.
 *  3. Winner = label with the most votes. Ties: 'unresolvable' loses; any
 *     other label wins via deterministic alphabetical order.
 *  4. agreement = count of models that returned the winning label.
 *  5. minConfidence = MIN across the models that returned the winning label.
 *
 * Caller decides whether to auto-apply based on the (agreement === 3 AND
 * minConfidence >= threshold) rule.
 */
export function aggregateEnsemble(
  results: Array<{ modelId: string; verdict: JudgeVerdict | null }>,
): EnsembleVerdict {
  const modelVerdicts: EnsembleVerdict['modelVerdicts'] = results.map(r =>
    r.verdict
      ? { modelId: r.modelId, verdict: r.verdict.verdict, confidence: r.verdict.confidence }
      : { modelId: r.modelId, verdict: 'unresolvable', confidence: 0, failed: true },
  );

  // Tally only the non-failed verdicts.
  const tally = new Map<JudgeVerdict['verdict'], number>();
  for (const r of results) {
    if (!r.verdict) continue;
    tally.set(r.verdict.verdict, (tally.get(r.verdict.verdict) ?? 0) + 1);
  }

  // Pick the winner. Tie-break: prefer non-unresolvable, then alphabetical
  // for determinism.
  let winner: JudgeVerdict['verdict'] = 'unresolvable';
  let bestCount = 0;
  for (const [v, n] of tally.entries()) {
    if (n > bestCount) {
      winner = v;
      bestCount = n;
    } else if (n === bestCount) {
      // Tie. Prefer non-unresolvable.
      if (winner === 'unresolvable' && v !== 'unresolvable') {
        winner = v;
      } else if (v !== 'unresolvable' && winner !== 'unresolvable' && v < winner) {
        winner = v;
      }
    }
  }

  // minConfidence: min across the models that returned the winning label.
  let minConfidence = 1;
  let agreementCount = 0;
  for (const r of results) {
    if (r.verdict && r.verdict.verdict === winner) {
      agreementCount += 1;
      if (r.verdict.confidence < minConfidence) minConfidence = r.verdict.confidence;
    }
  }
  if (agreementCount === 0) minConfidence = 0;

  return { verdict: winner, minConfidence, agreement: agreementCount, modelVerdicts };
}

/** Effect-native evidence retrieval seam. */
export type EvidenceRetrieverFn = (
  take: Take,
  scope: ScopedReadOpts,
) => Effect.Effect<string, unknown>;

export interface GradeTakesOpts extends BasePhaseOpts {
  /** Minimum age in months before a take is eligible for grading. Default 6. */
  minAgeMonths?: number;
  /** Limit takes processed in this cycle. Default 50. */
  takeLimit?: number;
  /** Inject the judge model call (tests). */
  judge?: JudgeFn;
  /** Inject the evidence retriever (tests). */
  evidenceRetriever?: EvidenceRetrieverFn;
  /** Override prompt_version (tests). */
  promptVersion?: string;
  /** Judge model id; defaults to the configured chat model. */
  model?: string;
  /**
   * Auto-resolve verdicts above the confidence threshold. D17 default: false.
   * When false, every verdict lands in take_grade_cache with applied=false
   * (review-queue posture). When true, verdicts with confidence >= the
   * configured threshold get applied via engine.resolveTake.
   */
  autoResolve?: boolean;
  /**
   * Confidence threshold for auto-resolve. D12 default: 0.95. Schema-level
   * monotonic-tightening guard (loosening requires --allow-loosen-confidence)
   * lives in the takes resolution layer, not here.
   */
  autoResolveThreshold?: number;
  /** Identifier recorded as resolved_by when auto-applying. Default 'gbrain:grade_takes'. */
  resolvedByLabel?: string;
  /**
   * v0.36.1.0 (T11 / E4) — gstack-learnings coupling on incorrect/partial
   * auto-resolutions. Config gate: `cycle.grade_takes.write_gstack_learnings`.
   * Default false for external users (gstack may not be installed); Garry's
   * brain flips it true to opt in. Failures are non-fatal (warning).
   */
  writeGstackLearnings?: boolean;
  /**
   * E2 ensemble (T5): when true, borderline single-model verdicts
   * (0.6 <= confidence < 0.95) fire a 3-model ensemble tiebreaker. Default
   * false (single-model only).
   */
  useEnsemble?: boolean;
  /**
   * E2 ensemble judges. When useEnsemble=true and the single-model verdict
   * is borderline, all three judges are called in parallel via Promise.allSettled.
   * Defaults to [openai:gpt-4o, anthropic:claude-sonnet-4-6, google:gemini-1.5-pro]
   * via defaultJudge with model-string overrides. Tests inject deterministic
   * judges.
   */
  ensembleJudges?: Array<{ modelId: string; fn: JudgeFn }>;
  /**
   * E2 ensemble auto-apply threshold. Default 0.85 (D12 conservative): MIN
   * confidence across the agreeing models must be >= this AND agreement
   * must be 3/3 unanimous.
   */
  ensembleThreshold?: number;
  /**
   * E2 ensemble TRIGGER band [lower, upper). Single-model verdicts whose
   * confidence falls in this band invoke the ensemble. Default [0.6, 0.95).
   * Below the lower bound: single is clearly unresolvable / review-only.
   * Above the upper bound: single is sufficient.
   */
  ensembleTriggerBand?: [number, number];
}

export interface GradeTakesResult {
  takes_scanned: number;
  cache_hits: number;
  verdicts_written: number;
  auto_applied: number;
  too_recent: number;
  budget_exhausted: boolean;
  warnings: string[];
  /** E2 ensemble (T5): count of takes where the ensemble tiebreaker fired. */
  ensemble_invoked: number;
  /** E2 ensemble (T5): count of takes where ensemble produced 3/3 unanimous. */
  ensemble_unanimous: number;
}

/**
 * Compute the evidence_signature for the cache. SHA-256 of evidence text +
 * judge_model_id keeps the cache invalidation honest: re-running with new
 * evidence OR a different judge produces a fresh row.
 */
export function evidenceSignature(evidence: string, judgeModelId: string): string {
  return createHash('sha256').update(judgeModelId + '|' + evidence).digest('hex');
}

/**
 * Parse the judge model's JSON output. Tolerant of fence wrapping and
 * leading prose; returns null on unrecoverable parse failure.
 */
export function parseJudgeOutput(raw: string): JudgeVerdict | null {
  if (!raw || raw.trim().length === 0) return null;
  let text = raw.trim();
  const fenced = text.match(/^```(?:json)?\s*\n?([\s\S]*?)\n?```$/);
  if (fenced) text = (fenced[1] ?? '').trim();
  const firstObj = text.indexOf('{');
  if (firstObj === -1) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text.slice(firstObj));
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null) return null;
  const r = parsed as Record<string, unknown>;
  const validVerdicts = ['correct', 'incorrect', 'partial', 'unresolvable'] as const;
  const verdict = validVerdicts.includes(r.verdict as never) ? (r.verdict as JudgeVerdict['verdict']) : null;
  if (!verdict) return null;
  const confRaw = typeof r.confidence === 'number' ? r.confidence : Number.parseFloat(String(r.confidence ?? ''));
  if (!Number.isFinite(confRaw)) return null;
  const confidence = Math.max(0, Math.min(1, confRaw));
  const reasoning = typeof r.reasoning === 'string' ? r.reasoning.slice(0, 400) : '';
  return { verdict, confidence, reasoning };
}

/**
 * Default evidence retriever — v0.36.1.0 ship-state placeholder. Real
 * retrieval lands in v0.37+ via hybrid search over pages newer than the
 * take's since_date. Documented limitation per CDX-8 + D17.
 */
export function defaultEvidenceRetriever(
  take: Take,
  _scope: ScopedReadOpts,
): Effect.Effect<string> {
  return Effect.succeed(`[evidence retrieval not yet wired — v0.36.1.0 ship-state]
Take claim text (the only "evidence" available pre-T-retrieval-impl):
  ${take.claim}
Made on: ${take.since_date ?? 'unknown'}
`);
}

/**
 * Production judge — calls gateway.chat with the GRADE_TAKE_PROMPT.
 */
export function defaultJudge(input: {
  take: Take;
  evidence: string;
  modelHint?: string;
}): Effect.Effect<JudgeVerdict, unknown, AiGateway> {
  return Effect.fn('defaultGradeTakesJudge')(function* () {
    const prompt = GRADE_TAKE_PROMPT
      .replace('{CLAIM}', input.take.claim)
      .replace('{KIND}', input.take.kind)
      .replace('{HOLDER}', input.take.holder)
      .replace('{SINCE_DATE}', input.take.since_date ?? 'unknown')
      .replace('{WEIGHT}', String(input.take.weight))
      .replace('{EVIDENCE_BLOCK}', input.evidence);
    const gateway = yield* AiGateway;
    const result = yield* gateway.chat({
      messages: [{ role: 'user', content: prompt }],
      ...(input.modelHint ? { model: input.modelHint } : {}),
      maxTokens: 600,
    });
    return parseJudgeOutput(result.text) ?? {
      verdict: 'unresolvable' as const,
      confidence: 0.0,
      reasoning: 'judge_output_parse_failed',
    };
  })();
}

/**
 * Determine whether a take is old enough to grade. Defaults to 6 months.
 * Takes without since_date are NOT graded (we'd be hallucinating context).
 */
export function takeIsOldEnough(take: Take, minAgeMonths: number, now: Date = new Date()): boolean {
  if (!take.since_date) return false;
  const cutoff = new Date(now);
  cutoff.setMonth(cutoff.getMonth() - minAgeMonths);
  // Tolerant date parsing — since_date can be YYYY-MM-DD or YYYY-MM.
  const sinceStr = take.since_date.length === 7 ? take.since_date + '-15' : take.since_date;
  const sinceDate = new Date(sinceStr);
  if (Number.isNaN(sinceDate.getTime())) return false;
  return sinceDate.getTime() <= cutoff.getTime();
}

/**
 * Derive the TakeResolution for a verdict. 'unresolvable' DOES NOT auto-apply
 * — only correct/incorrect/partial do.
 */
function verdictToResolution(verdict: JudgeVerdict, resolvedByLabel: string): TakeResolution | null {
  if (verdict.verdict === 'unresolvable') return null;
  return {
    quality: verdict.verdict,
    resolvedBy: resolvedByLabel,
    source: `grade_takes:${GRADE_TAKES_PROMPT_VERSION}`,
  };
}

class GradeTakesPhase extends BaseCyclePhase {
  readonly name = 'grade_takes' as CyclePhase;
  protected readonly budgetUsdKey = 'cycle.grade_takes.budget_usd';
  protected readonly budgetUsdDefault = 3.0;

  protected override mapErrorCode(err: unknown): string {
    if (err instanceof GBrainError) return err.problem;
    if (err instanceof Error) {
      if (err.message.includes('budget') || err.message.includes('Budget')) return 'CALIBRATION_GRADE_BUDGET_EXHAUSTED';
      if (err.message.includes('parse')) return 'CALIBRATION_GRADE_PARSE_FAIL';
    }
    return 'GRADE_TAKES_UNKNOWN';
  }

  protected process(
    engine: BrainEngine,
    scope: ScopedReadOpts,
    _ctx: OperationContext,
    opts: GradeTakesOpts,
    tracker: BudgetTrackerServiceShape,
  ): Effect.Effect<{ summary: string; details: Record<string, unknown>; status?: PhaseStatus }, unknown, AiGateway | BudgetTrackerServiceShape> {
    const phase = this;
    return Effect.fn('GradeTakesPhase.process')(function* () {
      const judge = opts.judge ?? defaultJudge;
      const evidenceRetriever = opts.evidenceRetriever ?? defaultEvidenceRetriever;
      const promptVersion = opts.promptVersion ?? GRADE_TAKES_PROMPT_VERSION;
      const minAgeMonths = opts.minAgeMonths ?? 6;
      const takeLimit = opts.takeLimit ?? 50;
      const autoResolve = opts.autoResolve ?? false;
      const autoResolveThreshold = opts.autoResolveThreshold ?? 0.95;
      const resolvedByLabel = opts.resolvedByLabel ?? 'gbrain:grade_takes';
      const judgeModelId = opts.model ?? 'claude-sonnet-4-6';
      const ensembleThreshold = opts.ensembleThreshold ?? 0.85;
      const ensembleTriggerBand = opts.ensembleTriggerBand ?? [0.6, 0.95];
      const result: GradeTakesResult = {
        takes_scanned: 0,
        cache_hits: 0,
        verdicts_written: 0,
        auto_applied: 0,
        too_recent: 0,
        budget_exhausted: false,
        warnings: [],
        ensemble_invoked: 0,
        ensemble_unanimous: 0,
      };
      const takes = yield* Effect.tryPromise({
        try: () => engine.listTakes({
          resolved: false,
          active: true,
          sortBy: 'since_date',
          limit: takeLimit,
        }),
        catch: (cause) => cause,
      });
      opts.reporter?.start('grade_takes.takes' as never, takes.length);

      const now = new Date();
      for (const take of takes) {
        result.takes_scanned += 1;
        phase.tick(opts);
        if (!takeIsOldEnough(take, minAgeMonths, now)) {
          result.too_recent += 1;
          continue;
        }

        const evidence = yield* evidenceRetriever(take, scope);
        const signature = evidenceSignature(evidence, judgeModelId);
        const cached = yield* Effect.tryPromise({
          try: () => engine.executeRaw<{ verdict: string; confidence: number; applied: boolean }>(
            `SELECT verdict, confidence, applied FROM take_grade_cache
             WHERE take_id = $1 AND prompt_version = $2 AND judge_model_id = $3 AND evidence_signature = $4
             LIMIT 1`,
            [take.id, promptVersion, judgeModelId, signature],
          ),
          catch: (cause) => cause,
        });
        if (cached.length > 0) {
          result.cache_hits += 1;
          continue;
        }

        const budgetAttempt = yield* phase.checkBudget(tracker, {
          modelId: judgeModelId,
          estimatedInputTokens: 1200,
          maxOutputTokens: 400,
          kind: 'chat',
          label: phase.name,
        }).pipe(Effect.match({ onFailure: (left) => ({ _tag: 'Left' as const, left }), onSuccess: (right) => ({ _tag: 'Right' as const, right }) }));
        if (budgetAttempt._tag === 'Left') {
          const snapshot = yield* tracker.snapshot();
          result.budget_exhausted = true;
          result.warnings.push(
            `budget exhausted at take ${result.takes_scanned}/${takes.length} (cumulative $${snapshot.cumulativeCostUsd.toFixed(4)} / cap $${budgetAttempt.left.cap.toFixed(2)})`,
          );
          break;
        }

        const judged = yield* judge({ take, evidence, modelHint: opts.model }).pipe(Effect.match({ onFailure: (left) => ({ _tag: 'Left' as const, left }), onSuccess: (right) => ({ _tag: 'Right' as const, right }) }));
        if (judged._tag === 'Left') {
          const message = judged.left instanceof Error ? judged.left.message : String(judged.left);
          result.warnings.push(`judge failed on take ${take.id}: ${message}`);
          continue;
        }
        let recordedJudgeModelId = judgeModelId;
        let recordedVerdict = judged.right;
        let ensembleApplyEligible = false;
        const inBorderlineBand =
          recordedVerdict.confidence >= ensembleTriggerBand[0] &&
          recordedVerdict.confidence < ensembleTriggerBand[1] &&
          recordedVerdict.verdict !== 'unresolvable';

        if (opts.useEnsemble && inBorderlineBand && opts.ensembleJudges?.length) {
          result.ensemble_invoked += 1;
          const outcomes = yield* Effect.all(
            opts.ensembleJudges.map((ensembleJudge) =>
              ensembleJudge.fn({ take, evidence, modelHint: ensembleJudge.modelId }).pipe(Effect.match({ onFailure: (left) => ({ _tag: 'Left' as const, left }), onSuccess: (right) => ({ _tag: 'Right' as const, right }) }))),
          );
          const ensemble = aggregateEnsemble(opts.ensembleJudges.map((ensembleJudge, index) => {
            const outcome = outcomes[index]!;
            return {
              modelId: ensembleJudge.modelId,
              verdict: outcome._tag === 'Right' ? outcome.right : null,
            };
          }));
          recordedJudgeModelId = `ensemble:${opts.ensembleJudges.map((ensembleJudge) => ensembleJudge.modelId).join('+')}`;
          recordedVerdict = {
            verdict: ensemble.verdict as JudgeVerdict['verdict'],
            confidence: ensemble.minConfidence,
            reasoning: `ensemble agreement ${ensemble.agreement}/3; per-model: ${
              ensemble.modelVerdicts.map((model) => `${model.modelId}=${model.verdict}@${model.confidence.toFixed(2)}${model.failed ? '(failed)' : ''}`).join(', ')
            }`,
          };
          if (ensemble.agreement === 3) result.ensemble_unanimous += 1;
          ensembleApplyEligible =
            ensemble.agreement === 3 &&
            ensemble.minConfidence >= ensembleThreshold &&
            ensemble.verdict !== 'unresolvable';
        }

        const resolution = verdictToResolution(recordedVerdict, resolvedByLabel);
        const shouldApply = autoResolve && resolution !== null &&
          (recordedJudgeModelId.startsWith('ensemble:')
            ? ensembleApplyEligible
            : recordedVerdict.confidence >= autoResolveThreshold);
        const recordedSignature = recordedJudgeModelId === judgeModelId
          ? signature
          : evidenceSignature(evidence, recordedJudgeModelId);
        yield* Effect.tryPromise({
          try: () => engine.executeRaw(
            `INSERT INTO take_grade_cache
               (take_id, prompt_version, judge_model_id, evidence_signature, verdict, confidence, applied)
             VALUES ($1, $2, $3, $4, $5, $6, $7)
             ON CONFLICT (take_id, prompt_version, judge_model_id, evidence_signature) DO NOTHING`,
            [take.id, promptVersion, recordedJudgeModelId, recordedSignature, recordedVerdict.verdict, recordedVerdict.confidence, shouldApply],
          ),
          catch: (cause) => cause,
        });
        result.verdicts_written += 1;

        if (shouldApply && resolution) {
          const applied = yield* Effect.tryPromise({
            try: () => engine.resolveTake(take.page_id, take.row_num, resolution),
            catch: (cause) => cause,
          }).pipe(Effect.match({ onFailure: (left) => ({ _tag: 'Left' as const, left }), onSuccess: (right) => ({ _tag: 'Right' as const, right }) }));
          if (applied._tag === 'Left') {
            const message = applied.left instanceof Error ? applied.left.message : String(applied.left);
            result.warnings.push(`auto-apply failed on take ${take.id}: ${message}`);
            continue;
          }
          result.auto_applied += 1;
          if (
            (recordedVerdict.verdict === 'incorrect' || recordedVerdict.verdict === 'partial') &&
            opts.writeGstackLearnings === true
          ) {
            const coupling = yield* Effect.tryPromise({
              try: () => writeIncorrectResolution({
                event: {
                  takeId: take.id,
                  pageSlug: take.page_slug,
                  rowNum: take.row_num,
                  holder: take.holder,
                  claim: take.claim,
                  quality: recordedVerdict.verdict as 'incorrect' | 'partial',
                  weight: take.weight,
                  confidence: recordedVerdict.confidence,
                  reasoning: recordedVerdict.reasoning,
                },
                enabled: true,
              }),
              catch: (cause) => cause,
            }).pipe(Effect.match({ onFailure: (left) => ({ _tag: 'Left' as const, left }), onSuccess: (right) => ({ _tag: 'Right' as const, right }) }));
            if (coupling._tag === 'Right' && !coupling.right.written && coupling.right.reason !== 'config_disabled') {
              result.warnings.push(
                `gstack coupling skipped (take ${take.id}): ${coupling.right.reason}${coupling.right.error ? ` — ${coupling.right.error}` : ''}`,
              );
            }
          }
        }
      }

      opts.reporter?.finish();
      return {
        summary:
          `grade_takes: scanned ${result.takes_scanned} takes ` +
          `(${result.too_recent} too recent, ${result.cache_hits} cached, ` +
          `${result.verdicts_written} new verdicts, ${result.auto_applied} auto-applied)`,
        details: {
          ...result,
          prompt_version: promptVersion,
          auto_resolve: autoResolve,
          auto_resolve_threshold: autoResolveThreshold,
        },
        status: result.budget_exhausted ? 'warn' as const : 'ok' as const,
      };
    })();
  }
}

export function runPhaseGradeTakes(
  ctx: OperationContext,
  opts: GradeTakesOpts = {},
): Effect.Effect<PhaseResult, never, AiGateway | BudgetTrackerServiceShape> {
  return new GradeTakesPhase().run(ctx, opts);
}


export const __testing = {
  GradeTakesPhase,
  parseJudgeOutput,
  evidenceSignature,
  takeIsOldEnough,
  verdictToResolution,
  aggregateEnsemble,
};
