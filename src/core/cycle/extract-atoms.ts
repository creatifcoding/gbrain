// v0.41.2.1 — extract_atoms cycle phase, post-fix-wave rebuild.
//
// Sequencing per cycle:
//   1. Discover transcripts via discoverTranscripts() AND brain pages
//      via a single raw SQL query (NOT EXISTS subquery filters out
//      pages already extracted by content hash — see "Idempotency" below).
//   2. Dedup by content_hash; transcripts win on collision.
//   3. Per work-item, ask Haiku for 1-3 atoms.
//   4. Write each atom through BrainStore.putPage(slug, page, {sourceId})
//      with sourceId threaded so federated brains route correctly.
//
// Idempotency (D1 from /plan-eng-review):
//   Each atom carries frontmatter.source_hash (16-char sha256 prefix).
//   Before processing a transcript/page, query "any atom with this
//   source_hash exists in this source?". If yes, skip. Closes both:
//     - PR #1414's primary concern (page-side re-extraction)
//     - Pre-existing v0.41.2.0 transcript-side date-stamp duplicate bug
//       (atom slugs are `atoms/YYYY-MM-DD/<title>`, so re-discovered
//       transcripts on day N+1 used to write second atoms; now skipped).
//
// Known limitation (D9 #2 — documented, not blocking):
//   If extraction writes atom 1 of 3 then atom 2 throws, source_hash
//   filter sees atom 1 exists and skips on next discovery. Atoms 2+3
//   stay missing until content_hash changes. Acceptable for v0.41.2.1:
//     - Haiku call failure is rare; network/budget failures rarer.
//     - Content edits trigger natural re-extract via new content_hash.
//     - The original incident (duplicate atoms) is fully closed.
//   Per-atom idempotency via deterministic slug is v0.42+ TODO
//   (see TODOS.md).
//
// Config:
//   Reads dream.synthesize.session_corpus_dir + meeting_transcripts_dir
//   via loadConfigWithEngine() (D9 #10: precedence is file > DB > defaults;
//   no GBRAIN_DREAM_* env vars exist). Closes PR #1416's silent-config bug
//   for this caller.
//
// Budget: $0.30/source/run, key `cycle.extract_atoms.budget_usd`.
// Exceeded budget halts with PhaseStatus='warn' + partial result.
//
// Source-scoped: opts.sourceId routes the per-source corpus dir lookup,
// the discovery SQL (source_id = $1), the NOT EXISTS idempotency
// subquery (atom.source_id = $1), AND every putPage write
// ({sourceId} third arg). Pre-fix the putPage call was missing the
// sourceId arg — atoms always wrote to 'default' regardless of source,
// which made the NOT EXISTS guard ineffective on federated brains.

import { Effect } from 'effect';
import type { BrainEngine } from '../engine.ts';
import { BrainSql, BrainStore } from '../effect/services.ts';
import type { PhaseResult } from '../cycle.ts';
import type { GBrainConfig } from '../config.ts';
import type { ProgressReporter } from '../progress.ts';
import { AiGateway, type AiGatewayService } from '../ai/gateway.ts';
import { BudgetTrackerService } from '../budget/budget-tracker.ts';
import { loadConfigWithEngine } from '../config.ts';
import { discoverTranscripts } from './transcript-discovery.ts';
import { writeReceipt } from '../extract/receipt-writer.ts';
import { upsertExtractRollup } from '../extract/rollup-writer.ts';

const DEFAULT_BUDGET_USD = 0.3;

// v0.42+ TODO: read atom_type enum from active pack manifest at runtime.
const ATOM_TYPES = [
  'insight', 'anecdote', 'quote', 'framework', 'statistic',
  'story_angle', 'strategy_angle', 'strategy', 'endorsement',
  'critique', 'collection',
] as const;

// v0.41.2.1 (D2): brain-page discovery constants. Hardcoded for now;
// future pack-aware refactor is a one-line change to pull from the
// active pack manifest (symmetric with the existing
// src/core/facts/eligibility.ts:49 TODO).
const EXTRACTABLE_PAGE_TYPES = [
  'meeting', 'source', 'article', 'video', 'book', 'original',
] as const;
const PAGE_DISCOVERY_BUDGET = 50;
const MIN_PAGE_CHARS_FOR_EXTRACTION = 500;

export interface ExtractAtomsOpts {
  brainDir?: string;
  sourceId?: string;
  dryRun?: boolean;
  affectedSlugs?: string[];
  /** Test seam: alternative chat function (bypasses real LLM calls). */
  /** Test seam: alternative chat effect (bypasses real LLM calls). */
  _chat?: AiGatewayService['chat'];
  /** Test seam: alternative Effect config loader. */
  _loadConfig?: () => Effect.Effect<GBrainConfig | null>;
  /** Test seam: skip transcript discovery; use these transcripts directly. */
  _transcripts?: Array<{ filePath: string; content: string; contentHash: string }>;
  /**
   * Test seam (v0.41.2.1): skip page discovery; use these pages directly.
   * Mirrors _transcripts shape. `undefined` triggers discovery; `[]`
   * explicitly suppresses page discovery (for transcript-only tests).
   */
  _pages?: Array<{ slug: string; content: string; contentHash: string }>;
  /**
   * v0.41.19.0 (T3): cooperative yield hook fired from inside the work
   * loop on a 30s throttle AND immediately after every `await chat()`
   * LLM call. Cycle.ts threads `buildYieldDuringPhase(lock, outer)` so
   * each fire refreshes the cycle DB lock + the existing external hook
   * (Minion job-lock renewal). Without it a long phase loses the lock
   * after the v0.41.19.0 TTL drop 30→5min.
   */
  yieldDuringPhase?: () => Effect.Effect<void, unknown>;
  /**
   * v0.41.19.0 (T4): progress reporter for in-phase ticks. Cycle.ts
   * passes the SAME reporter (not a child — codex caught the path-
   * collision bug where `progress.child('extract_atoms')` under parent
   * state `cycle.extract_atoms` would produce
   * `cycle.extract_atoms.extract_atoms.work`). Cycle.ts owns the
   * phase-level start/finish; phases only call `tick()` and
   * `heartbeat()` on the passed reporter.
   */
  progress?: ProgressReporter;
}

interface ExtractedAtom {
  title: string;
  atom_type: typeof ATOM_TYPES[number];
  body: string;
  source_quote?: string;
  lesson?: string;
  virality_score?: number;
  emotional_register?: string;
}

const EXTRACT_PROMPT = `You extract atomic content nuggets from a transcript.

An atom is a single-source, self-contained idea that could become a tweet,
quote, or short essay angle. Each atom must:
  - Stand alone (no "as discussed above")
  - Have a clear point (not just descriptive)
  - Be specific (not a generic platitude)

Output a JSON array of atoms (1-3 per transcript, never more than 3).
Each atom: {title (≤80 chars), atom_type, body (2-4 sentences),
source_quote (verbatim ≤200 chars), lesson (one sentence), virality_score
(0-100), emotional_register (one of: shocking, inspiring, funny, sobering,
practical, controversial)}.

atom_type MUST be one of: ${ATOM_TYPES.join(', ')}.

Output ONLY the JSON array, no prose.`;

interface DiscoveredPage {
  slug: string;
  content: string;
  contentHash: string;
}

/**
 * v0.41.2.1 (D2) — single-SQL discovery + idempotency filter for brain
 * pages. Discovers extractable pages whose content_hash has no
 * corresponding atom row yet. One round-trip; replaces the
 * 6-listPages + per-candidate atom-existence-check pattern from PR #1414.
 *
 * Fails soft: any executeRaw error is logged to stderr and returns [].
 * The transcript path still proceeds.
 *
 * D9 fixes incorporated:
 *   #1 sourceId threading on putPage — happens at the caller (this
 *      function returns DiscoveredPage; caller does the writes).
 *   #3 content_hash IS NOT NULL filter — pages without a hash can't
 *      participate in the NOT EXISTS check anyway.
 *   #4 dream_generated exclusion — prevents the phase from chewing
 *      its own output (e.g. dream-generated originals).
 */
export const discoverExtractablePages = Effect.fn('Cycle.discoverExtractablePages')(function*(
  sourceId: string,
  affectedSlugs?: string[],
) {
  const sqlService = yield* BrainSql;
  const hasFilter = Array.isArray(affectedSlugs) && affectedSlugs.length > 0;
  const sql = `
    SELECT p.slug, p.compiled_truth, p.content_hash
    FROM pages p
    WHERE p.source_id = $1
      AND p.type = ANY($2::text[])
      AND p.deleted_at IS NULL
      AND p.content_hash IS NOT NULL
      AND COALESCE(p.frontmatter->>'imported_from', '') <> 'markdown-greenfield'
      AND COALESCE(p.frontmatter->>'dream_generated', '') <> 'true'
      AND length(COALESCE(p.compiled_truth, '')) >= $3
      ${hasFilter ? "AND p.slug = ANY($5::text[])" : ''}
      AND NOT EXISTS (
        SELECT 1 FROM pages atom
        WHERE atom.type = 'atom' AND atom.source_id = $1
          AND atom.frontmatter->>'source_hash' = substring(p.content_hash from 1 for 16)
          AND atom.deleted_at IS NULL
      )
    ORDER BY p.updated_at DESC LIMIT $4`;
  const params: unknown[] = [sourceId, EXTRACTABLE_PAGE_TYPES as unknown as string[], MIN_PAGE_CHARS_FOR_EXTRACTION, PAGE_DISCOVERY_BUDGET];
  if (hasFilter) params.push(affectedSlugs);
  const rows = (yield* sqlService.query(sql, params).pipe(Effect.catch(() => Effect.succeed([])))) as ReadonlyArray<{
    slug: string; compiled_truth: string; content_hash: string;
  }>;
  return rows.map((row) => ({ slug: row.slug, content: row.compiled_truth, contentHash: row.content_hash }));
});
/**
 * issue #1678 (C4) — count DB pages eligible for atom extraction that have NO
 * atom row yet. Single source of truth for the backlog number: the doctor
 * `extract_atoms_backlog` check calls this so its definition can't drift from
 * what the phase actually processes. Uses the SAME eligibility predicate as
 * `discoverExtractablePages` (minus the LIMIT and affectedSlugs filter) so it
 * rides migration v104's `pages_atom_source_hash_idx` partial index and stays
 * O(log n) on 100K+ brains.
 *
 * PAGE-BACKLOG-ONLY (Codex #11): extract_atoms also discovers transcript files
 * at runtime; this count covers DB pages only. Callers label that caveat.
 *
 * Fail-soft: returns null on error so the doctor check can report a warn
 * (query failed) rather than a misleading 0.
 */
export const countExtractAtomsBacklog = Effect.fn('Cycle.countExtractAtomsBacklog')(function*(
  sourceId?: string,
) {
  const sqlService = yield* BrainSql;
  const scoped = sourceId !== undefined;
  const sql = scoped
    ? `SELECT COUNT(*) AS cnt FROM pages p
       WHERE p.source_id = $1 AND p.type = ANY($2::text[]) AND p.deleted_at IS NULL
         AND p.content_hash IS NOT NULL
         AND COALESCE(p.frontmatter->>'imported_from', '') <> 'markdown-greenfield'
         AND COALESCE(p.frontmatter->>'dream_generated', '') <> 'true'
         AND length(COALESCE(p.compiled_truth, '')) >= $3
         AND NOT EXISTS (SELECT 1 FROM pages atom WHERE atom.type = 'atom' AND atom.source_id = $1
           AND atom.frontmatter->>'source_hash' = substring(p.content_hash from 1 for 16) AND atom.deleted_at IS NULL)`
    : `SELECT COUNT(*) AS cnt FROM pages p
       WHERE p.type = ANY($1::text[]) AND p.deleted_at IS NULL AND p.content_hash IS NOT NULL
         AND COALESCE(p.frontmatter->>'imported_from', '') <> 'markdown-greenfield'
         AND COALESCE(p.frontmatter->>'dream_generated', '') <> 'true'
         AND length(COALESCE(p.compiled_truth, '')) >= $2
         AND NOT EXISTS (SELECT 1 FROM pages atom WHERE atom.type = 'atom' AND atom.source_id = p.source_id
           AND atom.frontmatter->>'source_hash' = substring(p.content_hash from 1 for 16) AND atom.deleted_at IS NULL)`;
  const params = scoped
    ? [sourceId, EXTRACTABLE_PAGE_TYPES as unknown as string[], MIN_PAGE_CHARS_FOR_EXTRACTION]
    : [EXTRACTABLE_PAGE_TYPES as unknown as string[], MIN_PAGE_CHARS_FOR_EXTRACTION];
  const rows = (yield* sqlService.query(sql, params).pipe(Effect.catch(() => Effect.succeed([])))) as ReadonlyArray<{
    cnt: string | number;
  }>;
  return rows.length === 0 ? null : Number(rows[0]?.cnt ?? 0);
});
/**
 * Batch source-hash idempotency check. Returns the set of contentHash16
 * values that already have an atom row for this source. One SQL
 * roundtrip; migration v104 adds the partial expression index that
 * keeps this O(log n) on big brains.
 *
 * Replaces the prior per-hash helper (`atomsExistForHash`) — for ~7K
 * conversation transcripts the per-hash loop was 7K round trips before
 * extraction began (~5-10 min of pure overhead on a 322K-page brain).
 *
 * Empty input short-circuits without a query. Fail-open on error so
 * extraction proceeds (same posture as the prior per-hash helper).
 *
 * Exported so the unit test can drive it directly without orchestrating
 * the full phase.
 */
export const atomsExistingForHashes = Effect.fn('Cycle.atomsExistingForHashes')(function*(
  sourceId: string,
  contentHash16s: string[],
) {
  const sql = yield* BrainSql;
  if (contentHash16s.length === 0) return new Set<string>();
  const rows = (yield* sql.query(
    `SELECT frontmatter->>'source_hash' AS h FROM pages
     WHERE type = 'atom' AND source_id = $1 AND deleted_at IS NULL
       AND frontmatter->>'source_hash' = ANY($2::text[])`,
    [sourceId, contentHash16s],
  ).pipe(Effect.catch(() => Effect.succeed([])))) as ReadonlyArray<{ h: string }>;
  return new Set(rows.map((row) => row.h));
});
/**
 * v0.41 minimal extract_atoms body, rebuilt for v0.41.2.1.
 *
 * Test-driven minimum: takes _transcripts AND _pages directly when set,
 * skipping filesystem + DB discovery. Production path uses
 */
export const runPhaseExtractAtoms = Effect.fn('Cycle.runExtractAtoms')(function*(
  engine: BrainEngine,
  opts: ExtractAtomsOpts = {},
) {
  const store = yield* BrainStore;
  const sourceId = opts.sourceId ?? 'default';
  const chat = opts._chat ?? (yield* AiGateway).chat;
  const tracker = yield* BudgetTrackerService;
  let transcripts = opts._transcripts ?? [];
  if (transcripts.length === 0 && opts.brainDir !== undefined && opts._transcripts === undefined) {
    try {
      const cfgRaw = opts._loadConfig
        ? yield* opts._loadConfig()
        : yield* Effect.tryPromise(() => loadConfigWithEngine(engine));
      const dream = (cfgRaw ?? {}).dream?.synthesize;
      if (dream?.session_corpus_dir) {
        transcripts = discoverTranscripts({
          corpusDir: dream.session_corpus_dir,
          meetingTranscriptsDir: dream.meeting_transcripts_dir,
        }).map((item) => ({ filePath: item.filePath, content: item.content, contentHash: item.contentHash }));
      }
    } catch {}
  }
  const pages = opts._pages ?? (yield* discoverExtractablePages(sourceId, opts.affectedSlugs));
  const hashes = transcripts.map((transcript) => transcript.contentHash.slice(0, 16));
  opts.progress?.heartbeat(`checking existing atoms for ${hashes.length} transcripts`);
  const existing = yield* atomsExistingForHashes(sourceId, hashes);
  let duplicatesSkipped = 0;
  const liveTranscripts = transcripts.filter((transcript) => {
    if (!existing.has(transcript.contentHash.slice(0, 16))) return true;
    duplicatesSkipped++;
    return false;
  });
  type WorkItem =
    | { kind: 'transcript'; filePath: string; content: string; contentHash: string }
    | { kind: 'page'; slug: string; content: string; contentHash: string };
  const hashesSeen = new Set<string>();
  const work: WorkItem[] = [];
  for (const transcript of liveTranscripts) {
    if (hashesSeen.has(transcript.contentHash)) { duplicatesSkipped++; continue; }
    hashesSeen.add(transcript.contentHash);
    work.push({ kind: 'transcript', ...transcript });
  }
  for (const page of pages) {
    if (hashesSeen.has(page.contentHash)) { duplicatesSkipped++; continue; }
    hashesSeen.add(page.contentHash);
    work.push({ kind: 'page', ...page });
  }
  if (work.length === 0 && transcripts.length === 0 && pages.length === 0) {
    return {
      phase: 'extract_atoms' as const, status: 'skipped' as const, duration_ms: 0,
      summary: 'extract_atoms: no transcripts or pages to process',
      details: {
        reason: 'no_work', source_id: sourceId, atoms_extracted: 0, transcripts_processed: 0,
        transcripts_total: 0, transcripts_skipped_budget: 0, pages_processed: 0, pages_total: 0,
        duplicates_skipped: 0, failures: [], estimated_spend_usd: 0, budget_usd: DEFAULT_BUDGET_USD,
        dry_run: opts.dryRun ?? false,
      },
    };
  }
  let atomsExtracted = 0;
  let transcriptsProcessed = 0;
  let pagesProcessed = 0;
  let transcriptsSkipped = 0;
  let pagesSkipped = 0;
  const failures: Array<{ source: string; error: string }> = [];
  let lastYieldMs = Date.now();
  for (const item of work) {
    if (opts.yieldDuringPhase && Date.now() - lastYieldMs >= 30_000) {
      lastYieldMs = Date.now();
      yield* opts.yieldDuringPhase().pipe(Effect.catch(() => Effect.void));
    }
    const before = yield* tracker.snapshot();
    if (before.maxCostUsd !== undefined && before.cumulativeCostUsd >= before.maxCostUsd) {
      if (item.kind === 'transcript') transcriptsSkipped++; else pagesSkipped++;
      continue;
    }
    const origin = item.kind === 'transcript' ? item.filePath : item.slug;
    yield* Effect.gen(function*() {
      const content = `Source: ${origin}\n\n---\n\n${item.content.slice(0, 50_000)}`;
      yield* tracker.reserve({
        modelId: 'anthropic:claude-haiku-4-5',
        estimatedInputTokens: Math.ceil(content.length / 4),
        maxOutputTokens: 2000,
        kind: 'chat',
        label: 'extract_atoms',
      });
      const result = yield* chat({
        system: EXTRACT_PROMPT,
        messages: [{ role: 'user', content }],
        maxTokens: 2000,
      });
      yield* tracker.record({
        modelId: result.model,
        inputTokens: result.usage.input_tokens,
        outputTokens: result.usage.output_tokens,
        kind: 'chat',
        label: 'extract_atoms',
      });
      yield* tracker.checkRuntime(result.model);
      if (opts.yieldDuringPhase && Date.now() - lastYieldMs >= 30_000) {
        lastYieldMs = Date.now();
        yield* opts.yieldDuringPhase().pipe(Effect.catch(() => Effect.void));
      }
      const atoms = parseAtomsResponse(result.text);
      if (!opts.dryRun) {
        for (const atom of atoms) {
          const originFrontmatter = item.kind === 'transcript'
            ? { source_path: item.filePath } : { source_slug: item.slug };
          yield* store.putPage(
            `atoms/${todayDate()}/${slugify(atom.title)}`,
            {
              title: atom.title, type: 'atom', compiled_truth: atom.body,
              frontmatter: {
                type: 'atom', atom_type: atom.atom_type, ...originFrontmatter,
                source_hash: item.contentHash.slice(0, 16),
                ...(atom.source_quote ? { source_quote: atom.source_quote } : {}),
                ...(atom.lesson ? { lesson: atom.lesson } : {}),
                ...(atom.virality_score !== undefined ? { virality_score: atom.virality_score } : {}),
                ...(atom.emotional_register ? { emotional_register: atom.emotional_register } : {}),
                extracted_at: new Date().toISOString(), extracted_by: 'extract_atoms-v0.41.2.1',
              },
              timeline: '',
            },
            { sourceId },
          );
        }
      }
      atomsExtracted += atoms.length;
      if (item.kind === 'transcript') transcriptsProcessed++; else pagesProcessed++;
      opts.progress?.tick(1, `${atomsExtracted} atoms / ${duplicatesSkipped} skipped`);
    }).pipe(
      Effect.catch((error) => Effect.sync(() => {
        failures.push({ source: origin, error: error instanceof Error ? error.message : String(error) });
      })),
    );
  }
  const spend = yield* tracker.snapshot();
  if (!opts.dryRun && atomsExtracted > 0) {
    yield* Effect.tryPromise(() => writeReceipt(engine, {
      kind: 'atoms', source_id: sourceId, run_id: `atoms-${Date.now().toString(36)}-${sourceId.slice(0, 4)}`,
      round: 'single', extracted_at: new Date().toISOString(), total_rows: atomsExtracted,
      cost_usd: spend.cumulativeCostUsd,
      summary: `Extracted ${atomsExtracted} atoms from ${transcriptsProcessed} transcripts + ${pagesProcessed} pages.`,
    })).pipe(Effect.catch(() => Effect.void));
  }
  if (!opts.dryRun) {
    yield* Effect.tryPromise(() => upsertExtractRollup(engine, {
      kind: 'atoms', source_id: sourceId, cost_delta: spend.cumulativeCostUsd,
      round_completed_delta: failures.length === 0 ? 1 : 0, halt_delta: failures.length > 0 ? 1 : 0,
    })).pipe(Effect.catch(() => Effect.void));
  }
  return {
    phase: 'extract_atoms' as const, status: failures.length > 0 ? 'warn' as const : 'ok' as const, duration_ms: 0,
    summary: `extract_atoms: ${atomsExtracted} atoms from ${transcriptsProcessed}/${transcripts.length} transcripts + ${pagesProcessed}/${pages.length} pages` +
      (failures.length > 0 ? ` (${failures.length} failed)` : '') +
      (transcriptsSkipped + pagesSkipped > 0 ? ` (${transcriptsSkipped + pagesSkipped} budget-skipped)` : ''),
    details: {
      atoms_extracted: atomsExtracted, transcripts_processed: transcriptsProcessed, transcripts_total: transcripts.length,
      transcripts_skipped_budget: transcriptsSkipped, pages_processed: pagesProcessed, pages_total: pages.length,
      pages_skipped_budget: pagesSkipped, duplicates_skipped: duplicatesSkipped, failures,
      estimated_spend_usd: spend.cumulativeCostUsd, budget_usd: spend.maxCostUsd ?? DEFAULT_BUDGET_USD,
      source_id: sourceId, dry_run: opts.dryRun ?? false,
    },
  };
});

/**
 * Parse the Haiku JSON response into ExtractedAtom[]. Tolerant of
 * common LLM mistakes: extra prose around the JSON, missing fields,
 * invalid atom_type values. Rejects (returns empty) on hard parse fail.
 */
export function parseAtomsResponse(raw: string): ExtractedAtom[] {
  // Strip markdown code fences if the LLM wrapped JSON in them.
  let cleaned = raw.trim();
  const fenceMatch = cleaned.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (fenceMatch) cleaned = fenceMatch[1].trim();

  // Find the first JSON array bracket.
  const arrayStart = cleaned.indexOf('[');
  if (arrayStart === -1) return [];
  cleaned = cleaned.slice(arrayStart);

  let parsed: unknown;
  try {
    parsed = JSON.parse(cleaned);
  } catch {
    // Try trimming back from the end to recover from trailing prose.
    const arrayEnd = cleaned.lastIndexOf(']');
    if (arrayEnd === -1) return [];
    try {
      parsed = JSON.parse(cleaned.slice(0, arrayEnd + 1));
    } catch {
      return [];
    }
  }

  if (!Array.isArray(parsed)) return [];

  const atoms: ExtractedAtom[] = [];
  for (const item of parsed) {
    if (typeof item !== 'object' || item === null) continue;
    const obj = item as Record<string, unknown>;
    const title = typeof obj.title === 'string' ? obj.title.slice(0, 200) : null;
    const atomType = typeof obj.atom_type === 'string' ? obj.atom_type : null;
    const body = typeof obj.body === 'string' ? obj.body : null;
    if (!title || !atomType || !body) continue;
    if (!ATOM_TYPES.includes(atomType as typeof ATOM_TYPES[number])) continue;
    atoms.push({
      title,
      atom_type: atomType as typeof ATOM_TYPES[number],
      body,
      source_quote: typeof obj.source_quote === 'string' ? obj.source_quote.slice(0, 500) : undefined,
      lesson: typeof obj.lesson === 'string' ? obj.lesson : undefined,
      virality_score:
        typeof obj.virality_score === 'number' &&
        obj.virality_score >= 0 &&
        obj.virality_score <= 100
          ? obj.virality_score
          : undefined,
      emotional_register:
        typeof obj.emotional_register === 'string' ? obj.emotional_register : undefined,
    });
  }
  return atoms;
}

function todayDate(): string {
  return new Date().toISOString().slice(0, 10);
}

function slugify(s: string): string {
  return s
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, '')
    .trim()
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .slice(0, 60);
}
