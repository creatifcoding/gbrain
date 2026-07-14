import { Effect } from 'effect';

import type { EffectMinionHandler } from '../types.ts';
import { UnrecoverableError } from '../types.ts';
import type { BrainEngine } from '../../engine.ts';
import {
  reembedPageWithContextualRetrieval,
  type ReembedPageResult,
} from '../../contextual-retrieval-service.ts';
import { resolveSearchMode, loadSearchModeConfig } from '../../search/mode.ts';

export interface ContextualReindexJobData {
  page_slug: string;
  expected_source_id?: string;
}

export interface MakeContextualReindexHandlerOpts {
  engine: BrainEngine;
}

const engineEffect = <A>(operation: string, run: () => Promise<A>) =>
  Effect.tryPromise({
    try: run,
    catch: (cause) => cause instanceof Error
      ? cause
      : new Error(`${operation}: ${String(cause)}`),
  });

/**
 * The retrieval service is already an Effect. The handler only lifts the
 * engine's Promise-native read boundary and composes the domain Effect into
 * the worker-owned scope; cancellation and timeout are therefore propagated
 * by the worker instead of synthetic AbortControllers or lease callbacks.
 */
export const makeContextualReindexHandler = (
  opts: MakeContextualReindexHandlerOpts,
): EffectMinionHandler<{ ok: true; mode_applied: string; chunks_embedded: number }> => {
  const { engine } = opts;
  return (job) => Effect.gen(function*() {
    const data = yield* Effect.sync(() => parseJobData(job.data));
    const foundPage = yield* tryLoadPageAcrossSources(engine, data.page_slug);
    if (!foundPage) {
      return yield* Effect.fail(new UnrecoverableError(
        `Page not found for slug '${data.page_slug}'. ` +
          'Submitter should include expected_source_id or the page may have been deleted.',
      ));
    }
    if (data.expected_source_id && data.expected_source_id !== foundPage.source_id) {
      return yield* Effect.fail(new UnrecoverableError(
        `Source id mismatch for page '${data.page_slug}': expected ` +
          `'${data.expected_source_id}', page actually lives in ` +
          `'${foundPage.source_id}'. Stale payload?`,
      ));
    }

    const searchInput = yield* engineEffect(
      'contextual_reindex.load-search-mode',
      () => loadSearchModeConfig(engine),
    );
    const knobs = resolveSearchMode(searchInput);
    const result = yield* reembedPageWithContextualRetrieval({
      engine,
      pageSlug: data.page_slug,
      sourceId: foundPage.source_id,
      globalMode: knobs.contextual_retrieval,
      killSwitchDisabled: knobs.contextual_retrieval_disabled,
    });
    return yield* Effect.sync(() => classifyResult(data.page_slug, result));
  });
}

function parseJobData(raw: Record<string, unknown>): ContextualReindexJobData {
  const pageSlug = raw.page_slug;
  if (typeof pageSlug !== 'string' || pageSlug.length === 0) {
    throw new UnrecoverableError(
      'contextual_reindex_per_chunk requires data.page_slug: string.',
    );
  }
  return {
    page_slug: pageSlug,
    expected_source_id: typeof raw.expected_source_id === 'string' ? raw.expected_source_id : undefined,
  };
}

function tryLoadPageAcrossSources(
  engine: BrainEngine,
  pageSlug: string,
): Effect.Effect<{ source_id: string } | null, Error> {
  return Effect.gen(function*() {
    const defaultPage = yield* engineEffect(
      'contextual_reindex.get-default-page',
      () => engine.getPage(pageSlug, { sourceId: 'default' }),
    );
    if (defaultPage) return { source_id: defaultPage.source_id };

    const sources = yield* engineEffect(
      'contextual_reindex.list-sources',
      () => engine.executeRaw<{ id: string }>('SELECT id FROM sources WHERE archived = false'),
    );
    for (const { id } of sources) {
      if (id === 'default') continue;
      const page = yield* engineEffect(
        'contextual_reindex.get-source-page',
        () => engine.getPage(pageSlug, { sourceId: id }),
      );
      if (page) return { source_id: page.source_id };
    }
    return null;
  });
}

function classifyResult(
  pageSlug: string,
  result: ReembedPageResult,
): { ok: true; mode_applied: string; chunks_embedded: number } {
  switch (result.kind) {
    case 'success':
    case 'page_fallback':
      return {
        ok: true,
        mode_applied: result.mode_applied,
        chunks_embedded: result.chunks_embedded,
      };
    case 'skipped':
      return { ok: true, mode_applied: 'skipped', chunks_embedded: 0 };
    case 'transient_error':
      throw new Error(
        `[contextual_reindex] transient error on page '${pageSlug}' (${result.cause}): ${result.detail}`,
      );
    case 'permanent_error':
      throw new UnrecoverableError(
        `[contextual_reindex] permanent error on page '${pageSlug}' (${result.cause}): ${result.detail}`,
      );
  }
}
