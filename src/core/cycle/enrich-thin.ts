/**
 * v0.41.39 (issue #1700) — cycle phase `enrich_thin`.
 *
 * Opt-in autopilot trickle around `runEnrichCore`. Default OFF; enable with
 * `gbrain config set cycle.enrich_thin.enabled true`. Each tick develops a few
 * thin (stub) pages per source so the brain gets smarter over time, not just
 * bigger — the issue's explicit payoff.
 *
 * Architecture mirrors `conversation-facts-backfill.ts` (the precedent):
 *
 *   - Per-source iteration HERE. PHASE_SCOPE='source' is taxonomy-only (no
 *     runtime fan-out exists yet); the wrapper loops `listSources(engine)`.
 *   - A brain-wide BudgetTrackerService layer is shared by every source
 *     operation, so the cycle cap applies across the whole tick.
 *   - Brain-wide walltime cap checked between sources.
 *   - Small per-source page cap (`max_pages_per_tick`, default 3) so a tick
 *     trickles rather than draining the whole stub backlog at once.
 *
 * Config keys (defaults explicit):
 *   cycle.enrich_thin.enabled                (false)
 *   cycle.enrich_thin.max_cost_usd           (1.00)   per source per tick
 *   cycle.enrich_thin.max_total_cost_usd     (5.00)   brain-wide per tick
 *   cycle.enrich_thin.max_total_walltime_min (30)     brain-wide per tick
 *   cycle.enrich_thin.max_pages_per_tick     (3)      per source per tick
 *   cycle.enrich_thin.types                  (["person","company"])
 *   cycle.enrich_thin.order                  ("inbound-links")
 *   cycle.enrich_thin.workers                (1)
 *   cycle.enrich_thin.model                  (configured chat model)
 */

import { Effect } from 'effect';
import type { BrainEngine } from '../engine.ts';
import type { PageType } from '../types.ts';
import { BudgetExhausted, BudgetTrackerService } from '../budget/budget-tracker.ts';
import { AiGateway } from '../ai/gateway.ts';
import { listSources } from '../sources-ops.ts';
import {
  runEnrichCore,
  DEFAULT_TYPES,
  ENRICH_ORDERS,
  type EnrichOrder,
  type EnrichResult,
} from '../../commands/enrich.ts';

export interface EnrichThinPhaseOpts {
  dryRun?: boolean;
  signal?: AbortSignal;
}

export interface EnrichThinPhaseResult {
  phase: 'enrich_thin';
  status: 'ok' | 'warn' | 'fail' | 'skipped';
  duration_ms: number;
  summary: string;
  details: Record<string, unknown>;
}

const CFG_PREFIX = 'cycle.enrich_thin';

interface ResolvedConfig {
  enabled: boolean;
  maxCostUsd: number;          // per source per tick
  maxTotalCostUsd: number;     // brain-wide per tick
  maxTotalWalltimeMin: number; // brain-wide per tick
  maxPagesPerTick: number;     // per source per tick
  types: PageType[];
  order: EnrichOrder;
  workers: number;
  model?: string;
}

const loadCfg = (engine: BrainEngine) => Effect.tryPromise(async () => {
  const get = (key: string) => engine.getConfig(`${CFG_PREFIX}.${key}`);
  const [enabled, maxCost, maxTotalCost, maxTotalWall, maxPages, typesRaw, orderRaw, workersRaw, model] = await Promise.all([
    get('enabled'), get('max_cost_usd'), get('max_total_cost_usd'), get('max_total_walltime_min'),
    get('max_pages_per_tick'), get('types'), get('order'), get('workers'), get('model'),
  ]);
  const numberOr = (raw: string | null, fallback: number) => {
    const parsed = raw === null ? Number.NaN : Number.parseFloat(raw);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
  };
  let types: PageType[] = [...DEFAULT_TYPES];
  try {
    const parsed = typesRaw ? JSON.parse(typesRaw) : null;
    if (Array.isArray(parsed)) {
      const valid = parsed.filter((value): value is PageType => typeof value === 'string' && value.length > 0);
      if (valid.length > 0) types = valid;
    }
  } catch {}
  return {
    enabled: enabled !== null && !['false', '0', 'no', 'off', ''].includes(enabled.trim().toLowerCase()),
    maxCostUsd: numberOr(maxCost, 1),
    maxTotalCostUsd: numberOr(maxTotalCost, 5),
    maxTotalWalltimeMin: numberOr(maxTotalWall, 30),
    maxPagesPerTick: Math.max(1, Number.parseInt(maxPages ?? '3', 10) || 3),
    types,
    order: orderRaw && (ENRICH_ORDERS as readonly string[]).includes(orderRaw.trim())
      ? orderRaw.trim() as EnrichOrder : 'inbound-links',
    workers: Math.max(1, Number.parseInt(workersRaw ?? '1', 10) || 1),
    model: model ?? undefined,
  } satisfies ResolvedConfig;
});

export const runPhaseEnrichThin = Effect.fn('Cycle.runEnrichThin')(function*(
  engine: BrainEngine,
  opts: EnrichThinPhaseOpts = {},
) {
  const cfg = yield* loadCfg(engine);
  if (!cfg.enabled) {
    return {
      phase: 'enrich_thin' as const, status: 'skipped' as const, duration_ms: 0,
      summary: 'cycle.enrich_thin.enabled=false (default OFF)',
      details: { reason: 'disabled', enable_hint: 'gbrain config set cycle.enrich_thin.enabled true' },
    };
  }
  const startedAt = Date.now();
  const gateway = yield* AiGateway;
  if (!opts.dryRun && !(yield* gateway.isAvailable('chat', cfg.model))) {
    return {
      phase: 'enrich_thin' as const, status: 'skipped' as const, duration_ms: Date.now() - startedAt,
      summary: 'no chat gateway configured', details: { reason: 'no_chat_gateway' },
    };
  }
  const sources = yield* Effect.tryPromise(() => listSources(engine));
  if (sources.length === 0) {
    return {
      phase: 'enrich_thin' as const, status: 'ok' as const, duration_ms: Date.now() - startedAt,
      summary: 'no sources to process', details: { sources_count: 0 },
    };
  }
  const tracker = yield* BudgetTrackerService;
  const results: Record<string, EnrichResult & { error?: string }> = {};
  let skippedByBrainWideWalltime = 0;
  for (let index = 0; index < sources.length; index++) {
    const source = sources[index]!;
    if (opts.signal?.aborted) return yield* Effect.fail(new Error('enrich_thin: aborted'));
    if (Date.now() - startedAt > cfg.maxTotalWalltimeMin * 60_000) {
      skippedByBrainWideWalltime = sources.length - index;
      break;
    }
    const budget = yield* tracker.snapshot();
    if (budget.maxCostUsd !== undefined && budget.cumulativeCostUsd >= budget.maxCostUsd) break;
    try {
      results[source.id] = yield* Effect.tryPromise(() => runEnrichCore(engine, {
        sourceId: source.id, types: cfg.types, order: cfg.order, limit: cfg.maxPagesPerTick,
        workers: cfg.workers, model: cfg.model, dryRun: opts.dryRun,
        maxCostUsd: cfg.maxCostUsd,
      }, opts.signal));
    } catch (error) {
      if (error instanceof BudgetExhausted) break;
      results[source.id] = {
        candidates_considered: 0, pages_enriched: 0, pages_skipped_insufficient: 0,
        pages_skipped_lock: 0, pages_skipped_disappeared: 0, pages_failed: 0,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }
  const spent = yield* tracker.snapshot();
  const totals = Object.values(results).reduce(
    (total, result) => ({
      enriched: total.enriched + result.pages_enriched,
      skipped_insufficient: total.skipped_insufficient + result.pages_skipped_insufficient,
      sources_processed: total.sources_processed + (result.error ? 0 : 1),
    }),
    { enriched: 0, skipped_insufficient: 0, sources_processed: 0 },
  );
  const status = Object.values(results).some((result) => result.error) ? 'warn' as const : 'ok' as const;
  return {
    phase: 'enrich_thin' as const, status, duration_ms: Date.now() - startedAt,
    summary: `${totals.enriched} page(s) enriched across ${totals.sources_processed}/${sources.length} sources, ~$${spent.cumulativeCostUsd.toFixed(4)} spent`,
    details: {
      sources_count: sources.length, ...totals, pages_enriched: totals.enriched,
      pages_skipped_insufficient: totals.skipped_insufficient, spent_usd: spent.cumulativeCostUsd,
      skipped_by_brain_wide_walltime: skippedByBrainWideWalltime, max_cost_usd: cfg.maxCostUsd,
      max_total_cost_usd: cfg.maxTotalCostUsd, max_pages_per_tick: cfg.maxPagesPerTick,
      types: cfg.types, order: cfg.order, per_source: results,
    },
  };
});
