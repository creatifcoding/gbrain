// v0.39 T3 — gbrain schema suggest: LLM-powered runSuggest library.
//
// Layers refinement on top of T2's `runDetect` heuristic clustering.
// Single library function called by T3 CLI, T12 dream-cycle phase,
// T10 EIIRP skill, and T7 doctor consistency check (per D4(eng): one
// source of truth, not duplicated).
//
// Cost-bounded: per-invocation sampling cap + max_chunks_per_call.
// Hermetic-by-default: when gateway is unconfigured OR no API key,
// returns deterministic heuristic-only suggestions rather than throwing.
// Test seam via `opts.suggestFn` lets unit tests stub the LLM entirely.

import { Effect } from 'effect';
import { AiGateway } from '../ai/gateway.ts';
import type { BrainEngine } from '../engine.ts';
import { runDetect, type DetectResult } from './detect.ts';

export interface SuggestOpts {
  sourceId?: string;
  /** Cap on sampled-page count for LLM context. Default 200. */
  maxSampleSize?: number;
  /** Test seam: replace the LLM call with a deterministic stub. */
  suggestFn?: (input: SuggestPromptInput) => Promise<RawSuggestion[]>;
}

export interface SuggestPromptInput {
  detected: DetectResult;
  sampleSize: number;
}

/**
 * Raw output shape from the LLM (or stub). The runner re-shapes into
 * the public Suggestion type with confidence floors + dedup.
 */
export interface RawSuggestion {
  kind: 'add_type' | 'add_alias' | 'rename' | 'mark_experimental';
  summary: string;
  confidence: number; // [0, 1]
  evidence?: string[]; // optional sample slug list
}

export interface Suggestion {
  kind: string;
  summary: string;
  confidence: number;
  evidence: string[];
}

export interface SuggestResult {
  suggestions: Suggestion[];
  notes: string[];
  source_id: string;
}

/**
 * Deterministic heuristic fallback used when no LLM is available OR
 * `opts.suggestFn` is not provided. Emits one `add_type` suggestion per
 * detect-found prefix; confidence = 0.5 (mid). Per codex finding #9:
 * downstream consumers (EIIRP) MUST treat confidence < 0.6 as
 * "manual review required, not auto-apply" — so the heuristic
 * fallback is safe-by-construction (never triggers auto-apply).
 */
function heuristicSuggestions(detected: DetectResult): RawSuggestion[] {
  return detected.prefixes.map((p) => ({
    kind: 'add_type' as const,
    summary: `Add type \`${p.suggested_type}\` for ${p.page_count} pages under \`${p.prefix}\``,
    confidence: 0.5,
    evidence: p.sample_types.slice(0, 3),
  }));
}

export const runSuggest = Effect.fn('SchemaPack.runSuggest')(
  function*(engine: BrainEngine, opts: SuggestOpts = {}) {
    const gateway = yield* AiGateway;
    const sourceId = opts.sourceId ?? 'default';
    const maxSampleSize = opts.maxSampleSize ?? 200;

    const detected = yield* Effect.tryPromise({
      try: () => runDetect(engine, { sourceId, maxTypes: 50 }),
      catch: (cause) => cause,
    });
    const notes: string[] = [];

    const promptInput: SuggestPromptInput = {
      detected,
      sampleSize: Math.min(maxSampleSize, detected.total_pages),
    };

    let raw: RawSuggestion[];
    if (opts.suggestFn) {
      raw = yield* Effect.tryPromise({
        try: () => opts.suggestFn!(promptInput),
        catch: (cause) => cause,
      });
    } else {
      // Availability is an effectful gateway capability. The actual prompt
      // refinement remains deliberately deferred, so every unavailable/error
      // path preserves the deterministic heuristic fallback.
      const chatAvailable = yield* gateway.isAvailable('chat').pipe(
        Effect.catch(() => Effect.succeed(false)),
      );
      if (!chatAvailable) {
        notes.push('No LLM chat provider configured — returning heuristic-only suggestions.');
      } else {
        notes.push('LLM refinement deferred to v0.39.1+; using heuristic fallback.');
      }
      raw = heuristicSuggestions(detected);
    }

    // Public reshape: clamp confidence to [0, 1], dedup by summary, sort by
    // confidence desc.
    const seen = new Set<string>();
    const suggestions: Suggestion[] = [];
    for (const r of raw) {
      if (seen.has(r.summary)) continue;
      seen.add(r.summary);
      const c = Math.max(0, Math.min(1, Number.isFinite(r.confidence) ? r.confidence : 0));
      suggestions.push({
        kind: r.kind,
        summary: r.summary,
        confidence: c,
        evidence: r.evidence ?? [],
      });
    }
    suggestions.sort((a, b) => b.confidence - a.confidence);

    if (detected.untyped_pages > 0 && suggestions.length === 0) {
      notes.push(`${detected.untyped_pages} untyped pages detected but no suggestions produced — run \`gbrain schema review-candidates --json\` to see the disk-derived candidate set.`);
    }

    return { suggestions, notes, source_id: sourceId };
  },
);
