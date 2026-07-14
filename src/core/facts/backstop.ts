/**
 * v0.31.2 — runFactsBackstop: shared facts pipeline used by every brain
 * write surface that wants real-time hot memory extraction.
 *
 * Encapsulates the v0.31 smart pipeline:
 *
 *   extract (extractFactsFromTurn — sanitize + LLM + parser fixed in B1)
 *     ↓
 *   resolve (resolveEntitySlug — canonicalize free-form entity refs)
 *     ↓
 *   dedup   (findCandidateDuplicates + cosineSimilarity @ 0.95)
 *     ↓
 *   insert  (engine.insertFact with supersede support)
 *
 * Replaces five divergent implementations (put_page hook, extract_facts
 * MCP op, sync.ts post-import block, file_upload, code_import) with one
 * choke point. Eligibility runs through `isFactsBackstopEligible` from
 * src/core/facts/eligibility.ts; kill-switch via `isFactsExtractionEnabled`.
 *
 * Two execution modes (D8 from /plan-eng-review):
 *
 *   - 'queue' (default): fire-and-forget via `getFactsQueue().enqueue`.
 *     Caller's await is ~zero (just the enqueue + microtask schedule).
 *     Used by sync, put_page, file_upload, code_import. Sync stays fast
 *     even on a 50-page batch.
 *
 *   - 'inline': await the full pipeline; return real {inserted, duplicate,
 *     superseded, fact_ids} counts. Used by the explicit extract_facts
 *     MCP op so tool-call responses carry truthful numbers.
 *
 * Notability filter (D4): per-caller policy via FactsBackstopCtx.notabilityFilter.
 * Sync passes 'high-only' (HIGH lands now, MEDIUM waits for the dream
 * cycle, LOW dropped at LLM layer). Other surfaces default to 'all'.
 *
 * Failure modes route to ingest_log (D5) via writeFactsAbsorbLog (lands
 * in PR1 commit 13). For PR1 commit 6 the absorb writer is a placeholder;
 * commit 13 wires it.
 */

import { Effect, Exit } from 'effect';
import { AiGateway } from '../ai/gateway.ts';
import type { BrainEngine, FactInsertStatus, NewFact } from '../engine.ts';
import { resolveEntitySlug } from '../entities/resolve.ts';
import { cosineSimilarity } from './classify.ts';
import { extractFactsFromTurn, isFactsExtractionEnabled } from './extract.ts';
import { writeFactsToFence, lookupSourceLocalPath } from './fence-write.ts';
import { isFactsBackstopEligible } from './eligibility.ts';
import type { PageType } from '../types.ts';

export interface FactsBackstopCtx {
  engine: BrainEngine;
  /** Brain source identifier; default 'default'. */
  sourceId: string;
  /** source_session for provenance; null if absent. */
  sessionId: string | null;
  /**
   * Provenance source string written into facts.source. Stable values:
   *   - 'sync:import'        — git sync post-import hook
   *   - 'mcp:put_page'       — MCP put_page backstop
   *   - 'mcp:extract_facts'  — explicit MCP op (inline mode)
   *   - 'file_upload'        — file_upload import path
   *   - 'code_import'        — code import path
   */
  source: 'sync:import' | 'mcp:put_page' | 'mcp:extract_facts' | 'file_upload' | 'code_import';
  /** Execution mode — D8. Default 'queue' (fire-and-forget). */
  mode?: 'queue' | 'inline';
  /** Notability filter — D4. Default 'all'; sync uses 'high-only'. */
  notabilityFilter?: 'all' | 'high-only';
  /** Abort signal for shutdown propagation. */
  abortSignal?: AbortSignal;
  /** Mirrors OperationContext.remote for trust-aware logging paths. */
  remote?: boolean;
  /** Optional entity hints (extract_facts MCP op forwards these). */
  entityHints?: string[];
  /** Optional visibility tier (default 'private'). extract_facts forwards `world` when caller asks. */
  visibility?: 'private' | 'world';
  /** Override the chat model (extract_facts forwards user's model param when set). */
  model?: string;
}

/** Discriminated return shape based on FactsBackstopCtx.mode. */
export type FactsBackstopResult =
  | {
      mode: 'queue';
      enqueued: boolean;
      queueDepth: number;
      skipped?: 'extraction_disabled' | 'queue_overflow' | 'queue_shutdown' | `eligibility_failed:${string}`;
    }
  | {
      mode: 'inline';
      inserted: number;
      duplicate: number;
      superseded: number;
      fact_ids: number[];
      skipped?: 'extraction_disabled' | `eligibility_failed:${string}`;
    };

interface ParsedPageInput {
  slug: string;
  type: PageType;
  compiled_truth: string;
  frontmatter: Record<string, unknown>;
}

/**
 * Cosine similarity threshold for the dedup fast-path. Matches the existing
 * extract_facts op behavior at operations.ts:2460. Higher = stricter
 * dedup (more rows kept distinct); lower = looser (more rows treated as
 * duplicates of older ones).
 */
const DEDUP_THRESHOLD = 0.95;

/** k for findCandidateDuplicates — ceiling on candidates considered. */
const DEDUP_CANDIDATE_LIMIT = 5;

/**
 * Once-per-process stderr warning memo. v0.32.2 uses this to surface
 * the thin-client / no-local_path fallback without spamming a warning
 * on every put_page in a long-running brain.
 */
const _warnedKeys = new Set<string>();
function warnOnce(key: string, msg: string): void {
  if (_warnedKeys.has(key)) return;
  _warnedKeys.add(key);
  // eslint-disable-next-line no-console
  console.warn(msg);
}

/**
 * Run the facts pipeline for one page write. See module docstring for
 * the full lifecycle and mode semantics.
 *
 * Re-throws AbortError; absorbs gateway/parse/queue errors as
 * `skipped: '...'` envelope (operator visibility lands via PR1 commit 13's
 * ingest_log writer).
 */
export const runFactsBackstop = Effect.fn('Facts.runBackstop')(function*(
  parsedPage: ParsedPageInput,
  ctx: FactsBackstopCtx,
) {
  const mode = ctx.mode ?? 'queue';
  const enabled = yield* isFactsExtractionEnabled(ctx.engine);
  if (!enabled) {
    return mode === 'queue'
      ? { mode: 'queue' as const, enqueued: false, queueDepth: 0, skipped: 'extraction_disabled' as const }
      : { mode: 'inline' as const, inserted: 0, duplicate: 0, superseded: 0, fact_ids: [], skipped: 'extraction_disabled' as const };
  }
  const eligible = isFactsBackstopEligible(parsedPage.slug, parsedPage);
  if (!eligible.ok) {
    const skipped = `eligibility_failed:${eligible.reason}` as const;
    return mode === 'queue'
      ? { mode: 'queue' as const, enqueued: false, queueDepth: 0, skipped }
      : { mode: 'inline' as const, inserted: 0, duplicate: 0, superseded: 0, fact_ids: [], skipped };
  }
  if (mode === 'queue') {
    const { getFactsQueue } = yield* Effect.tryPromise(() => import('./queue.ts'));
    const services = yield* Effect.context<AiGateway>();
    const enqueued = getFactsQueue().enqueue(
      () => new Promise<void>((resolve, reject) => {
        Effect.runCallbackWith(services)(runPipeline(parsedPage, ctx), {
          onExit: (exit) => {
            if (Exit.isSuccess(exit)) resolve();
            else reject(new Error('facts backstop queue job failed'));
          },
        });
      }),
      ctx.sessionId ?? parsedPage.slug,
    );
    if (enqueued < 0) {
      return { mode: 'queue' as const, enqueued: false, queueDepth: 0, skipped: 'queue_overflow' as const };
    }
    return { mode: 'queue' as const, enqueued: true, queueDepth: enqueued };
  }
  const result = yield* runPipeline(parsedPage, ctx);
  return { mode: 'inline' as const, ...result };
});

export const runFactsPipeline = Effect.fn('Facts.runPipeline')(function*(
  turnText: string,
  ctx: FactsBackstopCtx,
) {
  return yield* runPipelineWithBody({ turnText, isDreamGenerated: false }, ctx);
});

const runPipeline = Effect.fn('Facts.runPagePipeline')(function*(
  parsedPage: ParsedPageInput,
  ctx: FactsBackstopCtx,
) {
  return yield* runPipelineWithBody({
    turnText: parsedPage.compiled_truth,
    isDreamGenerated: false,
  }, ctx);
});

/**
 * Inner pipeline body. Shared between runFactsBackstop (page-shape entry)
 * and runFactsPipeline (raw turn-text entry). Eligibility + kill-switch
 * are upstream of this; we just extract → resolve → dedup → write fence
 * → stamp DB.
 *
 * v0.32.2 (Codex R2-#2): markdown-first rewrite. Both this function's
 * callers route through here, so making the write path fence-first here
 * makes BOTH runFactsBackstop AND runFactsPipeline canonical without
 * changing either entry-point signature.
 *
 * Pipeline:
 *   1. extract (extractFactsFromTurn — sanitize + LLM + parser)
 *   2. resolve (resolveEntitySlug — canonicalize free-form entity refs)
 *   3. dedup   (findCandidateDuplicates + cosineSimilarity @ 0.95)
 *   4. write   (writeFactsToFence → markdown atomic write + engine.insertFacts)
 *
 * Step 4 falls through to legacy single-row engine.insertFact when the
 * brain has no sources.local_path configured (thin-client install). A
 * once-per-process stderr warning names the missing config so operators
 * see the degraded mode at boot.
 *
 * Facts with no resolved entity_slug structurally can't be fenced (no
 * entity page to fence them on), so they take the same legacy DB-only
 * fallback regardless of local_path.
 */
const runPipelineWithBody = Effect.fn('Facts.runPipelineWithBody')(function*(
  input: { turnText: string; isDreamGenerated: boolean },
  ctx: FactsBackstopCtx,
) {
  if (ctx.abortSignal?.aborted) {
    return { inserted: 0, duplicate: 0, superseded: 0, fact_ids: [] };
  }
  const facts = yield* extractFactsFromTurn({
    turnText: input.turnText,
    sessionId: ctx.sessionId,
    entityHints: ctx.entityHints,
    source: ctx.source,
    isDreamGenerated: input.isDreamGenerated,
    engine: ctx.engine,
    model: ctx.model,
  });
  const filter = ctx.notabilityFilter ?? 'all';
  const visibility = ctx.visibility ?? 'private';
  let inserted = 0;
  let duplicate = 0;
  let superseded = 0;
  const fact_ids: number[] = [];
  type SurvivedFact = { f: typeof facts[number]; resolvedSlug: string | null };
  const survived: SurvivedFact[] = [];

  for (const fact of facts) {
    if (ctx.abortSignal?.aborted) break;
    if (filter === 'high-only' && fact.notability !== 'high') continue;
    const resolvedSlug = fact.entity_slug
      ? yield* Effect.tryPromise(() => resolveEntitySlug(ctx.engine, ctx.sourceId, fact.entity_slug!))
      : null;
    let matchedExistingId: number | null = null;
    if (resolvedSlug && fact.embedding) {
      const candidates = yield* Effect.tryPromise(() =>
        ctx.engine.findCandidateDuplicates(
          ctx.sourceId,
          resolvedSlug,
          fact.fact,
          { embedding: fact.embedding!, k: DEDUP_CANDIDATE_LIMIT },
        ),
      );
      let topId: number | null = null;
      let topScore = -1;
      for (const candidate of candidates) {
        if (!candidate.embedding) continue;
        const score = cosineSimilarity(fact.embedding, candidate.embedding);
        if (score > topScore) {
          topScore = score;
          topId = candidate.id;
        }
      }
      if (topId !== null && topScore >= DEDUP_THRESHOLD) matchedExistingId = topId;
    }
    if (matchedExistingId !== null) {
      duplicate += 1;
      fact_ids.push(matchedExistingId);
      continue;
    }
    survived.push({ f: fact, resolvedSlug });
  }
  if (survived.length === 0) return { inserted, duplicate, superseded, fact_ids };

  const byEntity = new Map<string, SurvivedFact[]>();
  const unparented: SurvivedFact[] = [];
  for (const survivedFact of survived) {
    if (survivedFact.resolvedSlug === null) {
      unparented.push(survivedFact);
      continue;
    }
    const group = byEntity.get(survivedFact.resolvedSlug) ?? [];
    group.push(survivedFact);
    byEntity.set(survivedFact.resolvedSlug, group);
  }
  const localPath = yield* Effect.tryPromise(() => lookupSourceLocalPath(ctx.engine, ctx.sourceId));
  const legacyBucket = localPath === null ? survived : unparented;
  if (localPath === null) {
    warnOnce(
      'facts:thin-client-fallback',
      `[facts] sources.local_path unset for source_id=${ctx.sourceId} — falling through to DB-only inserts.`,
    );
  }
  for (const { f, resolvedSlug } of legacyBucket) {
    const result = yield* Effect.tryPromise(() => ctx.engine.insertFact({
      fact: f.fact,
      kind: f.kind,
      entity_slug: resolvedSlug,
      visibility,
      notability: f.notability,
      source: f.source,
      source_session: f.source_session ?? null,
      confidence: f.confidence,
      embedding: f.embedding ?? null,
    } satisfies NewFact, { source_id: ctx.sourceId }));
    fact_ids.push(result.id);
    if (result.status === 'inserted') inserted += 1;
    else if ((result.status as FactInsertStatus) === 'duplicate') duplicate += 1;
    else superseded += 1;
  }
  if (localPath === null) return { inserted, duplicate, superseded, fact_ids };

  for (const [slug, group] of byEntity) {
    if (ctx.abortSignal?.aborted) break;
    const result = yield* Effect.tryPromise(() =>
      writeFactsToFence(
        ctx.engine,
        { sourceId: ctx.sourceId, localPath, slug },
        group.map(({ f }) => ({
          fact: f.fact,
          kind: f.kind,
          notability: f.notability,
          source: f.source,
          context: null,
          visibility,
          confidence: f.confidence,
          validFrom: f.valid_from ?? new Date(),
          embedding: f.embedding ?? null,
          sessionId: f.source_session ?? null,
        })),
      ),
    );
    if (result.fenceWriteFailed) continue;
    if (result.stubGuardBlocked) {
      for (const { f } of group) {
        const legacyResult = yield* Effect.tryPromise(() => ctx.engine.insertFact({
          fact: f.fact,
          kind: f.kind,
          entity_slug: slug,
          visibility,
          notability: f.notability,
          source: f.source,
          source_session: f.source_session ?? null,
          confidence: f.confidence,
          embedding: f.embedding ?? null,
        } satisfies NewFact, { source_id: ctx.sourceId }));
        fact_ids.push(legacyResult.id);
        if (legacyResult.status === 'inserted') inserted += 1;
        else if ((legacyResult.status as FactInsertStatus) === 'duplicate') duplicate += 1;
        else superseded += 1;
      }
      continue;
    }
    if (result.legacyFallback) {
      warnOnce(
        'facts:fence-write-unexpected-fallback',
        `[facts] writeFactsToFence returned legacyFallback for slug=${slug} despite localPath being set.`,
      );
      continue;
    }
    inserted += result.inserted;
    fact_ids.push(...result.ids);
  }
  return { inserted, duplicate, superseded, fact_ids };
});
