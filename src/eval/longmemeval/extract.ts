/**
 * v0.40.2.0 — LongMemEval inline Haiku claim extractor.
 *
 * Populates the benchmark brain's `facts` table so trajectory routing
 * (Commit 4) has data to retrieve. The benchmark contract change is
 * disclosed in the CHANGELOG + the JSON envelope's `methodology_note`
 * field (Codex D1 decision): this is full-haystack preprocessing, NOT a
 * gbrain-retrieval-only result.
 *
 * Per-session flow:
 *   1. Hash the session body (sha256). Cache hit → reuse parsed claims.
 *   2. Cache miss → one Haiku call. Output is a JSON array of claim/event
 *      records.
 *   3. parseModelJSON repairs the output (4-strategy fallback). Throws
 *      on adversarial input — caller fail-opens with 0 facts for that
 *      session.
 *   4. Canonicalize each `entity` via the per-question alias map +
 *      `resolveEntitySlug` (real-page-aware). First-mention-wins
 *      lowercase canonicalization keeps "Marco" / "Marco Smith" /
 *      "marco" collapsed to one slug.
 *   5. Bulk insert via `engine.insertFacts` (embedding null — benchmark
 *      doesn't need drift_score).
 *
 * Concurrency + timeout handled by the harness (Commit 4's adapter
 * loop) — this module's only async I/O is the Haiku call + the insert.
 *
 * Module-scope cache is per-process — appropriate for the benchmark's
 * ephemeral brain. Hit-rate is reported via `getCacheStats()` for
 * stderr telemetry per Codex Problem 14 (empirical verification of
 * the optimistic claim).
 */

import { createHash } from 'crypto';
import { Effect } from 'effect';
import type { ThinkLLMClient } from '../../core/think/index.ts';
import {
  resolveEntitySlugWithSource,
  type ResolutionSource,
} from '../../core/entities/resolve.ts';
import type { BrainEngine, NewFact } from '../../core/engine.ts';

/**
 * Parse a JSON array from LLM output. The cross-modal `parseModelJSON`
 * expects a scored-object shape, so we use a smaller, array-aware
 * fallback chain here:
 *   1. Strip markdown fences if present, then JSON.parse.
 *   2. Find the first `[...]` substring and JSON.parse that.
 * Throws when neither path produces a valid array — caller treats
 * throw as "fail open, 0 facts for this session."
 */
function parseExtractedJsonArray(raw: string): unknown[] {
  if (typeof raw !== 'string' || !raw.trim()) return [];
  // Strip ```json ... ``` fences if present.
  const fenceMatch = raw.match(/```(?:json)?\s*\n?([\s\S]*?)```/i);
  const cleaned = (fenceMatch ? fenceMatch[1] : raw).trim();
  // Direct parse.
  try {
    const direct = JSON.parse(cleaned);
    if (Array.isArray(direct)) return direct;
  } catch {
    // fall through
  }
  // Fallback: extract first `[...]` substring.
  const arrMatch = cleaned.match(/\[[\s\S]*\]/);
  if (arrMatch) {
    try {
      const second = JSON.parse(arrMatch[0]);
      if (Array.isArray(second)) return second;
    } catch {
      // fall through
    }
  }
  return [];
}

/** v0.40.2.0 wire shape for the extractor's per-session Haiku output. */
export interface ExtractedClaim {
  entity: string;
  metric: string | null;
  value: number | null;
  unit: string | null;
  period: string | null;
  event_type: string | null;
  valid_from: string;  // YYYY-MM-DD or ISO
  text: string;
}

/**
 * Per-question alias map. Persists across sessions within ONE question;
 * cleared via `clearAliasMap` (called by the harness before each new
 * question after `resetTables`). Codex Problem 4 — semantics pinned:
 * "Marco" in session 1 + "Marco Smith" in session 3 in the SAME question
 * collapse to one slug; aliases never leak across questions.
 */
export type AliasMap = Map<string, string>;

export function makeAliasMap(): AliasMap {
  return new Map();
}

interface CacheEntry {
  claims: ExtractedClaim[];
  hits: number;
}

const cache: Map<string, CacheEntry> = new Map();
let cacheHits = 0;
let cacheMisses = 0;

/**
 * Resets the cache + hit counters. Called once per benchmark run by the
 * harness so consecutive runs in the same process start clean. Tests
 * also call this in beforeEach.
 */
export function resetExtractorState(): void {
  cache.clear();
  cacheHits = 0;
  cacheMisses = 0;
}

export interface CacheStats {
  hits: number;
  misses: number;
  size: number;
}

export function getCacheStats(): CacheStats {
  return { hits: cacheHits, misses: cacheMisses, size: cache.size };
}

const EXTRACTOR_SYSTEM_PROMPT = `You extract typed claims and events from a single chat-session transcript.

Output a JSON array of records. Each record has these fields:
  - entity:     The thing the claim is ABOUT (person name, company, place, object).
                Use the most specific name mentioned. Lowercase.
  - metric:     Canonical metric label (lowercase snake_case) like "mrr", "arr",
                "team_size", "role". Null when the row is an event rather than
                a typed numeric claim.
  - value:      The numeric value of the claim. Use a number, not a string.
                Null for non-numeric or event rows.
  - unit:       Currency or unit like "USD", "%", "count". Null when not present.
  - period:     Periodicity like "monthly", "annual", "once". Null when not present.
  - event_type: Event label like "meeting", "purchase", "trip", "job_change",
                "location_change". Null when the row is a numeric claim.
  - valid_from: The date the claim or event was true (YYYY-MM-DD). Use the
                session date if the transcript doesn't anchor a specific date.
  - text:       Short paraphrase of the underlying claim or event (one sentence,
                max 200 chars).

A row should have EITHER metric+value (numeric claim) OR event_type (event).
Not both. Skip filler conversation, opinions without dates, and questions —
extract only assertions of typed-claim or event shape.

If nothing in the transcript looks extractable, return [].

Output ONLY the JSON array. No prose, no markdown fences.`;

/**
 * Hash session body for cache lookup. SHA-256 of the raw markdown body —
 * the cache hit decision depends ONLY on what we'd actually send to the
 * Haiku call. Frontmatter changes (different session_id) DO change the
 * body since the renderer embeds them, so cache misses correctly when
 * session content shifts.
 */
function hashSessionBody(body: string): string {
  return createHash('sha256').update(body).digest('hex');
}

/**
 * Canonicalize an entity string via the per-question alias map +
 * `resolveEntitySlugWithSource`. First-mention-wins: the first canonical
 * slug we resolve for a normalized key sticks.
 *
 * Normalization strategy: lowercase + trim. Two-token names collapse to
 * a one-token alias under the first token ("Marco Smith" → first-mention
 * "marco" aliases to the same slug as later "Marco" mentions).
 */
const canonicalizeEntity = Effect.fn('LongMemEval.canonicalizeEntity')(function*(
  engine: BrainEngine,
  sourceId: string,
  rawEntity: string,
  aliasMap: AliasMap,
) {
  const normalized = rawEntity.trim().toLowerCase();
  if (!normalized) return null;

  if (aliasMap.has(normalized)) {
    return { slug: aliasMap.get(normalized)!, source: 'fuzzy_match' as const };
  }

  const firstToken = normalized.split(/\s+/)[0]!;
  if (firstToken !== normalized && aliasMap.has(firstToken)) {
    aliasMap.set(normalized, aliasMap.get(firstToken)!);
    return { slug: aliasMap.get(firstToken)!, source: 'fuzzy_match' as const };
  }

  const resolved = yield* Effect.tryPromise(() =>
    resolveEntitySlugWithSource(engine, sourceId, rawEntity),
  );
  if (!resolved) return null;

  aliasMap.set(normalized, resolved.slug);
  if (firstToken !== normalized && !aliasMap.has(firstToken)) {
    aliasMap.set(firstToken, resolved.slug);
  }
  return resolved;
});

/**
 * Validates that a single record from the Haiku output has the shape we
 * expect. Defensive: malformed records are dropped (returned null) so a
 * bad row doesn't poison the batch.
 */
function validateClaim(raw: unknown): ExtractedClaim | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.entity !== 'string' || r.entity.trim() === '') return null;
  if (typeof r.text !== 'string') return null;
  if (typeof r.valid_from !== 'string' || !/^\d{4}-\d{2}-\d{2}/.test(r.valid_from)) return null;
  // Exactly one of metric or event_type should be set (xor). Defensive:
  // accept null for both (treats as no-op but doesn't crash).
  const metric = typeof r.metric === 'string' ? r.metric : null;
  const eventType = typeof r.event_type === 'string' ? r.event_type : null;
  const value = typeof r.value === 'number' && Number.isFinite(r.value) ? r.value : null;
  const unit = typeof r.unit === 'string' ? r.unit : null;
  const period = typeof r.period === 'string' ? r.period : null;
  return {
    entity: r.entity,
    metric,
    value,
    unit,
    period,
    event_type: eventType,
    valid_from: r.valid_from,
    text: r.text.slice(0, 500),
  };
}

/**
 * Call the Haiku extractor on a session body. Returns parsed claims OR
 * null on any error (caller treats null as "extract nothing for this
 * session" — fail-open posture preserves benchmark progress).
 */
const callExtractor = Effect.fn('LongMemEval.callExtractor')(function*(
  client: ThinkLLMClient,
  body: string,
  model: string,
) {
  const response = yield* Effect.tryPromise(() => client.create({
    model,
    max_tokens: 2000,
    system: EXTRACTOR_SYSTEM_PROMPT,
    messages: [{ role: 'user', content: body }],
  })).pipe(Effect.catchAll(() => Effect.succeed(null)));
  if (response === null) return null;
  const block = response.content.find(b => b.type === 'text');
  const text = block && 'text' in block ? block.text : '';
  if (!text) return [];

  const parsed = parseExtractedJsonArray(text);
  const claims: ExtractedClaim[] = [];
  for (const item of parsed) {
    const valid = validateClaim(item);
    if (valid) claims.push(valid);
  }
  return claims;
});

/**
 * Public entry: extract claims from one session body, canonicalize
 * entities via the per-question alias map + engine resolver, and bulk
 * insert into the facts table.
 *
 * Returns counts for telemetry. Never throws — internal errors degrade
 * to "0 facts inserted" with the caller still moving on to the next
 * session.
 */
export interface ExtractResult {
  /** Number of facts inserted into the database. */
  inserted: number;
  /** Number of claims parsed from the LLM response (pre-canonicalization). */
  parsed: number;
  /** Whether this session's claims came from cache (hit) or LLM (miss). */
  cacheHit: boolean;
}

export const extractAndInsertClaims = Effect.fn('LongMemEval.extractAndInsertClaims')(function*(opts: {
  engine: BrainEngine;
  client: ThinkLLMClient;
  model: string;
  sessionSlug: string;
  sessionId: string;
  sessionBody: string;
  sourceId: string;
  aliasMap: AliasMap;
}) {
  const hash = hashSessionBody(opts.sessionBody);
  let claims: ExtractedClaim[] | null;
  let cacheHit = false;
  const cached = cache.get(hash);
  if (cached) {
    cacheHit = true;
    cacheHits++;
    cached.hits++;
    claims = cached.claims;
  } else {
    cacheMisses++;
    claims = yield* callExtractor(opts.client, opts.sessionBody, opts.model);
    if (claims !== null) cache.set(hash, { claims, hits: 0 });
  }

  if (!claims || claims.length === 0) {
    return { inserted: 0, parsed: 0, cacheHit } satisfies ExtractResult;
  }

  const rows: Array<NewFact & { row_num: number; source_markdown_slug: string }> = [];
  let rowNum = 1;
  for (const claim of claims) {
    const canonical = yield* canonicalizeEntity(opts.engine, opts.sourceId, claim.entity, opts.aliasMap);
    if (!canonical) continue;
    rows.push({
      fact: claim.text,
      kind: claim.event_type ? 'event' : 'fact',
      entity_slug: canonical.slug,
      visibility: 'private',
      valid_from: new Date(claim.valid_from),
      source: 'longmemeval:extractor',
      source_session: opts.sessionId,
      notability: 'medium',
      embedding: null,
      claim_metric: claim.metric,
      claim_value: claim.value,
      claim_unit: claim.unit,
      claim_period: claim.period,
      event_type: claim.event_type,
      row_num: rowNum++,
      source_markdown_slug: opts.sessionSlug,
    });
  }

  if (rows.length === 0) return { inserted: 0, parsed: claims.length, cacheHit } satisfies ExtractResult;
  return yield* Effect.tryPromise(() =>
    opts.engine.insertFacts(rows, { source_id: opts.sourceId }),
  ).pipe(
    Effect.map(ins => ({ inserted: ins.inserted, parsed: claims.length, cacheHit }) satisfies ExtractResult),
    Effect.catchAll(() => Effect.succeed({ inserted: 0, parsed: claims.length, cacheHit } satisfies ExtractResult)),
  );
});
