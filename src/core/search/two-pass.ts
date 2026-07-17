/**
 * v0.20.0 Cathedral II Layer 7 (A2) — two-pass structural retrieval.
 *
 * Given an anchor set of chunks (either from a keyword/vector anchor
 * search OR from a --near-symbol qualified-name lookup), walk
 * code_edges_chunk + code_edges_symbol up to walkDepth hops and collect
 * structural neighbors. Score each neighbor as anchor_score * 1/(1+hop).
 *
 * Default OFF. Activation:
 *   - opts.walkDepth > 0 → walk N hops from the anchors.
 *   - opts.nearSymbol set → anchor set includes chunks whose
 *     symbol_name_qualified matches, in addition to the keyword/vector
 *     anchors.
 *
 * Caps (per codex F5 resolution):
 *   - depth capped at 2 (neighborhood blast radius)
 *   - neighbor cap 50 per hop (high-fan-out protection)
 *
 * Returns a flat merged list: anchors (score preserved) + neighbors
 * (scored by 1/(1+hop) * anchor_score). Caller feeds this back into
 * the RRF-deduped pipeline.
 */

import { Effect } from 'effect';
import type { SearchResult } from '../types.ts';
import type { BrainSqlService, BrainStoreService } from '../effect/services.ts';

const MAX_WALK_DEPTH = 2;
const NEIGHBOR_CAP_PER_HOP = 50;

export interface TwoPassOpts {
  /** 1 or 2 — capped at 2. 0 or undefined → no-op (returns anchors as-is). */
  walkDepth?: number;
  /** When set, find chunks whose symbol_name_qualified matches; add to anchor set. */
  nearSymbol?: string;
  /** Filter expansion to one source. When unset, crosses sources. */
  sourceId?: string;
}
export interface TwoPassServices {
  readonly sql: Pick<BrainSqlService, 'query'>;
  readonly store: Pick<BrainStoreService, 'getEdgesByChunk'>;
}

interface ChunkWithScore {
  chunk_id: number;
  score: number;
  hop: number;
  source: 'anchor' | 'neighbor';
}

/**
 * Expand an anchor set through structural edges. Returns every chunk
 * ID that lands in the walk window, keyed with a score that combines
 * the original anchor score with hop distance decay.
 */
export const expandAnchors = Effect.fn('Search.expandAnchors')(function* (
  services: TwoPassServices,
  anchors: SearchResult[],
  opts: TwoPassOpts = {},
) {
  const depth = Math.min(Math.max(opts.walkDepth ?? 0, 0), MAX_WALK_DEPTH);
  if (depth === 0 && !opts.nearSymbol) {
    return anchors.map((anchor) => ({
      chunk_id: anchor.chunk_id,
      score: anchor.score,
      hop: 0,
      source: 'anchor' as const,
    }));
  }

  const seen = new Map<number, ChunkWithScore>();
  for (const anchor of anchors) {
    seen.set(anchor.chunk_id, {
      chunk_id: anchor.chunk_id,
      score: anchor.score,
      hop: 0,
      source: 'anchor',
    });
  }

  if (opts.nearSymbol) {
    const symbolRows = yield* (
      opts.sourceId
        ? services.sql.query<{ id: number }>(
            `SELECT cc.id FROM content_chunks cc
             JOIN pages p ON p.id = cc.page_id
             WHERE cc.symbol_name_qualified = $1 AND p.source_id = $2
             LIMIT 50`,
            [opts.nearSymbol, opts.sourceId],
          )
        : services.sql.query<{ id: number }>(
            `SELECT id FROM content_chunks
             WHERE symbol_name_qualified = $1
             LIMIT 50`,
            [opts.nearSymbol],
          )
    ).pipe(Effect.catch(() => Effect.succeed([])));
    const baseScore = anchors[0]?.score ?? 1.0;
    for (const row of symbolRows) {
      if (!seen.has(row.id)) {
        seen.set(row.id, {
          chunk_id: row.id,
          score: baseScore,
          hop: 0,
          source: 'anchor',
        });
      }
    }
  }

  let frontier = Array.from(seen.values())
    .filter((candidate) => candidate.hop === 0)
    .map((candidate) => candidate.chunk_id);
  for (let hop = 1; hop <= depth; hop++) {
    if (frontier.length === 0) break;
    const nextFrontier = new Set<number>();
    const decay = 1 / (1 + hop);

    for (const chunkId of frontier) {
      const current = seen.get(chunkId);
      if (!current) continue;
      const edges = yield* services.store.getEdgesByChunk(chunkId, {
        direction: 'both',
        limit: NEIGHBOR_CAP_PER_HOP,
      }).pipe(Effect.catch(() => Effect.succeed([])));

      const directChunkIds: number[] = [];
      const unresolvedTargets: string[] = [];
      for (const edge of edges) {
        if (edge.to_chunk_id != null) directChunkIds.push(edge.to_chunk_id);
        else if (edge.to_symbol_qualified) {
          unresolvedTargets.push(edge.to_symbol_qualified);
        }
      }

      if (unresolvedTargets.length > 0) {
        const resolved = yield* (
          opts.sourceId
            ? services.sql.query<{ id: number }>(
                `SELECT cc.id FROM content_chunks cc
                 JOIN pages p ON p.id = cc.page_id
                 WHERE cc.symbol_name_qualified = ANY($1::text[])
                   AND p.source_id = $2
                 LIMIT ${NEIGHBOR_CAP_PER_HOP}`,
                [unresolvedTargets, opts.sourceId],
              )
            : services.sql.query<{ id: number }>(
                `SELECT id FROM content_chunks
                 WHERE symbol_name_qualified = ANY($1::text[])
                 LIMIT ${NEIGHBOR_CAP_PER_HOP}`,
                [unresolvedTargets],
              )
        ).pipe(Effect.catch(() => Effect.succeed([])));
        for (const row of resolved) directChunkIds.push(row.id);
      }

      for (const neighborId of directChunkIds) {
        if (seen.has(neighborId)) continue;
        seen.set(neighborId, {
          chunk_id: neighborId,
          score: current.score * decay,
          hop,
          source: 'neighbor',
        });
        nextFrontier.add(neighborId);
      }
    }
    frontier = Array.from(nextFrontier);
  }

  return Array.from(seen.values());
});

/**
 * Fetch SearchResult rows for a set of chunk IDs. Used to hydrate
 * two-pass neighbor IDs into full result rows the hybrid pipeline
 * expects. Missing chunk IDs (chunk deleted between the edge walk
 * and the fetch) are silently skipped.
 */
export const hydrateChunks = Effect.fn('Search.hydrateChunks')(function* (
  sql: Pick<BrainSqlService, 'query'>,
  chunkIds: number[],
) {
  if (chunkIds.length === 0) return [];
  const rows = yield* sql.query<{
    slug: string;
    page_id: number;
    title: string;
    type: string;
    source_id: string;
    chunk_id: number;
    chunk_index: number;
    chunk_text: string;
    chunk_source: string;
  }>(
    `SELECT p.slug, p.id as page_id, p.title, p.type, p.source_id,
            cc.id as chunk_id, cc.chunk_index, cc.chunk_text, cc.chunk_source
       FROM content_chunks cc
       JOIN pages p ON p.id = cc.page_id
       WHERE cc.id = ANY($1::int[])`,
    [chunkIds],
  );
  return rows.map((row) => ({
    slug: row.slug,
    page_id: row.page_id,
    title: row.title,
    type: row.type as import('../types.ts').PageType,
    chunk_text: row.chunk_text,
    chunk_source: row.chunk_source as 'compiled_truth' | 'timeline',
    chunk_id: row.chunk_id,
    chunk_index: row.chunk_index,
    score: 0,
    stale: false,
    source_id: row.source_id,
  } as SearchResult));
});
