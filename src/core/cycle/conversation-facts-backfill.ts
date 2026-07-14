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
 *   - Symmetric two-layer protection: per-source cap (`max_cost_usd` /
 *     `max_walltime_min`) AND brain-wide cap (`max_total_cost_usd` /
 *     `max_total_walltime_min`). Defaults: $1/source, $5 total, 20min/
 *     source, 30min total.
 *
 * Config keys (all defaults explicit):
 *
 *   cycle.conversation_facts_backfill.enabled              (false)
 *   cycle.conversation_facts_backfill.max_cost_usd         (1.00)
 *   cycle.conversation_facts_backfill.max_total_cost_usd   (5.00)
 *   cycle.conversation_facts_backfill.max_walltime_min     (20)
 *   cycle.conversation_facts_backfill.max_total_walltime_min (30)
 *   cycle.conversation_facts_backfill.types                (["conversation","meeting","slack","email"])
 *
 * `.types` is the single source of truth for "enabled types" — the CLI
 * default reads from the same key (Eng-v2 A2).
 */

import { Effect } from 'effect';
import type { BrainEngine } from '../engine.ts';
import { BudgetExhausted, BudgetTrackerService } from '../budget/budget-tracker.ts';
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
  maxCostUsd: number;          // per source per cycle
  maxTotalCostUsd: number;     // brain-wide per cycle
  maxWalltimeMin: number;      // per source per cycle
  maxTotalWalltimeMin: number; // brain-wide per cycle
  types: AllowedType[];
  /**
   * v0.41.15.0 (D9 in cycle context): in-process worker count per
   * per-source invocation. Default 1 — cycle is opt-in per CLAUDE.md,
   * and aggressive concurrency inside a 30-min walltime cap stays
   * opt-in via this config key. PGLite engines clamp to 1 regardless.
   */
  workers: number;
}

const loadCfg = (engine: BrainEngine) => Effect.tryPromise(async () => {
  const get = (key: string) => engine.getConfig(`${CFG_PREFIX}.${key}`);
  const [enabled, maxCost, maxTotalCost, maxWall, maxTotalWall, typesRaw, workersRaw] = await Promise.all([
    get('enabled'), get('max_cost_usd'), get('max_total_cost_usd'), get('max_walltime_min'),
    get('max_total_walltime_min'), get('types'), get('workers'),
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
  } catch {}
  const workers = Math.max(1, Number.parseInt(workersRaw ?? '1', 10) || 1);
  return {
    enabled: enabledFlag,
    maxCostUsd: numberOr(maxCost, 1),
    maxTotalCostUsd: numberOr(maxTotalCost, 5),
    maxWalltimeMin: numberOr(maxWall, 20),
    maxTotalWalltimeMin: numberOr(maxTotalWall, 30),
    types,
    workers,
  } satisfies ResolvedConfig;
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
  const startedAt = Date.now();
  const sources = yield* Effect.tryPromise(() => listSources(engine));
  if (sources.length === 0) {
    return {
      phase: 'conversation_facts_backfill' as const, status: 'ok' as const,
      duration_ms: Date.now() - startedAt, summary: 'no sources to process', details: { sources_count: 0 },
    };
  }
  const tracker = yield* BudgetTrackerService;
  const results: Record<string, ExtractConversationFactsResult & { error?: string }> = {};
  let skippedByBrainWideCap = 0;
  let skippedByBrainWideWalltime = 0;
  for (let index = 0; index < sources.length; index++) {
    const source = sources[index]!;
    if (opts.signal?.aborted) return yield* Effect.fail(new Error('conversation_facts_backfill: aborted'));
    if (Date.now() - startedAt > cfg.maxTotalWalltimeMin * 60_000) {
      skippedByBrainWideWalltime = sources.length - index;
      break;
    }
    try {
      const result = yield* Effect.tryPromise(() => runExtractConversationFactsCore(engine, {
        sourceId: source.id,
        types: cfg.types,
        dryRun: opts.dryRun,
        workers: cfg.workers,
      }, opts.signal));
      results[source.id] = result;
      if (result.budget_exhausted) {
        skippedByBrainWideCap = sources.length - index - 1;
        break;
      }
    } catch (error) {
      if (error instanceof BudgetExhausted) {
        skippedByBrainWideCap = sources.length - index - 1;
        break;
      }
      results[source.id] = {
        pages_considered: 0, pages_processed: 0, pages_skipped: 0, pages_skipped_too_large: 0,
        pages_skipped_disappeared: 0, pages_lock_skipped: 0, orphan_facts_cleaned: 0,
        segments_processed: 0, facts_extracted: 0, facts_inserted: 0,
        error: error instanceof Error ? error.message : String(error),
      };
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
