/**
 * Enrichment as a global service.
 *
 * Shared library callable from any ingest pathway. Handles the brain CRUD
 * for entity enrichment: check brain, create/update page, backlink, timeline.
 *
 * External API enrichment (people data APIs, professional networks) remains
 * agent-orchestrated per the enrich skill file. This library handles the
 * brain-side operations.
 *
 * Entity mention counts are derived from engine.searchKeyword() on the
 * existing data (clamped to 100 results). Source tracking derives from
 * page type/slug prefix since SearchResult has no metadata.skill field.
 */

import type { BrainEngine } from './engine.ts';
import { Effect, Schema } from 'effect';
import { waitForCapacity } from './backoff.ts';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface EnrichmentRequest {
  entityName: string;
  entityType: 'person' | 'company';
  context: string;
  sourceSlug: string;
  tier?: 1 | 2 | 3;
}

export interface EnrichmentResult {
  slug: string;
  action: 'created' | 'updated' | 'skipped';
  tier: 1 | 2 | 3;
  backlinkCreated: boolean;
  timelineAdded: boolean;
  mentionCount: number;
  mentionSources: string[];
  suggestedTier: 1 | 2 | 3;
  tierEscalated: boolean;
}

export class EnrichmentError extends Schema.TaggedErrorClass<EnrichmentError>(
  '@gbrain/core/enrichment/EnrichmentError',
)('EnrichmentError', {
  operation: Schema.Literals(['get-page', 'put-page']),
  reason: Schema.Literal('engine-failure'),
}) {}

// ---------------------------------------------------------------------------
// Entity naming utilities
// ---------------------------------------------------------------------------

/** Convert an entity name to a URL-safe slug. */
export function slugifyEntity(name: string, type: 'person' | 'company'): string {
  const slug = name
    .toLowerCase()
    .replace(/['']/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');

  const prefix = type === 'person' ? 'people' : 'companies';
  return `${prefix}/${slug}`;
}

/** Get the brain page path for an entity. */
export function entityPagePath(name: string, type: 'person' | 'company'): string {
  return slugifyEntity(name, type);
}

// ---------------------------------------------------------------------------
// Core enrichment
// ---------------------------------------------------------------------------

/**
 * Enrich a single entity: check brain, create/update, backlink, timeline.
 * Uses searchKeyword to count mentions and derive source skills.
 */
export const enrichEntity = Effect.fn('Enrichment.enrichEntity')(function* (
  engine: BrainEngine,
  request: EnrichmentRequest,
) {
  const slug = slugifyEntity(request.entityName, request.entityType);
  const { mentionCount, mentionSources } = yield* countMentions(engine, request.entityName);
  const suggestedTier = suggestTier(mentionCount, mentionSources, request.context);
  const tier = request.tier || suggestedTier;
  const tierEscalated = suggestedTier < (request.tier || 3);

  const existingPage = yield* Effect.tryPromise({
    try: () => engine.getPage(slug),
    catch: () => new EnrichmentError({ operation: 'get-page', reason: 'engine-failure' }),
  });
  let action: 'created' | 'updated' | 'skipped';

  if (existingPage) {
    action = 'updated';
  } else {
    yield* Effect.tryPromise({
      try: () => engine.putPage(slug, {
        title: request.entityName,
        type: request.entityType,
        compiled_truth: generateStubContent(request.entityName, request.entityType, request.context),
        timeline: '',
        frontmatter: {
          created: new Date().toISOString().split('T')[0],
          source: request.sourceSlug,
          tier,
        },
      }),
      catch: () => new EnrichmentError({ operation: 'put-page', reason: 'engine-failure' }),
    });
    action = 'created';
  }

  const timelineAdded = yield* Effect.tryPromise({
    try: () => engine.addTimelineEntry(slug, {
      date: new Date().toISOString().split('T')[0] ?? '',
      summary: `Referenced in [${request.sourceSlug}](${request.sourceSlug}) — ${request.context}`,
      source: request.sourceSlug,
    }),
    catch: () => false as const,
  }).pipe(
    Effect.as(true),
    Effect.catch(() => Effect.succeed(false)),
  );

  const backlinkCreated = yield* Effect.tryPromise({
    try: () => engine.addLink(
      slug,
      request.sourceSlug,
      `Entity mention from ${request.sourceSlug}`,
    ),
    catch: () => false as const,
  }).pipe(
    Effect.as(true),
    Effect.catch(() => Effect.succeed(false)),
  );

  return {
    slug,
    action,
    tier,
    backlinkCreated,
    timelineAdded,
    mentionCount,
    mentionSources,
    suggestedTier,
    tierEscalated,
  } satisfies EnrichmentResult;
});

/**
 * Enrich multiple entities with throttling between each.
 * config.onProgress is called after each entity so callers can stream
 * progress to a reporter (CLI) or job.updateProgress (Minion).
 */
export const enrichEntities = Effect.fn('Enrichment.enrichEntities')(function* (
  engine: BrainEngine,
  requests: EnrichmentRequest[],
  config?: {
    throttle?: boolean;
    onProgress?: (done: number, total: number, name: string) => void;
  },
) {
  const results: EnrichmentResult[] = [];
  for (const request of requests) {
    if (config?.throttle !== false) {
      yield* waitForCapacity({ maxAttempts: 5 });
    }
    const result = yield* enrichEntity(engine, request);
    results.push(result);
    config?.onProgress?.(results.length, requests.length, request.entityName);
  }
  return results;
});

/**
 * Extract entities from text, then enrich each.
 * Uses simple regex patterns for entity detection.
 * This is the first fail-improve integration candidate (per Codex review).
 */
export const extractAndEnrich = Effect.fn('Enrichment.extractAndEnrich')(function* (
  engine: BrainEngine,
  text: string,
  sourceSlug: string,
) {
  const entities = extractEntities(text);
  if (entities.length === 0) return [];

  const requests: EnrichmentRequest[] = entities.map((entity) => ({
    entityName: entity.name,
    entityType: entity.type,
    context: entity.context,
    sourceSlug,
  }));

  return yield* enrichEntities(engine, requests);
});

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

/** Count entity mentions across the brain using keyword search. */
const countMentions = Effect.fn('Enrichment.countMentions')(function* (
  engine: BrainEngine,
  entityName: string,
) {
  const results = yield* Effect.tryPromise({
    try: () => engine.searchKeyword(entityName, { limit: 100 }),
    catch: () => null,
  }).pipe(Effect.catch(() => Effect.succeed(null)));
  if (results === null) {
    return { mentionCount: 0, mentionSources: [] };
  }

  const sources = new Set<string>();
  for (const result of results) {
    const prefix = result.slug.split('/')[0];
    if (prefix === 'people' || prefix === 'companies') sources.add('enrich');
    else if (prefix === 'meetings') sources.add('meeting-ingestion');
    else if (prefix === 'media') sources.add('media-ingest');
    else if (prefix === 'sources' || prefix === 'ideas') sources.add('idea-ingest');
    else if (prefix === 'voice-notes') sources.add('voice-note');
    else sources.add('brain-ops');
  }
  return { mentionCount: results.length, mentionSources: [...sources] };
});

/** Suggest enrichment tier based on mention frequency. */
function suggestTier(
  mentionCount: number,
  mentionSources: string[],
  context: string,
): 1 | 2 | 3 {
  // 8+ mentions OR meeting/conversation source → Tier 1
  if (mentionCount >= 8) return 1;
  if (mentionSources.includes('meeting-ingestion') || mentionSources.includes('voice-note')) return 1;

  // 3-7 mentions across 2+ sources → Tier 2
  if (mentionCount >= 3 && mentionSources.length >= 2) return 2;

  // Default → Tier 3
  return 3;
}

/** Generate stub content for a new entity page. */
function generateStubContent(name: string, type: 'person' | 'company', context: string): string {
  if (type === 'person') {
    return `# ${name}\n\n**Type:** Person\n\n## Summary\n\n*Stub page. ${context}*\n\n## Timeline\n`;
  }
  return `# ${name}\n\n**Type:** Company\n\n## Summary\n\n*Stub page. ${context}*\n\n## Timeline\n`;
}

/** Simple entity extraction from text using regex patterns. */
export function extractEntities(text: string): Array<{ name: string; type: 'person' | 'company'; context: string }> {
  const entities: Array<{ name: string; type: 'person' | 'company'; context: string }> = [];
  const seen = new Set<string>();

  // Match capitalized multi-word names (likely people or companies)
  // Pattern: 2-4 capitalized words in sequence
  const namePattern = /\b([A-Z][a-z]+(?:\s+[A-Z][a-z]+){1,3})\b/g;
  let match;
  while ((match = namePattern.exec(text)) !== null) {
    const name = match[1];
    if (seen.has(name.toLowerCase())) continue;
    seen.add(name.toLowerCase());

    // Simple heuristics for type classification
    const isCompany = /Inc\b|Corp\b|Ltd\b|LLC\b|Co\b|Labs?\b|Tech\b|AI\b|Capital\b|Ventures?\b|Fund\b/i.test(name);
    const type = isCompany ? 'company' : 'person';

    // Extract surrounding context (50 chars each side)
    const idx = match.index;
    const start = Math.max(0, idx - 50);
    const end = Math.min(text.length, idx + name.length + 50);
    const context = text.slice(start, end).replace(/\n/g, ' ').trim();

    entities.push({ name, type, context });
  }

  return entities;
}
