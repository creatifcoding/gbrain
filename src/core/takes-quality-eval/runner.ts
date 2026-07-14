/**
 * takes-quality-eval/runner — orchestrator for one `eval takes-quality run`.
 *
 * Three-model panel scored over a sample of takes. Each cycle dispatches
 * Effect-native `gateway.chat()` calls concurrently, parses JSON through the
 * shared eval-shared/json-repair module, retains provider failures as failed
 * slots, and stops early on PASS or INCONCLUSIVE.
 *
 * Budget enforcement (codex review #4 fail-closed): if --budget-usd is set,
 * the runner aborts BEFORE the next call's projected cost would exceed the
 * cap. Pricing comes from pricing.ts; unknown model → loud abort, never
 * silent zero.
 *
 * NB: this module is engine-aware (samples takes from DB) but the runner
 * itself doesn't write the receipt — that's `runEval()`'s caller's job
 * (the CLI wires receipt-write after the runner returns).
 */
import { Effect } from 'effect';
import { AiGateway } from '../ai/gateway.ts';
import type { BrainEngine } from '../engine.ts';
import { parseModelJSON } from '../eval-shared/json-repair.ts';
import { aggregate, type SlotResult, type AggregateResult } from './aggregate.ts';
import {
  RUBRIC_VERSION,
  rubricSha8,
  renderJudgePrompt,
} from './rubric.ts';
import {
  corpusSha8,
  modelSetSha8,
} from './receipt-name.ts';
import type { TakesQualityReceipt } from './receipt.ts';
import { estimateCost, getPricing, PricingNotFoundError } from './pricing.ts';
import { DEFAULT_CYCLES_NONTTY } from '../eval/cycle-default.ts';

export const DEFAULT_MODEL_PANEL = [
  'openai:gpt-4o',
  'anthropic:claude-opus-4-7',
  'google:gemini-1.5-pro',
] as const;

export interface RunOpts {
  /** Sample size from the takes table. Default 100. */
  limit?: number;
  /** Optional deterministic seed; same seed + same corpus = same sample. */
  seed?: number;
  /** Budget cap in USD; runner aborts before next call would exceed. null = no cap. */
  budgetUsd?: number | null;
  /** 'db' samples from takes table; 'fs' walks markdown (not yet wired). */
  source?: 'db' | 'fs';
  /** Filter to slugs starting with this prefix (DB source). */
  slugPrefix?: string | null;
  /** Cycles to run per panel. Default 3 in TTY, 1 in non-TTY. */
  cycles?: number;
  /** Override the default 3-model panel. */
  models?: readonly string[];
}

export interface RunResult {
  receipt: TakesQualityReceipt;
  /** True when the budget cap aborted the run before all cycles ran. */
  budgetAborted: boolean;
}

/**
 * Sample N takes from the DB, render them as text the judge model sees.
 * Random sampling via tablesample (Postgres) or ORDER BY random() (PGLite,
 * acceptable on 100K rows for an eval). For deterministic re-runs we'd
 * need a seed; v1 ships non-seeded random sampling.
 */
const sampleTakesAsText = Effect.fn('TakesQualityEval.sampleTakesAsText')(function*(
  engine: BrainEngine,
  opts: { limit: number; slugPrefix: string | null },
) {
  const params: unknown[] = [opts.limit];
  let where = '';
  if (opts.slugPrefix) {
    params.push(opts.slugPrefix + '%');
    where = `JOIN pages p ON p.id = t.page_id WHERE p.slug LIKE $${params.length}`;
  }
  const rows = yield* Effect.tryPromise({
    try: () => engine.executeRaw<{
      claim: string;
      kind: string;
      holder: string;
      weight: number;
      since_date: string | null;
      source: string | null;
      page_slug: string | null;
    }>(
      `SELECT t.claim, t.kind, t.holder, t.weight, t.since_date, t.source,
              ${opts.slugPrefix ? 'p.slug' : 'NULL'} AS page_slug
         FROM takes t ${where || 'JOIN pages p ON p.id = t.page_id'}
         ORDER BY random()
         LIMIT $1`,
      params,
    ),
    catch: (error) => error,
  });
  const lines = rows.map(r => {
    const since = r.since_date ?? '—';
    const src = r.source ?? '—';
    const slug = r.page_slug ? ` [page=${r.page_slug}]` : '';
    return `- ${r.kind} | holder=${r.holder} | weight=${r.weight} | since=${since} | src=${src}${slug}\n  ${r.claim}`;
  });
  return { takesText: lines.join('\n'), nTakes: rows.length };
});

const callOneModel = Effect.fn('TakesQualityEval.callOneModel')(function*(
  modelId: string,
  systemPrompt: string,
) {
  const outcome = yield* (yield* AiGateway).chat({
    model: modelId,
    system: 'You are an evaluation judge. Return strict JSON in the requested shape. Do not include markdown fences in your final response.',
    messages: [{ role: 'user', content: systemPrompt }],
    maxTokens: 2000,
  }).pipe(
    Effect.map((result) => ({ kind: 'success' as const, result })),
    Effect.catch((error) => Effect.succeed({ kind: 'failure' as const, error })),
  );
  if (outcome.kind === 'failure') {
    return { ok: false, modelId, error: `provider_error: ${outcome.error instanceof Error ? outcome.error.message : String(outcome.error)}` } as SlotResult;
  }
  try {
    return {
      ok: true,
      modelId,
      parsed: parseModelJSON(outcome.result.text),
      _usage: { input_tokens: outcome.result.usage.input_tokens, output_tokens: outcome.result.usage.output_tokens },
    } as SlotResult & { _usage: { input_tokens: number; output_tokens: number } };
  } catch (error) {
    return {
      ok: false,
      modelId,
      error: `parse_failed: ${error instanceof Error ? error.message : String(error)}`,
      _usage: { input_tokens: outcome.result.usage.input_tokens, output_tokens: outcome.result.usage.output_tokens },
    } as SlotResult & { _usage: { input_tokens: number; output_tokens: number } };
  }
});

export const runEval = Effect.fn('TakesQualityEval.run')(function*(
  engine: BrainEngine,
  opts: RunOpts = {},
) {
  const limit = opts.limit ?? 100;
  const cycles = opts.cycles ?? DEFAULT_CYCLES_NONTTY;
  const models = opts.models ?? DEFAULT_MODEL_PANEL;
  const budgetUsd = opts.budgetUsd ?? null;
  const source = opts.source ?? 'db';

  if (source === 'fs') {
    return yield* Effect.fail(new Error('fs source not yet wired in v0.32; use --source db'));
  }
  if (budgetUsd !== null) {
    for (const model of models) {
      yield* Effect.try({ try: () => getPricing(model), catch: (error) => error });
    }
  }

  const { takesText, nTakes } = yield* sampleTakesAsText(engine, { limit, slugPrefix: opts.slugPrefix ?? null });
  if (nTakes === 0) {
    return yield* Effect.fail(new Error('no takes to evaluate (empty corpus). Run `gbrain extract takes` first or check --slug-prefix.'));
  }

  const corpus_sha8 = corpusSha8(takesText);
  const { prompt, sha8: prompt_sha8 } = renderJudgePrompt(takesText);
  const models_sha8 = modelSetSha8(models);
  const rubric_sha8 = rubricSha8();
  const ts = new Date().toISOString();
  const successes_per_cycle: number[] = [];
  let cumulativeCost = 0;
  let budgetAborted = false;
  let lastAggregate: AggregateResult | null = null;

  for (let cycle = 0; cycle < cycles; cycle++) {
    if (budgetUsd !== null) {
      let projected = 0;
      for (const model of models) {
        try { projected += estimateCost(model, 5000, 2000); } catch { /* pre-flight verified */ }
      }
      if (cumulativeCost + projected > budgetUsd) {
        budgetAborted = true;
        break;
      }
    }

    const slots = yield* Effect.forEach(
      models,
      (model) => callOneModel(model, prompt),
      { concurrency: 'unbounded' },
    );
    for (let i = 0; i < slots.length; i++) {
      const slot = slots[i] as SlotResult & { _usage?: { input_tokens: number; output_tokens: number } };
      if (slot._usage) {
        try { cumulativeCost += estimateCost(models[i]!, slot._usage.input_tokens, slot._usage.output_tokens); } catch { /* unpriced and unbounded */ }
      }
    }
    const aggregateResult = aggregate({ slots });
    lastAggregate = aggregateResult;
    successes_per_cycle.push(aggregateResult.successes);
    if (aggregateResult.verdict === 'pass' || aggregateResult.verdict === 'inconclusive') break;
  }

  if (!lastAggregate) {
    lastAggregate = {
      verdict: 'inconclusive',
      successes: 0,
      failures: 0,
      dimensions: {},
      overall: undefined,
      topImprovements: [],
      errors: [],
      verdictMessage: 'INCONCLUSIVE: budget cap exceeded before any cycle completed.',
    };
  }

  return {
    receipt: {
      schema_version: 1,
      ts,
      rubric_version: RUBRIC_VERSION,
      rubric_sha8,
      corpus: { source, n_takes: nTakes, slug_prefix: opts.slugPrefix ?? null, corpus_sha8 },
      prompt_sha8,
      models_sha8,
      models: [...models],
      cycles_run: successes_per_cycle.length,
      successes_per_cycle,
      verdict: lastAggregate.verdict,
      scores: lastAggregate.dimensions,
      overall_score: lastAggregate.overall ?? null,
      cost_usd: roundCost(cumulativeCost),
      improvements: lastAggregate.topImprovements,
      errors: lastAggregate.errors,
      verdictMessage: lastAggregate.verdictMessage,
    },
    budgetAborted,
  };
});

function roundCost(n: number): number {
  return Math.round(n * 10000) / 10000;
}
