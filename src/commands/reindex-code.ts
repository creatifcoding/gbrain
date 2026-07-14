/**
 * v0.21.0 Cathedral II Layer 13 (E2) — `gbrain reindex-code`.
 *
 * Explicit backfill for v0.19.0 → v0.21.0 brains. Layer 12's
 * `sources.chunker_version` gate forces a re-walk next sync on any source
 * whose working tree hasn't drifted, but users who want the benefits NOW
 * (before the next sync) get this: walk every page where type='code', read
 * compiled_truth + frontmatter.file, re-import via importCodeFile. Pages
 * flow through the same code path as normal sync (chunker + embeddings +
 * content_hash folding), so a reindex is bit-identical to a fresh sync.
 *
 * Flags:
 *   --source <id>   Scope to one sources row. Omit = all code pages.
 *   --dry-run       Preview cost + page count, exit 0.
 *   --yes           Skip interactive [y/N]. Required for non-TTY + non-JSON.
 *   --json          Machine-readable ConfirmationRequired / result envelope.
 *   --force         Bypass importCodeFile's content_hash early-return. Use
 *                   this for paranoid full reindex when content_hash equals
 *                   but you still want a re-chunk + re-embed pass.
 *
 * Batched in chunks of 100 pages to avoid OOM on 47K-page brains (codex
 * review Finding 4.4). Idempotent: re-running on already-reindexed pages
 * is a no-op unless --force is passed.
 */

import { Effect, Layer } from 'effect';
import type { BrainEngine } from '../core/engine.ts';
import { loadConfig } from '../core/config.ts';
import { buildGatewayConfig } from '../core/ai/build-gateway-config.ts';
import { runWithAiGateway } from './ai-gateway-runtime.ts';
import { importCodeFile } from '../core/import-file.ts';
import { estimateTokens } from '../core/chunkers/code.ts';
import { getEmbeddingModelName, estimateEmbeddingCostUsd } from '../core/embedding.ts';
import { errorFor, serializeError } from '../core/errors.ts';
import { createInterface } from 'readline';
import { createProgress } from '../core/progress.ts';
import { getCliOptions, cliOptsToProgressOptions } from '../core/cli-options.ts';
import {
  BudgetExhausted,
  BudgetTrackerService,
  makeBudgetTrackerLayer,
} from '../core/budget/budget-tracker.ts';
import { AiGateway, makeAiGatewayLayer } from '../core/ai/gateway.ts';
import { makeAiProviderAdapterLive } from '../core/ai/provider-adapter-live.ts';
import { buildGatewayConfig } from '../core/ai/build-gateway-config.ts';
import { loadConfig, type GBrainConfig } from '../core/config.ts';
import { parseWorkers, resolveWorkersWithClamp } from '../core/sync-concurrency.ts';
import { resolveSpendPosture } from '../core/spend-posture.ts';

export interface ReindexCodeOpts {
  sourceId?: string;
  dryRun?: boolean;
  yes?: boolean;
  json?: boolean;
  force?: boolean;
  noEmbed?: boolean;
  /** Page batch size. Default 100 (codex Finding 4.4 OOM protection). */
  batchSize?: number;
  /**
   * Cap embedding spend in USD. Default undefined = no cap (legacy behavior).
   * The outer command layer supplies a scoped BudgetTrackerService to every
   * invocation, so gateway-routed embedding reservations enforce the cap.
   * BudgetExhausted preserves completed pages and aborts the remaining work.
   */
  maxCostUsd?: number;
  /**
   * v0.41.15.0 (T11, D9): per-batch parallel workers. Default 1.
   * PGLite clamps to 1. Recommended 4-8 for large code corpora.
   * BudgetExhausted from any worker aborts the pool via the worker-
   * pool's D13 bypass — the budget cap stays load-bearing under
   * concurrency.
   */
  workers?: number;
}

export interface ReindexCodeResult {
  status: 'ok' | 'dry_run' | 'cancelled' | 'source_id_required';
  codePages: number;
  reindexed: number;
  skipped: number;
  failed: number;
  totalTokens: number;
  costUsd: number;
  model: string;
  failures?: Array<{ slug: string; error: string }>;
}

/**
 * Voyage publishes voyage-code-3, a code-specialized embedding model that
 * outperforms their general flagships on code retrieval. Per-worktree code
 * brains (Topology 3) are pure source-code, so the recommendation is clean.
 * The nudge surfaces this from `gbrain reindex --code` on dry-run AND
 * execute paths so an agent sees it before spending Anthropic/OpenAI tokens.
 *
 * Allowlist matches against the BARE model name supplied by the scoped
 * AiGateway. Lives in reindexCode (not the CLI wrapper) so dry-run callers
 * receive the same nudge behavior as execute callers.
 */
const CODE_TUNED_BARE_MODELS = new Set(['voyage-code-3']);

export type NudgeDecision =
  | { shouldNudge: false }
  | { shouldNudge: true; currentModel: string; recommendedModel: 'voyage:voyage-code-3' };

export function shouldNudgeCodeModel(bareModelName: string | undefined | null): NudgeDecision {
  if (!bareModelName || typeof bareModelName !== 'string') return { shouldNudge: false };
  const trimmed = bareModelName.trim();
  if (!trimmed) return { shouldNudge: false };
  if (CODE_TUNED_BARE_MODELS.has(trimmed.toLowerCase())) return { shouldNudge: false };
  return {
    shouldNudge: true,
    currentModel: trimmed,
    recommendedModel: 'voyage:voyage-code-3',
  };
}

/** Render the nudge to stderr. Pure-stderr by construction so --json stdout stays clean. */
function printCodeModelNudge(decision: Extract<NudgeDecision, { shouldNudge: true }>): void {
  process.stderr.write(
    `[reindex-code] Configured embedding model is \`${decision.currentModel}\`. For pure code retrieval, Voyage's code-tuned \`voyage-code-3\` typically outperforms general-purpose models. Switch:\n` +
      `  gbrain config set embedding_model ${decision.recommendedModel}\n` +
      `  gbrain config set embedding_dimensions 1024\n` +
      `Suppress with GBRAIN_NO_CODE_MODEL_NUDGE=1.\n`,
  );
}

interface CodePageRow {
  slug: string;
  compiled_truth: string;
  frontmatter: Record<string, unknown> | null;
}

const fetchCodePages = Effect.fn('ReindexCode.fetchCodePages')(
  function*(engine: BrainEngine, sourceId: string | undefined, batchSize: number, offset: number) {
    // Direct SQL: listPages doesn't expose source_id filtering, and we need
    // compiled_truth + frontmatter anyway (not just the Page shape).
    const sourceClause = sourceId ? `AND p.source_id = '${sourceId.replace(/'/g, "''")}'` : '';
    return yield* Effect.tryPromise({
      try: () => engine.executeRaw<CodePageRow>(
        `SELECT p.slug, p.compiled_truth, p.frontmatter
         FROM pages p
         WHERE p.type = 'code' ${sourceClause}
         ORDER BY p.slug
         LIMIT ${batchSize} OFFSET ${offset}`,
      ),
      catch: (cause) => cause,
    });
  },
);

/**
 * Estimate total embedding cost for a reindex. Walks every code page's
 * compiled_truth and sums tokens. Conservative: does not try to detect
 * unchanged chunks (the incremental embedding cache in importCodeFile does
 * that; this estimate is the ceiling, not the floor).
 */
const estimateReindexCost = Effect.fn('ReindexCode.estimateCost')(
  function*(engine: BrainEngine, sourceId: string | undefined, batchSize: number) {
    let totalTokens = 0;
    let totalPages = 0;
    let offset = 0;
    while (true) {
      const batch = yield* fetchCodePages(engine, sourceId, batchSize, offset);
      if (batch.length === 0) break;
      for (const row of batch) {
        if (row.compiled_truth) totalTokens += estimateTokens(row.compiled_truth);
        totalPages++;
      }
      offset += batch.length;
      if (batch.length < batchSize) break;
    }
    return { totalTokens, totalPages };
  },
);

const promptYesNo = Effect.fn('ReindexCode.promptYesNo')(function*(question: string) {
  return yield* Effect.tryPromise({
    try: () => new Promise<boolean>((resolve) => {
      const rl = createInterface({ input: process.stdin, output: process.stdout });
      rl.question(question, (answer) => {
        rl.close();
        const normalized = answer.trim().toLowerCase();
        resolve(normalized === 'y' || normalized === 'yes');
      });
      rl.on('close', () => resolve(false));
    }),
    catch: () => false,
  });
});

/**
 * Effect-native code reindex operation. Its explicit environment makes both
 * embedding configuration and budget accounting lexical to one command run.
 */
export const reindexCode = Effect.fn('ReindexCode.run')(
  function*(engine: BrainEngine, opts: ReindexCodeOpts = {}) {
    // Keep service acquisition at the operation boundary: importCodeFile and
    // embedding helpers consume the same scoped gateway and tracker below.
    yield* AiGateway;
    const budgetTracker = yield* BudgetTrackerService;
    const batchSize = opts.batchSize ?? 100;
    const { totalTokens, totalPages } = yield* estimateReindexCost(engine, opts.sourceId, batchSize);
    const costUsd = yield* estimateEmbeddingCostUsd(totalTokens);
    const model = yield* getEmbeddingModelName();

    // Code-model nudge: fire when there's actual work, the operator hasn't
    // opted out, and JSON-mode isn't active. It remains in the reusable
    // operation so dry-run callers see the same behavior as the CLI.
    if (
      totalPages > 0 &&
      !opts.json &&
      !opts.noEmbed &&
      process.env.GBRAIN_NO_CODE_MODEL_NUDGE !== '1'
    ) {
      const decision = shouldNudgeCodeModel(model);
      if (decision.shouldNudge) {
        yield* Effect.sync(() => printCodeModelNudge(decision));
      }
    }

    if (opts.dryRun) {
      return {
        status: 'dry_run' as const,
        codePages: totalPages,
        reindexed: 0,
        skipped: 0,
        failed: 0,
        totalTokens,
        costUsd,
        model,
      };
    }

    if (totalPages === 0) {
      return {
        status: 'ok' as const,
        codePages: 0,
        reindexed: 0,
        skipped: 0,
        failed: 0,
        totalTokens: 0,
        costUsd: 0,
        model,
      };
    }

    // Walk every code page, re-run importCodeFile with compiled_truth as the
    // content source. relativePath comes from frontmatter.file (set by the
    // original importCodeFile call). Progress remains stderr-backed.
    const reporter = yield* Effect.sync(() => {
      const progress = createProgress(cliOptsToProgressOptions(getCliOptions()));
      progress.start('reindex_code.pages', totalPages);
      return progress;
    });
    let reindexed = 0;
    let skipped = 0;
    let failed = 0;
    const failures: Array<{ slug: string; error: string }> = [];
    let offset = 0;
    let budgetExhausted: BudgetExhausted | undefined;

    const recordFailure = (slug: string, error: string) => Effect.sync(() => {
      failed++;
      failures.push({ slug, error });
    });

    const reindexRow = (row: CodePageRow) => Effect.gen(function*() {
      const frontmatter = row.frontmatter ?? {};
      const relativePath = typeof frontmatter.file === 'string' ? frontmatter.file : undefined;
      if (!relativePath) {
        yield* recordFailure(row.slug, 'missing frontmatter.file');
        yield* Effect.sync(() => reporter.tick());
        return;
      }
      if (!row.compiled_truth) {
        yield* recordFailure(row.slug, 'missing compiled_truth');
        yield* Effect.sync(() => reporter.tick());
        return;
      }

      yield* importCodeFile(engine, relativePath, row.compiled_truth, {
        noEmbed: opts.noEmbed,
        force: opts.force,
        sourceId: opts.sourceId,
      }).pipe(
        Effect.tap((result) => Effect.sync(() => {
          if (result.status === 'imported') reindexed++;
          else if (result.status === 'skipped') skipped++;
          else {
            failed++;
            failures.push({ slug: row.slug, error: result.error ?? result.status });
          }
        })),
        Effect.catch((error) => error instanceof BudgetExhausted
          ? Effect.fail(error)
          : recordFailure(row.slug, error instanceof Error ? error.message : String(error))),
      );
      yield* Effect.sync(() => reporter.tick());
    });

    const reindexBatches = Effect.gen(function*() {
      while (true) {
        const batch = yield* fetchCodePages(engine, opts.sourceId, batchSize, offset);
        if (batch.length === 0) break;

        const workers = resolveWorkersWithClamp(
          engine,
          opts.workers,
          'reindex-code',
          batch.length,
        );
        yield* Effect.forEach(batch, reindexRow, { concurrency: workers.workers });

        offset += batch.length;
        if (batch.length < batchSize) break;
      }
    }).pipe(Effect.ensuring(Effect.sync(() => reporter.finish())));

    yield* reindexBatches.pipe(
      Effect.catch((error) => error instanceof BudgetExhausted
        ? Effect.sync(() => {
          budgetExhausted = error;
        })
        : Effect.fail(error)),
    );

    if (budgetExhausted) {
      const snapshot = yield* budgetTracker.snapshot();
      return {
        status: 'ok' as const,
        codePages: totalPages,
        reindexed,
        skipped,
        failed,
        totalTokens,
        costUsd: snapshot.cumulativeCostUsd,
        model,
        failures: [
          { slug: '(budget)', error: budgetExhausted.message },
          ...(failures.length > 0 ? failures : []),
        ],
      };
    }

    return {
      status: 'ok' as const,
      codePages: totalPages,
      reindexed,
      skipped,
      failed,
      totalTokens,
      costUsd,
      model,
      failures: failures.length > 0 ? failures : undefined,
    };
  },
);

/**
 * v0.42.11.0 (#1784) — what to print when the cost gate refuses to spend
 * non-interactively without `--yes`. The REFUSAL (exit 2, no spend) is the
 * guardrail and is correct; the FORMAT is a separate axis. Pre-#1784 this path
 * always emitted a JSON envelope even without `--json`, violating the repo's
 * "human by default" convention. Now: JSON only when `--json` is explicit;
 * otherwise a human refusal on stderr. Pure + exported so it's unit-testable
 * without a brain or a real cost preview.
 */
export interface CostRefusal {
  stdout?: string;
  stderr?: string;
}
export function buildCostRefusal(opts: {
  json: boolean;
  previewMsg: string;
  preview: unknown;
  costUsd: number;
  model: string;
}): CostRefusal {
  if (opts.json) {
    const envelope = serializeError(errorFor({
      class: 'ConfirmationRequired',
      code: 'cost_preview_requires_yes',
      message: opts.previewMsg,
      hint: 'Pass --yes to proceed, or --dry-run to see the preview and exit 0.',
    }));
    return {
      stdout: JSON.stringify({ error: envelope, preview: opts.preview, costUsd: opts.costUsd, model: opts.model }),
    };
  }
  return {
    stderr:
      `${opts.previewMsg}\n` +
      'Refusing to re-embed non-interactively without confirmation. ' +
      'Pass --yes to proceed, or --dry-run for the preview (exit 0).',
  };
}

/**
 * CLI entrypoint. The only Promise boundary for the reusable reindex program:
 * each invocation creates one isolated gateway and budget layer composition.
 */
function runReindexCodeAtCliEdge(
  engine: BrainEngine,
  opts: ReindexCodeOpts,
): Promise<ReindexCodeResult> {
  const gatewayConfig = buildGatewayConfig((loadConfig() ?? {}) as GBrainConfig);
  const gatewayLayer = makeAiGatewayLayer(gatewayConfig).pipe(
    Layer.provide(makeAiProviderAdapterLive(gatewayConfig)),
  );
  const commandLayer = Layer.mergeAll(
    gatewayLayer,
    makeBudgetTrackerLayer({
      maxCostUsd: opts.maxCostUsd,
      label: 'reindex-code',
    }),
  );
  return Effect.runPromise(reindexCode(engine, opts).pipe(Effect.provide(commandLayer)));
}

/**
 * CLI entrypoint. Parses argv, wires cost-preview gate + JSON/TTY branching,
 * then runs the fully composed reindex effect. Exit codes: 0 on
 * success/dry-run, 2 on ConfirmationRequired, 1 on runtime error.
 */
export async function runReindexCodeCli(engine: BrainEngine, args: string[]): Promise<void> {
  const sourceIdx = args.indexOf('--source');
  const sourceId = sourceIdx >= 0 ? args[sourceIdx + 1] : undefined;
  const dryRun = args.includes('--dry-run');
  const yes = args.includes('--yes') || args.includes('-y');
  const json = args.includes('--json');
  const force = args.includes('--force');
  const noEmbed = args.includes('--no-embed');

  // v0.41.15.0 (T11, D9): --workers N for per-batch parallelism.
  let workers: number | undefined;
  const workersIdx = args.indexOf('--workers');
  const concurrencyIdx = args.indexOf('--concurrency');
  const workersValIdx = workersIdx >= 0 ? workersIdx + 1 : (concurrencyIdx >= 0 ? concurrencyIdx + 1 : -1);
  if (workersValIdx > 0 && workersValIdx < args.length) {
    try {
      workers = parseWorkers(args[workersValIdx]);
    } catch (error) {
      console.error((error as Error).message);
      process.exit(2);
    }
  }

  // F3: --max-cost / --max-cost-usd both accepted for symmetry with brainstorm.
  // `off`/`unlimited`/`none` removes the runtime cap and declares cost
  // informational, so the confirmation gate may proceed without --yes.
  let maxCostUsd: number | undefined;
  let maxCostOff = false;
  for (const flag of ['--max-cost', '--max-cost-usd']) {
    const idx = args.indexOf(flag);
    if (idx < 0) continue;
    const value = args[idx + 1];
    const normalized = (value ?? '').trim().toLowerCase();
    if (['off', 'unlimited', 'none'].includes(normalized)) {
      maxCostOff = true;
      break;
    }
    const parsed = value ? parseFloat(value) : NaN;
    if (!Number.isFinite(parsed) || parsed <= 0) {
      console.error(`gbrain reindex --code: ${flag} requires a positive number in USD, or off/unlimited (got ${value ?? '(missing)'})`);
      process.exit(2);
    }
    maxCostUsd = parsed;
    break;
  }

  const commandOpts = { sourceId, yes, json, force, noEmbed, maxCostUsd, workers };
  if (dryRun) {
    const result = await runReindexCodeAtCliEdge(engine, { ...commandOpts, dryRun: true });
    if (json) {
      console.log(JSON.stringify(result));
    } else {
      console.log(
        `reindex-code preview: ${result.codePages} code page(s), ` +
          `~${result.totalTokens.toLocaleString()} tokens, ` +
          `est. $${result.costUsd.toFixed(2)} on ${result.model}.`,
      );
      console.log('--dry-run: exit without reindexing.');
    }
    return;
  }

  // Cost preview + gate, before touching the DB. Reuse the command operation
  // in dry-run mode, suppressing its informational nudge until execution.
  if (!noEmbed) {
    const preview = await runReindexCodeAtCliEdge(engine, {
      ...commandOpts,
      dryRun: true,
      json: true,
    });
    const previewMsg =
      `reindex-code: ${preview.codePages} code page(s), ` +
      `~${preview.totalTokens.toLocaleString()} tokens, ` +
      `est. $${preview.costUsd.toFixed(2)} on ${preview.model}.`;

    if (preview.codePages === 0) {
      if (json) {
        console.log(JSON.stringify({
          status: 'ok',
          codePages: 0,
          reindexed: 0,
          skipped: 0,
          failed: 0,
          totalTokens: 0,
          costUsd: 0,
          model: preview.model,
        }));
      } else {
        console.log('No code pages to reindex.');
      }
      return;
    }

    if (!yes) {
      const posture = await Effect.runPromise(Effect.tryPromise({
        try: () => resolveSpendPosture(engine),
        catch: (cause) => cause,
      }));
      if (posture === 'tokenmax' || maxCostOff) {
        const gate = maxCostOff ? 'max_cost_off' : 'posture_tokenmax';
        if (json) {
          console.log(JSON.stringify({
            status: 'proceeding',
            gate,
            codePages: preview.codePages,
            totalTokens: preview.totalTokens,
            costUsd: preview.costUsd,
            model: preview.model,
          }));
        } else {
          console.log(`${previewMsg} ${maxCostOff ? '--max-cost off' : 'spend.posture=tokenmax'}: proceeding (informational). docs: docs/operations/spend-controls.md`);
        }
      } else {
        const isTTY = Boolean(process.stdout.isTTY) && Boolean(process.stdin.isTTY);
        if (!isTTY || json) {
          const refusal = buildCostRefusal({
            json,
            previewMsg,
            preview,
            costUsd: preview.costUsd,
            model: preview.model,
          });
          if (refusal.stdout) console.log(refusal.stdout);
          if (refusal.stderr) console.error(refusal.stderr);
          process.exit(2);
        }
        console.log(previewMsg);
        const answer = await Effect.runPromise(promptYesNo('Proceed? [y/N] '));
        if (!answer) {
          console.log('Cancelled.');
          return;
        }
      }
    }
  }

  const result = await runReindexCodeAtCliEdge(engine, commandOpts);
  if (json) {
    console.log(JSON.stringify(result));
  } else {
    console.log(
      `reindex-code: ${result.reindexed} reindexed, ${result.skipped} skipped, ${result.failed} failed ` +
        `(${result.codePages} total code pages, ~${result.totalTokens.toLocaleString()} tokens, ` +
        `est. $${result.costUsd.toFixed(2)}).`,
    );
    if (result.failures && result.failures.length > 0) {
      console.log(`\n${result.failures.length} failure(s):`);
      for (const failure of result.failures.slice(0, 10)) {
        console.log(`  ${failure.slug}: ${failure.error}`);
      }
      if (result.failures.length > 10) {
        console.log(`  ... and ${result.failures.length - 10} more`);
      }
    }
  }
}
