/**
 * v0.41.11.0 — cycle phase `conversation_facts_backfill`.
 *
 * Opt-in autopilot wrapper around `runExtractConversationFactsCore`.
 * Default OFF; user enables explicitly via
 * `gbrain config set cycle.conversation_facts_backfill.enabled true`.
 *
 * Architecture (per CEO + eng review + Codex outside voice):
 *
 *   - Per-source iteration HERE. PHASE_SCOPE='source' is taxonomy-only
 *     (cycle.ts:131 documents this); no runtime fanout exists yet. The
 *     wrapper enumerates `listSources(engine)` and loops over per-source
 *     core invocations directly.
 *
 *   - A brain-wide BudgetTrackerService is supplied by the phase layer and
 *     consumed by every per-source invocation. The service owns the shared
 *     accounting state and enforces the tick cap across the entire loop.
 *
 *   - Brain-wide walltime cap (Eng-v2 A4) enforced by checking
 *     `Date.now() - startedAt > maxTotalWalltimeMs` between sources.
 *     When exceeded, remaining sources skipped + recorded in
 *     `result.skipped_by_brain_wide_walltime`.
 *
 *   - A single brain-wide cost/runtime cap is installed in the phase's
 *     BudgetTrackerService layer. The gateway and every source share that
 *     service, so BudgetExhausted stops the remaining sources deterministically.
 *
 * Config keys (all defaults explicit):
 *
 *   cycle.conversation_facts_backfill.enabled                (false)
 *   cycle.conversation_facts_backfill.max_total_cost_usd     (5.00)
 *   cycle.conversation_facts_backfill.max_total_walltime_min (30)
 *   cycle.conversation_facts_backfill.types                  (["conversation","meeting","slack","email"])
 *
 * `.types` is the single source of truth for "enabled types" — the CLI
 * default reads from the same key (Eng-v2 A2).
 */

import { Effect, Layer } from 'effect';
import type { BrainEngine } from '../engine.ts';
import { BudgetExhausted, BudgetTrackerService, makeBudgetTrackerLayer } from '../budget/budget-tracker.ts';
import { makeAiGatewayLiveLayer } from '../ai/provider-adapter-live.ts';
import { buildGatewayConfig } from '../ai/build-gateway-config.ts';
import { loadConfig } from '../config.ts';
import { listSources } from '../sources-ops.ts';
import {
  runExtractConversationFactsCore,
  ALLOWED_TYPES,
  type AllowedType,
  type ExtractConversationFactsResult,
} from '../../commands/extract-conversation-facts.ts';

/** Per-phase wrapper opts. */
export interface ConversationFactsBackfillPhaseOpts {
  dryRun?: boolean;
  signal?: AbortSignal;
}

/** Phase return shape (matches PhaseResult contract from cycle.ts). */
export interface ConversationFactsBackfillPhaseResult {
  phase: 'conversation_facts_backfill';
  status: 'ok' | 'warn' | 'fail' | 'skipped';
  duration_ms: number;
  summary: string;
  details: Record<string, unknown>;
}

const CFG_PREFIX = 'cycle.conversation_facts_backfill';

interface ResolvedConfig {
  enabled: boolean;
  maxTotalCostUsd: number;
  maxTotalWalltimeMin: number;
  types: AllowedType[];
  /**
   * v0.41.15.0 (D9 in cycle context): in-process worker count per
   * source invocation. PGLite engines clamp to 1 regardless.
   */
  workers: number;
}

const loadCfg = Effect.fn('Cycle.loadConversationFactsBackfillConfig')(function*(engine: BrainEngine) {
  const [enabled, maxTotalCost, maxTotalWall, typesRaw, workersRaw] = yield* Effect.all([
    Effect.tryPromise({
      try: () => engine.getConfig(`${CFG_PREFIX}.enabled`),
      catch: (cause) => cause,
    }),
    Effect.tryPromise({
      try: () => engine.getConfig(`${CFG_PREFIX}.max_total_cost_usd`),
      catch: (cause) => cause,
    }),
    Effect.tryPromise({
      try: () => engine.getConfig(`${CFG_PREFIX}.max_total_walltime_min`),
      catch: (cause) => cause,
    }),
    Effect.tryPromise({
      try: () => engine.getConfig(`${CFG_PREFIX}.types`),
      catch: (cause) => cause,
    }),
    Effect.tryPromise({
      try: () => engine.getConfig(`${CFG_PREFIX}.workers`),
      catch: (cause) => cause,
    }),
  ]);
  const enabledFlag = enabled !== null && !['false', '0', 'no', 'off', ''].includes(enabled.trim().toLowerCase());
  const numberOr = (raw: string | null, fallback: number) => {
    const parsed = raw === null ? Number.NaN : Number.parseFloat(raw);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
  };
  let types: AllowedType[] = [...ALLOWED_TYPES];
  try {
    const parsed = typesRaw ? JSON.parse(typesRaw) : null;
    if (Array.isArray(parsed)) {
      const valid = parsed.filter((value): value is AllowedType =>
        typeof value === 'string' && (ALLOWED_TYPES as readonly string[]).includes(value),
      );
      if (valid.length > 0) types = valid;
    }
  } catch {
    // Invalid config falls back to the complete, safe allowlist.
  }
  return {
    enabled: enabledFlag,
    maxTotalCostUsd: numberOr(maxTotalCost, 5),
    maxTotalWalltimeMin: numberOr(maxTotalWall, 30),
    types,
    workers: Math.max(1, Number.parseInt(workersRaw ?? '1', 10) || 1),
  } satisfies ResolvedConfig;
});

const failedSourceResult = (error: unknown): ExtractConversationFactsResult & { error: string } => ({
  pages_considered: 0,
  pages_processed: 0,
  pages_skipped: 0,
  pages_skipped_too_large: 0,
  pages_skipped_disappeared: 0,
  pages_lock_skipped: 0,
  orphan_facts_cleaned: 0,
  segments_processed: 0,
  facts_extracted: 0,
  facts_inserted: 0,
  error: error instanceof Error ? error.message : String(error),
});

const runEnabledPhase = Effect.fn('Cycle.runEnabledConversationFactsBackfill')(function*(
  engine: BrainEngine,
  cfg: ResolvedConfig,
  opts: ConversationFactsBackfillPhaseOpts,
) {
  const startedAt = Date.now();
  const sources = yield* Effect.tryPromise({
    try: () => listSources(engine),
    catch: (cause) => cause,
  });
  if (sources.length === 0) {
    return {
      phase: 'conversation_facts_backfill' as const,
      status: 'ok' as const,
      duration_ms: Date.now() - startedAt,
      summary: 'no sources to process',
      details: { sources_count: 0 },
    };
  }

  const tracker = yield* BudgetTrackerService;
  const results: Record<string, ExtractConversationFactsResult & { error?: string }> = {};
  let skippedByBrainWideCap = 0;
  let skippedByBrainWideWalltime = 0;
  for (let index = 0; index < sources.length; index++) {
    const source = sources[index]!;
    if (opts.signal?.aborted) {
      return yield* Effect.fail(new Error('conversation_facts_backfill: aborted'));
    }
    if (Date.now() - startedAt > cfg.maxTotalWalltimeMin * 60_000) {
      skippedByBrainWideWalltime = sources.length - index;
      break;
    }

    const outcome = yield* runExtractConversationFactsCore(engine, {
      sourceId: source.id,
      types: cfg.types,
      dryRun: opts.dryRun,
      workers: cfg.workers,
    }, opts.signal).pipe(Effect.match({
      onFailure: (error) => ({ _tag: 'Failure' as const, error }),
      onSuccess: (result) => ({ _tag: 'Success' as const, result }),
    }));
    if (outcome._tag === 'Failure') {
      if (outcome.error instanceof BudgetExhausted) {
        skippedByBrainWideCap = sources.length - index - 1;
        break;
      }
      results[source.id] = failedSourceResult(outcome.error);
      continue;
    }

    results[source.id] = outcome.result;
    if (outcome.result.budget_exhausted) {
      skippedByBrainWideCap = sources.length - index - 1;
      break;
    }
  }

  const snapshot = yield* tracker.snapshot();
  const totals = Object.values(results).reduce(
    (total, result) => ({
      pages_processed: total.pages_processed + result.pages_processed,
      pages_skipped: total.pages_skipped + result.pages_skipped,
      facts_inserted: total.facts_inserted + result.facts_inserted,
      sources_processed: total.sources_processed + (result.error ? 0 : 1),
    }),
    { pages_processed: 0, pages_skipped: 0, facts_inserted: 0, sources_processed: 0 },
  );
  const status = Object.values(results).some((result) => result.error) ? 'warn' as const : 'ok' as const;
  return {
    phase: 'conversation_facts_backfill' as const,
    status,
    duration_ms: Date.now() - startedAt,
    summary: `${totals.facts_inserted} facts inserted across ${totals.sources_processed}/${sources.length} sources, ~$${snapshot.cumulativeCostUsd.toFixed(4)} spent`,
    details: {
      sources_count: sources.length,
      ...totals,
      spent_usd: snapshot.cumulativeCostUsd,
      skipped_by_brain_wide_cap: skippedByBrainWideCap,
      skipped_by_brain_wide_walltime: skippedByBrainWideWalltime,
      types: cfg.types,
      max_total_cost_usd: cfg.maxTotalCostUsd,
      max_total_walltime_min: cfg.maxTotalWalltimeMin,
      per_source: results,
    },
  };
});

export const runPhaseConversationFactsBackfill = Effect.fn('Cycle.runConversationFactsBackfill')(function*(
  engine: BrainEngine,
  opts: ConversationFactsBackfillPhaseOpts = {},
) {
  const cfg = yield* loadCfg(engine);
  if (!cfg.enabled) {
    return {
      phase: 'conversation_facts_backfill' as const,
      status: 'skipped' as const,
      duration_ms: 0,
      summary: 'cycle.conversation_facts_backfill.enabled=false (default OFF)',
      details: { reason: 'disabled', enable_hint: 'gbrain config set cycle.conversation_facts_backfill.enabled true' },
    };
  }

  const budget = makeBudgetTrackerLayer({
    maxCostUsd: cfg.maxTotalCostUsd,
    maxRuntimeMs: cfg.maxTotalWalltimeMin * 60_000,
    label: 'cycle:conversation_facts_backfill',
  });
  const services = makeAiGatewayLiveLayer(
    buildGatewayConfig(loadConfig() ?? { engine: engine.kind }),
  ).pipe(Layer.provideMerge(budget));
  return yield* runEnabledPhase(engine, cfg, opts).pipe(Effect.provide(services));
});
