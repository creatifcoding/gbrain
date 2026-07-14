/**
 * v0.32.2 — extract_facts cycle phase.
 *
 * Reconciles the facts DB index from the `## Facts` fence on each
 * entity page. Runs between the `extract` phase (which materializes
 * links + timeline) and `recompute_emotional_weight` so emotional
 * weight sees fresh take + fact state.
 *
 * Source-of-truth contract: the fence is canonical. For each page in
 * the affected slug set, this phase:
 *   1. Reads the markdown body (DB-side fetch via engine.getPage).
 *   2. Parses the `## Facts` fence with parseFactsFence.
 *   3. Maps ParsedFact → FenceExtractedFact via extractFactsFromFenceText.
 *   4. Wipes the page's DB index via deleteFactsForPage.
 *   5. Re-inserts via engine.insertFacts batch.
 *
 * After the phase, the DB index for every affected page byte-matches
 * the fence (modulo embeddings + runtime-derived fields). Pages with
 * no fence go through delete-then-empty-insert — DB rows for that
 * page coordinate are wiped; legacy NULL-source_markdown_slug rows
 * survive because deleteFactsForPage targets source_markdown_slug =
 * slug only.
 *
 * Empty-fence guard (Codex R2-#7): the phase refuses to do its
 * destructive reconciliation pass when legacy rows (row_num IS NULL,
 * entity_slug IS NOT NULL) still exist in the brain — they're the
 * v0.31 hot-memory facts pending the v0_32_2 backfill. Status returns
 * `warn` with a hint to run `gbrain apply-migrations --yes`. Without
 * the guard, an interrupted upgrade where v0_32_2 hasn't run could
 * leave the cycle silently misreporting "0 facts on people/alice"
 * while legacy rows linger in the DB.
 */

import { Effect } from 'effect';
import { AiGateway } from '../ai/gateway.ts';
import type { BrainEngine } from '../engine.ts';
import { writeReceipt } from '../extract/receipt-writer.ts';
import { upsertExtractRollup } from '../extract/rollup-writer.ts';
import { parseFactsFence } from '../facts-fence.ts';
import { extractFactsFromFenceText } from '../facts/extract-from-fence.ts';
import {
  runPhantomRedirectPass,
  emptyPhantomPassResult,
  type PhantomPassResult,
} from './phantom-redirect.ts';
import { isAborted } from '../abort-check.ts';

export interface ExtractFactsOpts {
  /** Subset of slugs to reconcile. undefined = walk every page in the brain. */
  slugs?: string[];
  /** Dry-run: parse + count, no DB writes. */
  dryRun?: boolean;
  /** Optional source_id override for multi-source brains. Default 'default'. */
  sourceId?: string;
  /**
   * v0.35.5 (codex #10): brain directory for the phantom-redirect pre-pass.
   * The phantom handler needs disk access to append migrated fence rows
   * to canonical pages and to unlink phantom `.md` files. When omitted,
   * the phantom-redirect pass is skipped (callers like `gbrain dream`
   * that don't have a brainDir, e.g. headless eval runs, still get the
   * standard fence-reconcile loop).
   */
  brainDir?: string;
  /**
   * #1972: cooperative-abort signal. Checked at the top of the per-page loop,
   * threaded into the phantom-redirect pass's lock-retry + phantom loop, and
   * forwarded to the per-page batch embed — so a long extract_facts bails well
   * under the worker's 30s force-evict instead of running to completion.
   */
  signal?: AbortSignal;
}

export interface ExtractFactsResult {
  pagesScanned: number;
  pagesWithFacts: number;
  factsInserted: number;
  factsDeleted: number;
  legacyRowsPending: number;
  guardTriggered: boolean;
  warnings: string[];
  /** v0.35.5: phantom-redirect pre-pass counts. */
  phantomsScanned: number;
  phantomsRedirected: number;
  phantomsAmbiguous: number;
  phantomsSkippedDrift: number;
  phantomsLockBusy: boolean;
  phantomsMorePending: boolean;
}

/**
 * Run the extract_facts phase against the current brain state. Returns
 * an ExtractFactsResult envelope; status mapping (ok / warn / fail)
 * happens in the cycle.ts caller.
 */
export function runExtractFacts(
  engine: BrainEngine,
  opts: ExtractFactsOpts = {},
): Effect.Effect<ExtractFactsResult, unknown, AiGateway> {
  return Effect.fn('runExtractFacts')(function* () {
    const sourceId = opts.sourceId ?? 'default';
    const result: ExtractFactsResult = {
      pagesScanned: 0,
      pagesWithFacts: 0,
      factsInserted: 0,
      factsDeleted: 0,
      legacyRowsPending: 0,
      guardTriggered: false,
      warnings: [],
      phantomsScanned: 0,
      phantomsRedirected: 0,
      phantomsAmbiguous: 0,
      phantomsSkippedDrift: 0,
      phantomsLockBusy: false,
      phantomsMorePending: false,
    };

    const legacy = yield* Effect.tryPromise({
      try: () => engine.executeRaw<{ n: string }>(
        `SELECT COUNT(*) AS n FROM facts WHERE row_num IS NULL AND entity_slug IS NOT NULL`,
      ),
      catch: (cause) => cause,
    });
    const legacyCount = parseInt(legacy[0]?.n ?? '0', 10);
    result.legacyRowsPending = legacyCount;
    if (legacyCount > 0) {
      result.guardTriggered = true;
      result.warnings.push(
        `extract_facts: ${legacyCount} legacy v0.31 fact rows pending fence backfill. ` +
        `Run \`gbrain apply-migrations --yes\` to complete v0_32_2 before this phase ` +
        `can safely reconcile fence → DB.`,
      );
      return result;
    }

    let phantomResult: PhantomPassResult = emptyPhantomPassResult();
    if (opts.brainDir) {
      phantomResult = yield* Effect.tryPromise({
        try: () => runPhantomRedirectPass(
          engine,
          opts.brainDir!,
          sourceId,
          opts.dryRun ?? false,
          opts.signal,
        ),
        catch: (cause) => cause,
      }).pipe(Effect.catchAll((cause) => Effect.sync(() => {
        const msg = cause instanceof Error ? cause.message : String(cause);
        result.warnings.push(`phantom_redirect_pass_failed: ${msg.slice(0, 200)}`);
        return emptyPhantomPassResult();
      })));
    }
    result.phantomsScanned = phantomResult.scanned;
    result.phantomsRedirected = phantomResult.redirected;
    result.phantomsAmbiguous = phantomResult.ambiguous;
    result.phantomsSkippedDrift = phantomResult.skipped_drift;
    result.phantomsLockBusy = phantomResult.lock_busy;
    result.phantomsMorePending = phantomResult.more_pending;

    let slugs: string[];
    if (opts.slugs !== undefined) {
      slugs = opts.slugs;
    } else {
      const allSlugs = yield* Effect.tryPromise({
        try: () => engine.getAllSlugs(),
        catch: (cause) => cause,
      });
      slugs = Array.from(allSlugs);
    }
    if (phantomResult.touched_canonicals.length > 0) {
      const slugSet = new Set(slugs);
      for (const canonical of phantomResult.touched_canonicals) slugSet.add(canonical);
      slugs = Array.from(slugSet);
    }

    for (const slug of slugs) {
      if (isAborted(opts.signal)) break;
      result.pagesScanned += 1;

      const page = yield* Effect.tryPromise({
        try: () => engine.getPage(slug, { sourceId }),
        catch: (cause) => cause,
      });
      if (!page) continue;

      const parsed = parseFactsFence(page.compiled_truth ?? '');
      if (parsed.warnings.length > 0) {
        result.warnings.push(...parsed.warnings.map((warning) => `${slug}: ${warning}`));
      }
      if (parsed.facts.length > 0) result.pagesWithFacts += 1;
      if (opts.dryRun) continue;

      const deleted = yield* Effect.tryPromise({
        try: () => engine.deleteFactsForPage(slug, sourceId, {
          excludeSourcePrefixes: ['cli:'],
        }),
        catch: (cause) => cause,
      });
      result.factsDeleted += deleted.deleted;
      if (parsed.facts.length === 0) continue;

      const pageEffectiveDate = page.effective_date ? new Date(page.effective_date) : null;
      const extracted = extractFactsFromFenceText(parsed.facts, slug, sourceId, { pageEffectiveDate });

      if (extracted.length > 0) {
        const embedded = yield* Effect.gen(function* () {
          const gateway = yield* AiGateway;
          const available = yield* gateway.isAvailable('embedding');
          if (!available) return null;
          return yield* gateway.embed(extracted.map((fact) => fact.fact));
        }).pipe(Effect.catchAll((cause) => Effect.sync(() => {
          const message = cause instanceof Error ? cause.message : String(cause);
          result.warnings.push(`${slug}: extract_facts batch embed failed: ${message}`);
          return null;
        })));
        if (embedded) {
          for (let index = 0; index < extracted.length && index < embedded.length; index++) {
            extracted[index]!.embedding = embedded[index]!;
          }
        }
      }

      const inserted = yield* Effect.tryPromise({
        try: () => engine.insertFacts(extracted, { source_id: sourceId }),
        catch: (cause) => cause,
      });
      result.factsInserted += inserted.inserted;
    }

    if (!opts.dryRun && result.factsInserted > 0) {
      const runId = `efacts-${Date.now().toString(36)}-${sourceId.slice(0, 4)}`;
      yield* Effect.tryPromise({
        try: () => writeReceipt(engine, {
          kind: 'facts.fence',
          source_id: sourceId,
          run_id: runId,
          round: 'single',
          extracted_at: new Date().toISOString(),
          total_rows: result.factsInserted,
          cost_usd: 0,
          summary:
            `Reconciled ${result.factsInserted} facts (and deleted ${result.factsDeleted}) ` +
            `across ${result.pagesScanned} scanned pages.`,
        }),
        catch: (cause) => cause,
      }).pipe(Effect.catchAll((cause) => Effect.sync(() => {
        console.error(`[extract_facts] receipt write failed: ${cause instanceof Error ? cause.message : String(cause)}`);
      })));
    }
    if (!opts.dryRun) {
      yield* Effect.tryPromise({
        try: () => upsertExtractRollup(engine, {
          kind: 'facts.fence',
          source_id: sourceId,
          cost_delta: 0,
          round_completed_delta: result.guardTriggered ? 0 : 1,
          halt_delta: result.guardTriggered ? 1 : 0,
        }),
        catch: (cause) => cause,
      });
    }
    return result;
  })();
}
