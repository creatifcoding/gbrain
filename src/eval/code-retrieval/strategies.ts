/**
 * v0.34 pre-w0 — retrieval strategies for the code-retrieval eval.
 *
 * Two strategies ship in the pre-w0 PR:
 *   - baseline: query + search via hybridSearch (today's gbrain)
 *   - with-code-intel: code_blast / code_flow / code_def / etc.
 *
 * The with-code-intel strategy is a stub until v0.34 W3 lands; the harness
 * runs against it and produces a meaningful "what does v0.34 need to beat"
 * number purely from the baseline. After W3 lands, the stub fills in and
 * the gate becomes a real comparison.
 *
 * Strategies are split into their own module so the harness module stays
 * engine-free and unit-testable.
 */

import { Effect } from 'effect';
import type { BrainEngine } from '../../core/engine.ts';
import { hybridSearch } from '../../core/search/hybrid.ts';
import { makeHybridSearchServices } from '../../core/search/engine-adapter.ts';
import type { CodeQuestion, RetrievalStrategy } from './harness.ts';

// ─────────────────────────────────────────────────────────────────
// Baseline: hybridSearch over the same brain
// ─────────────────────────────────────────────────────────────────

export class BaselineStrategy implements RetrievalStrategy {
  readonly mode = 'baseline' as const;

  constructor(private readonly engine: BrainEngine, private readonly sourceId: string) {}

  retrieve(question: CodeQuestion, k: number) {
    const engine = this.engine;
    const sourceId = this.sourceId;
    return Effect.fn('CodeRetrieval.BaselineStrategy.retrieve')(function*() {
      const startedAt = Date.now();
      const results = yield* hybridSearch(makeHybridSearchServices(engine), question.query, {
        limit: Math.max(k * 3, 10),
        expansion: false,
        sourceId,
      });
      const filesSeen = new Set<string>();
      const files: string[] = [];
      for (const result of results) {
        const path = pickFilePath(result);
        if (!path || filesSeen.has(path)) continue;
        filesSeen.add(path);
        files.push(path);
        if (files.length >= k) break;
      }
      return { files, latency_ms: Date.now() - startedAt };
    })();
  }
}

// ─────────────────────────────────────────────────────────────────
// With-code-intel: code_blast / code_flow / etc.
//
// Until v0.34 W3 lands, this strategy falls through to a noop that
// returns zero results. The eval harness handles empty results as
// "question not answered" — which is the truth pre-W3.
// ─────────────────────────────────────────────────────────────────

export class WithCodeIntelStrategy implements RetrievalStrategy {
  readonly mode = 'with-code-intel' as const;

  constructor(private readonly engine: BrainEngine, private readonly sourceId: string) {}

  retrieve(_question: CodeQuestion, _k: number) {
    return Effect.succeed({ files: [], latency_ms: 0 });
  }
}

// ─────────────────────────────────────────────────────────────────
// File-path extraction from a search result
//
// Brain pages of kind 'code' carry the file path as the slug suffix
// (e.g. slug `code/src/core/markdown.ts`). For non-code pages, we
// skip — the eval is about code retrieval.
// ─────────────────────────────────────────────────────────────────

function pickFilePath(result: { readonly slug?: string }): string | null {
  if (!result.slug) return null;
  if (result.slug.startsWith('code/')) {
    return result.slug.slice('code/'.length);
  }
  // Some code pages may sit under different prefixes depending on source
  // config; for now, only handle the canonical 'code/' prefix.
  return null;
}
