// v0.39 T12 — dream-cycle schema-suggest phase.
//
// Thin wrapper around `runSuggest()` library (D4 from plan-eng-review:
// single library, multiple thin callers). Runs AFTER `sync` (not after
// `extract` per the original plan — schema-suggest only needs sync to
// have completed so source_path is fresh; it doesn't depend on extract,
// extract_facts, resolve_symbol_edges, or patterns).
//
// Writes nothing to the user's brain. Writes candidates to
// `~/.gbrain/audit/schema-candidates-YYYY-Www.jsonl` (T15 audit).
// Reviewed via `gbrain schema review-candidates`.

import { Effect } from 'effect';
import type { BrainEngine } from '../engine.ts';
import { runSuggest } from '../schema-pack/suggest.ts';
import { logSchemaEvent } from '../schema-events.ts';

export interface SchemaSuggestPhaseOpts {
  sourceId?: string;
  dryRun?: boolean;
}

export interface SchemaSuggestPhaseResult {
  suggestions_emitted: number;
  source_id: string;
  skipped: boolean;
  reason?: string;
}

export const runSchemaSuggestPhase = Effect.fn('Cycle.runSchemaSuggestPhase')(
  function*(engine: BrainEngine, opts: SchemaSuggestPhaseOpts = {}) {
    const sourceId = opts.sourceId ?? 'default';

    // Dry-run still calls runSuggest but logs only — no audit append.
    if (opts.dryRun) {
      const result = yield* runSuggest(engine, { sourceId });
      return {
        suggestions_emitted: result.suggestions.length,
        source_id: sourceId,
        skipped: false,
        reason: 'dry-run',
      };
    }

    return yield* runSuggest(engine, { sourceId }).pipe(
      Effect.tap((result) => Effect.sync(() => {
        logSchemaEvent({
          verb: 'cycle:schema-suggest',
          outcome: 'success',
          flags: [`source=${sourceId}`, `count=${result.suggestions.length}`],
        });
      })),
      Effect.map((result) => ({
        suggestions_emitted: result.suggestions.length,
        source_id: sourceId,
        skipped: false,
      })),
      Effect.catch((error) => Effect.sync(() => {
        const message = error instanceof Error ? error.message : String(error);
        logSchemaEvent({
          verb: 'cycle:schema-suggest',
          outcome: 'error',
          flags: [`source=${sourceId}`, `err=${message.slice(0, 80)}`],
        });
        return {
          suggestions_emitted: 0,
          source_id: sourceId,
          skipped: true,
          reason: message,
        };
      })),
    );
  },
);
