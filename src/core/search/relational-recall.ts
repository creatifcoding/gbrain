/**
 * Relational recall arm (typed-edge retrieval, v0.43).
 *
 * Turns a relational query into a ranked list of edge-derived candidates that
 * hybridSearch injects as a FOURTH RRF arm (alongside keyword + vector), so a
 * relationship answer competes for ranking instead of relying on lexical or
 * vector similarity to surface it.
 *
 * Flow:  parseRelationalQuery → resolve seed entity(ies) (scope-aware,
 * confidence-gated) → engine.relationalFanout (within-source, deterministic)
 * → batch-hydrate to SearchResult rows (reinforcing each page's REAL canonical
 * chunk; page-level key for chunkless entity pages).
 *
 * Determinism: parses the ORIGINAL query (never an LLM-expanded variant);
 * traversal + resolution are deterministic. Fail-open: any error returns an
 * empty arm + an audit row, never breaking the search hot path.
 *
 * Federation (E2=A): resolves the seed in every in-scope source and fans out
 * from each; traversal stays WITHIN each source (no cross-boundary edges in
 * v1). Confidence gate (D3): a seed that only `fallback_slugify`-resolves is
 * dropped, so the arm never traverses from an invented slug. The tier-2
 * resolution-margin gate is a filed TODO.
 *
 * Tested in test/relational-recall.test.ts.
 */

import { Effect } from 'effect';
import type { SearchResult, PageType, RelationalFanoutRow } from '../types.ts';
import type { BrainSqlService, BrainStoreService } from '../effect/services.ts';
import { createAuditWriter } from '../audit/audit-writer.ts';
import { slugify } from '../entities/resolve.ts';
import { parseRelationalQuery, type RelationalQuery, type RelationVocab } from './relational-intent.ts';

export interface RelationalArmOpts {
  sourceId?: string;
  sourceIds?: string[];
  depth?: number;
  limit?: number;
  vocab?: RelationVocab;
  onMeta?: (meta: RelationalArmMeta) => void;
}
export interface RelationalArmServices {
  readonly sql: Pick<BrainSqlService, 'query'>;
  readonly store: Pick<BrainStoreService, 'relationalFanout'>;
}

export interface RelationalArmMeta {
  fired: boolean;
  kind: RelationalQuery['kind'] | null;
  seeds_resolved: number;
  candidates: number;
  errored: boolean;
  duration_ms: number;
}

interface RelationalFailureEvent {
  ts: string;
  error_summary: string;
  query_kind: string;
}

const failureWriter = createAuditWriter<RelationalFailureEvent>({
  featureName: 'relational-recall-failures',
  errorLabel: 'gbrain',
  errorTrailer: '; search continues',
});

/** Recent relational-arm fail-open events — consumed by doctor + search stats. */
export function readRecentRelationalFailures(days = 7, now: Date = new Date()): RelationalFailureEvent[] {
  return failureWriter.readRecent(days, now);
}

function truncate(msg: string, max = 200): string {
  return msg.length <= max ? msg : msg.slice(0, max - 1) + '…';
}

/** Sources to resolve a seed against. Federated → the set; scalar → [id];
 *  unscoped/__all__ → ['default'] (single-source brains; multi-source
 *  enumeration under __all__ is a v1 limitation). */
function scopeSources(opts: RelationalArmOpts): string[] {
  if (opts.sourceIds && opts.sourceIds.length > 0) return opts.sourceIds;
  if (opts.sourceId && opts.sourceId !== '__all__') return [opts.sourceId];
  return ['default'];
}

/** Resolve a seed phrase to all in-scope (source_id, slug) pairs that
 *  resolve to a REAL page (confidence gate D3 tier-1: drop fallback_slugify). */
const resolveSeedScoped = Effect.fn('Search.resolveRelationalSeed')(function* (
  sql: Pick<BrainSqlService, 'query'>,
  sources: string[],
  phrase: string,
) {
  const output: Array<{ source_id: string; slug: string }> = [];
  const seen = new Set<string>();
  const normalized = phrase.trim();
  const fragment = slugify(normalized);
  const slugShaped =
    !/\s/.test(normalized) &&
    normalized === normalized.toLowerCase() &&
    /^[a-z0-9/_-]+$/.test(normalized);
  const bareName =
    !normalized.includes('/') &&
    normalized.split(/\s+/).filter(Boolean).length === 1 &&
    Boolean(fragment) &&
    !fragment.includes('-');

  for (const sourceId of sources) {
    let slug: string | undefined;
    if (slugShaped) {
      const exact = yield* sql.query<{ slug: string }>(
        `SELECT slug FROM pages
         WHERE source_id = $1 AND slug = $2 AND deleted_at IS NULL
         LIMIT 1`,
        [sourceId, normalized],
      ).pipe(Effect.catch(() => Effect.succeed([])));
      slug = exact[0]?.slug;
    }
    if (!slug) {
      const fuzzy = yield* sql.query<{ slug: string; score: number }>(
        `SELECT slug,
           GREATEST(
             similarity(lower(title), $2),
             similarity(slug, $3)
           ) AS score
         FROM pages
         WHERE source_id = $1
           AND deleted_at IS NULL
           AND (lower(title) % $2 OR slug ILIKE '%' || $3 || '%')
         ORDER BY score DESC, slug ASC
         LIMIT 3`,
        [sourceId, normalized.toLowerCase(), fragment],
      ).pipe(Effect.catch(() => Effect.succeed([])));
      if (fuzzy[0] && Number(fuzzy[0].score) >= 0.4) slug = fuzzy[0].slug;
    }
    if (!slug && bareName) {
      const prefixed = yield* sql.query<{ slug: string }>(
        `SELECT p.slug
         FROM pages p
         WHERE p.source_id = $1
           AND p.deleted_at IS NULL
           AND p.slug LIKE ANY($2::text[])
         ORDER BY
           ((SELECT COUNT(*)::int FROM links WHERE to_page_id = p.id)
            + (SELECT COUNT(*)::int FROM links WHERE from_page_id = p.id)
            + (SELECT COUNT(*)::int FROM content_chunks WHERE page_id = p.id)) DESC,
           p.slug ASC
         LIMIT 1`,
        [sourceId, [`people/${fragment}-%`, `companies/${fragment}-%`]],
      ).pipe(Effect.catch(() => Effect.succeed([])));
      slug = prefixed[0]?.slug;
    }
    if (!slug) continue;
    const key = `${sourceId}:${slug}`;
    if (seen.has(key)) continue;
    seen.add(key);
    output.push({ source_id: sourceId, slug });
  }
  return output;
});

/** Batch-hydrate fanout rows into SearchResult rows in fanout (ranked) order. */
const hydrate = Effect.fn('Search.hydrateRelationalRows')(function* (
  sql: Pick<BrainSqlService, 'query'>,
  rows: RelationalFanoutRow[],
  seedSlug: string,
) {
  if (rows.length === 0) return [];
  const pageRows = yield* sql.query<{
    page_id: number;
    slug: string;
    source_id: string;
    title: string;
    type: string;
    synopsis: string | null;
  }>(
    `SELECT p.id AS page_id, p.slug, p.source_id, p.title, p.type,
            LEFT(p.compiled_truth, 240) AS synopsis
     FROM pages p
     WHERE p.slug = ANY($1::text[]) AND p.deleted_at IS NULL`,
    [Array.from(new Set(rows.map((row) => row.slug)))],
  );
  const byKey = new Map(
    pageRows.map((row) => [`${row.source_id}:${row.slug}`, row] as const),
  );
  return rows.flatMap((row): SearchResult[] => {
    const page = byKey.get(`${row.source_id}:${row.slug}`);
    if (!page) return [];
    return [{
      slug: row.slug,
      page_id: page.page_id,
      title: page.title,
      type: page.type as PageType,
      chunk_text: page.synopsis ?? row.slug,
      chunk_source: 'compiled_truth',
      chunk_id: row.canonical_chunk_id ?? 0,
      chunk_index: 0,
      score: 0,
      stale: false,
      source_id: row.source_id,
      relational_via_link_types: row.via_link_types,
      relational_seed: seedSlug,
      relational_hop: row.hop,
      relational_path: row.path,
    }];
  });
});

/**
 * Build the relational recall arm. Returns an empty list (pure no-op) when the
 * query isn't relational or no seed resolves. Never throws.
 */
export const buildRelationalArm = Effect.fn('Search.buildRelationalArm')(function* (
  services: RelationalArmServices,
  query: string,
  opts: RelationalArmOpts = {},
) {
  const startedAt = Date.now();
  const meta: RelationalArmMeta = {
    fired: false,
    kind: null,
    seeds_resolved: 0,
    candidates: 0,
    errored: false,
    duration_ms: 0,
  };
  const finish = (list: SearchResult[]) => {
    meta.candidates = list.length;
    meta.duration_ms = Date.now() - startedAt;
    opts.onMeta?.(meta);
    return list;
  };

  const parsed = parseRelationalQuery(query, opts.vocab);
  if (!parsed) return finish([]);
  meta.kind = parsed.kind;

  return yield* Effect.gen(function* () {
    const sources = scopeSources(opts);
    const fanoutOpts = {
      linkTypes: parsed.linkTypes,
      direction: parsed.direction,
      depth: opts.depth,
      limit: opts.limit,
    };

    if (parsed.kind === 'connects' && parsed.seeds.length === 2) {
      const [resolvedA, resolvedB] = yield* Effect.all([
        resolveSeedScoped(services.sql, sources, parsed.seeds[0]),
        resolveSeedScoped(services.sql, sources, parsed.seeds[1]),
      ]);
      if (resolvedA.length === 0 || resolvedB.length === 0) return finish([]);
      meta.seeds_resolved = resolvedA.length + resolvedB.length;

      const perSource = (resolved: typeof resolvedA) => ({
        sourceId: resolved.length === 1 ? resolved[0].source_id : undefined,
        sourceIds: resolved.length > 1
          ? Array.from(new Set(resolved.map((item) => item.source_id)))
          : undefined,
        slugs: Array.from(new Set(resolved.map((item) => item.slug))),
      });
      const endpointA = perSource(resolvedA);
      const endpointB = perSource(resolvedB);
      const [fanoutA, fanoutB] = yield* Effect.all([
        services.store.relationalFanout(endpointA.slugs, {
          ...fanoutOpts,
          sourceId: endpointA.sourceId,
          sourceIds: endpointA.sourceIds,
        }),
        services.store.relationalFanout(endpointB.slugs, {
          ...fanoutOpts,
          sourceId: endpointB.sourceId,
          sourceIds: endpointB.sourceIds,
        }),
      ]);
      const fanoutBByKey = new Map(
        fanoutB.map((row) => [`${row.source_id}:${row.slug}`, row] as const),
      );
      const endpointSlugs = new Set([...endpointA.slugs, ...endpointB.slugs]);
      const shared = fanoutA
        .filter((row) => (
          fanoutBByKey.has(`${row.source_id}:${row.slug}`) &&
          !endpointSlugs.has(row.slug)
        ))
        .map((row) => ({
          row,
          combined:
            row.hop + fanoutBByKey.get(`${row.source_id}:${row.slug}`)!.hop,
        }))
        .sort((left, right) => (
          left.combined - right.combined ||
          left.row.slug.localeCompare(right.row.slug)
        ))
        .map(({ row }) => row);
      const list = yield* hydrate(
        services.sql,
        shared,
        parsed.seeds.join(' ↔ '),
      );
      meta.fired = list.length > 0;
      return finish(list);
    }

    const resolved = yield* resolveSeedScoped(
      services.sql,
      sources,
      parsed.seeds[0],
    );
    if (resolved.length === 0) return finish([]);
    meta.seeds_resolved = resolved.length;
    const slugs = Array.from(new Set(resolved.map((item) => item.slug)));
    const sourceIds = Array.from(
      new Set(resolved.map((item) => item.source_id)),
    );
    const rows = yield* services.store.relationalFanout(slugs, {
      ...fanoutOpts,
      sourceId: sourceIds.length === 1 ? sourceIds[0] : undefined,
      sourceIds: sourceIds.length > 1 ? sourceIds : undefined,
    });
    const list = yield* hydrate(services.sql, rows, resolved[0].slug);
    meta.fired = list.length > 0;
    return finish(list);
  }).pipe(
    Effect.catch((error) => {
      failureWriter.log({
        error_summary: truncate(
          error instanceof Error ? error.message : String(error),
        ),
        query_kind: parsed.kind,
      });
      meta.errored = true;
      return Effect.succeed(finish([]));
    }),
  );
});
