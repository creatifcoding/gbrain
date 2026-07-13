import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { Effect } from 'effect';
import type { Effect as EffectType } from 'effect';

import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import {
  OperationError,
  operationsByName,
  type OperationContext,
} from '../src/core/operations.ts';
import type { PageInput } from '../src/core/types.ts';
import { VERSION } from '../src/version.ts';
import { runOp } from './helpers/operations.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';

type PureAOperation =
  | 'get_page'
  | 'delete_page'
  | 'restore_page'
  | 'purge_deleted_pages'
  | 'list_pages'
  | 'add_tag'
  | 'remove_tag'
  | 'get_tags'
  | 'add_link'
  | 'remove_link'
  | 'get_links'
  | 'get_backlinks'
  | 'list_link_sources'
  | 'traverse_graph'
  | 'add_timeline_entry'
  | 'get_timeline'
  | 'get_stats'
  | 'get_health'
  | 'get_brain_identity'
  | 'put_raw_data'
  | 'get_raw_data'
  | 'resolve_slugs';

const PURE_A_OPERATIONS: readonly PureAOperation[] = [
  'get_page',
  'delete_page',
  'restore_page',
  'purge_deleted_pages',
  'list_pages',
  'add_tag',
  'remove_tag',
  'get_tags',
  'add_link',
  'remove_link',
  'get_links',
  'get_backlinks',
  'list_link_sources',
  'traverse_graph',
  'add_timeline_entry',
  'get_timeline',
  'get_stats',
  'get_health',
  'get_brain_identity',
  'put_raw_data',
  'get_raw_data',
  'resolve_slugs',
];

const EFFECT_PROBES: Record<PureAOperation, Record<string, unknown>> = {
  get_page: { slug: 'contract/primary', include_deleted: false },
  delete_page: { slug: 'contract/primary' },
  restore_page: { slug: 'contract/primary' },
  purge_deleted_pages: { older_than_hours: 24 },
  list_pages: { limit: 1, sort: 'slug', include_deleted: false },
  add_tag: { slug: 'contract/primary', tag: 'effect-contract' },
  remove_tag: { slug: 'contract/primary', tag: 'effect-contract' },
  get_tags: { slug: 'contract/primary' },
  add_link: { from: 'contract/primary', to: 'contract/secondary', link_source: 'effect-contract' },
  remove_link: { from: 'contract/primary', to: 'contract/secondary', link_source: 'effect-contract' },
  get_links: { slug: 'contract/primary' },
  get_backlinks: { slug: 'contract/secondary' },
  list_link_sources: {},
  traverse_graph: { slug: 'contract/primary', depth: 1, direction: 'out' },
  add_timeline_entry: { slug: 'contract/primary', date: '2026-01-15', summary: 'Effect probe', source: 'contract' },
  get_timeline: { slug: 'contract/primary' },
  get_stats: {},
  get_health: {},
  get_brain_identity: {},
  put_raw_data: { slug: 'contract/primary', source: 'effect-contract', data: { probe: true } },
  get_raw_data: { slug: 'contract/primary', source: 'effect-contract' },
  resolve_slugs: { partial: 'contract/primary' },
};

let engine: PGLiteEngine;

function makeContext(overrides: Partial<OperationContext> = {}): OperationContext {
  return {
    engine,
    config: { engine: 'pglite' } as OperationContext['config'],
    logger: console,
    dryRun: false,
    remote: false,
    sourceId: 'default',
    ...overrides,
  };
}

async function seedPage(slug: string, overrides: Partial<PageInput> = {}): Promise<void> {
  await engine.putPage(slug, {
    type: 'note',
    title: slug,
    compiled_truth: `Content for ${slug}`,
    timeline: '',
    frontmatter: {},
    ...overrides,
  });
}

async function callOperation(
  name: PureAOperation,
  params: Record<string, unknown>,
  context = makeContext(),
): Promise<unknown> {
  return runOp(engine, name, context, params);
}

function expectEffectResult(
  operationName: PureAOperation,
  result: unknown,
): asserts result is EffectType.Effect<unknown, unknown, unknown> {
  expect(
    Effect.isEffect(result),
    `${operationName}.handler must return an Effect before the operation is executed`,
  ).toBe(true);
}

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
});

afterAll(async () => {
  await engine.disconnect();
});

beforeEach(async () => {
  await resetPgliteState(engine);
  await seedPage('contract/primary');
  await seedPage('contract/secondary');
});

describe('G4.3 pure-A Effect handler boundary', () => {
  for (const name of PURE_A_OPERATIONS) {
    test(`${name} constructs an Effect before it executes`, () => {
      const operation = operationsByName[name];
      expect(operation).toBeDefined();

      const result = operation!.handler(
        makeContext({
          dryRun: operation!.mutating === true,
        }),
        EFFECT_PROBES[name],
      );

      // Keep the pre-migration Promise rejection observed so a red contract
      // test cannot leak an unhandled rejection into a later test file.
      if (!Effect.isEffect(result)) {
        void Promise.resolve(result).catch(() => undefined);
      }

      expectEffectResult(name, result);
    });
  }

  test('runOp runs get_stats against operationServicesFor(engine), not ctx.engine', async () => {
    const rejectingContextEngine = new Proxy(
      { kind: 'pglite' } as BrainEngine,
      {
        get(_target, property) {
          if (property === 'kind') return 'pglite';
          throw new Error(`unexpected direct ctx.engine access: ${String(property)}`);
        },
      },
    );

    const stats = await callOperation(
      'get_stats',
      {},
      makeContext({ engine: rejectingContextEngine }),
    ) as { page_count: number };

    expect(stats.page_count).toBe(2);
  });

  test('preserves page lifecycle and the missing-page OperationError identity/envelope', async () => {
    const slug = 'contract/lifecycle';
    await seedPage(slug);

    const deleted = await callOperation('delete_page', { slug }) as { status: string; slug: string };
    expect(deleted).toMatchObject({ status: 'soft_deleted', slug });

    let failure: unknown;
    try {
      await callOperation('get_page', { slug, include_deleted: false });
    } catch (error) {
      failure = error;
    }

    expect(failure).toBeInstanceOf(OperationError);
    const notFound = failure as OperationError;
    expect(notFound).toMatchObject({
      name: 'OperationError',
      _tag: 'OperationError',
      code: 'page_not_found',
      message: `Page not found: ${slug}`,
    });
    expect(notFound.toJSON()).toEqual({
      error: 'page_not_found',
      message: `Page not found: ${slug}`,
      suggestion: 'Page may be soft-deleted; pass include_deleted: true to verify',
      docs: undefined,
    });

    const deletedPage = await callOperation('get_page', { slug, include_deleted: true }) as { deleted_at: Date | null };
    expect(deletedPage.deleted_at).toBeInstanceOf(Date);

    const restored = await callOperation('restore_page', { slug }) as { status: string; slug: string };
    expect(restored).toEqual({ status: 'restored', slug });

    const activePage = await callOperation('get_page', { slug, include_deleted: false }) as { slug: string; deleted_at: Date | null };
    expect(activePage).toMatchObject({ slug, deleted_at: null });
  });

  test('purges only a page aged beyond the requested recovery window', async () => {
    const expiredSlug = 'contract/expired';
    const recoverableSlug = 'contract/recoverable';
    await seedPage(expiredSlug);
    await seedPage(recoverableSlug);

    await callOperation('delete_page', { slug: expiredSlug });
    await callOperation('delete_page', { slug: recoverableSlug });
    await engine.executeRaw(
      `UPDATE pages SET deleted_at = now() - INTERVAL '25 hours' WHERE slug = $1`,
      [expiredSlug],
    );

    const purged = await callOperation('purge_deleted_pages', { older_than_hours: 24 }) as {
      status: string;
      count: number;
      slugs: string[];
    };
    expect(purged).toMatchObject({ status: 'purged', count: 1 });
    expect(purged.slugs).toEqual([expiredSlug]);

    await expect(
      callOperation('get_page', { slug: expiredSlug, include_deleted: true }),
    ).rejects.toBeInstanceOf(OperationError);
    const recoverable = await callOperation('get_page', { slug: recoverableSlug, include_deleted: true }) as { slug: string };
    expect(recoverable.slug).toBe(recoverableSlug);
  });

  test('applies list filters without surfacing a soft-deleted row unless requested', async () => {
    await seedPage('contract/filter-concept', { type: 'concept', title: 'Concept' });
    await seedPage('contract/filter-person', { type: 'person', title: 'Person' });
    await callOperation('add_tag', { slug: 'contract/filter-concept', tag: 'filter-contract' });
    await callOperation('delete_page', { slug: 'contract/filter-person' });

    const taggedConcepts = await callOperation('list_pages', {
      type: 'concept',
      tag: 'filter-contract',
      include_deleted: false,
      sort: 'slug',
      limit: 10,
    }) as Array<{ slug: string; type: string; title: string; updated_at: Date }>;
    expect(taggedConcepts).toEqual([{ slug: 'contract/filter-concept', type: 'concept', title: 'Concept', updated_at: expect.any(Date) }]);

    const deletedPeople = await callOperation('list_pages', {
      type: 'person',
      include_deleted: true,
      sort: 'slug',
      limit: 10,
    }) as Array<{ slug: string; deleted_at?: Date }>;
    expect(deletedPeople).toHaveLength(1);
    expect(deletedPeople[0]).toMatchObject({ slug: 'contract/filter-person', deleted_at: expect.any(Date) });
  });

  test('keeps tag writes idempotent through runOp', async () => {
    const slug = 'contract/tags';
    await seedPage(slug);

    await callOperation('add_tag', { slug, tag: 'effect' });
    await callOperation('add_tag', { slug, tag: 'effect' });

    expect(await callOperation('get_tags', { slug })).toEqual(['effect']);
  });

  test('preserves directed links, backlinks, provenance counts, and filtered graph paths', async () => {
    const from = 'contract/graph-from';
    const to = 'contract/graph-to';
    await seedPage(from);
    await seedPage(to);

    await callOperation('add_link', {
      from,
      to,
      context: 'directed contract edge',
      link_type: 'relates',
      link_source: 'effect-contract',
    });

    const links = await callOperation('get_links', { slug: from }) as Array<{ to_slug: string; link_type: string }>;
    expect(links).toContainEqual(expect.objectContaining({ to_slug: to, link_type: 'relates' }));

    const backlinks = await callOperation('get_backlinks', { slug: to }) as Array<{ from_slug: string; link_type: string }>;
    expect(backlinks).toContainEqual(expect.objectContaining({ from_slug: from, link_type: 'relates' }));

    const sources = await callOperation('list_link_sources', {}) as Array<{ link_source: string | null; count: number }>;
    expect(sources).toContainEqual({ link_source: 'effect-contract', count: 1 });

    const paths = await callOperation('traverse_graph', {
      slug: from,
      depth: 1,
      direction: 'out',
      link_type: 'relates',
    }) as Array<{ from_slug: string; to_slug: string; link_type: string; depth: number }>;
    expect(paths).toContainEqual(expect.objectContaining({ from_slug: from, to_slug: to, link_type: 'relates', depth: 1 }));
  });

  test('preserves legacy plain Error identity for handler validation failures', async () => {
    let managedLinkFailure: unknown;
    try {
      await callOperation('add_link', {
        from: 'contract/primary',
        to: 'contract/secondary',
        link_source: 'markdown',
      });
    } catch (error) {
      managedLinkFailure = error;
    }

    if (!(managedLinkFailure instanceof Error)) {
      throw new Error('managed link validation did not surface an Error');
    }
    expect(managedLinkFailure).not.toBeInstanceOf(OperationError);
    expect(managedLinkFailure.message).toBe(
      "link_source 'markdown' is reconciliation-managed and cannot be set manually; use 'manual' (the default) or a custom kebab tag like 'citation-graph'",
    );

    for (const { date, message } of [
      {
        date: 'not-a-date',
        message: 'Invalid date format "not-a-date" (expected YYYY-MM-DD)',
      },
      {
        date: '2025-13-45',
        message: 'Invalid date "2025-13-45" (year 1900-2199, month 1-12, day 1-31)',
      },
      {
        date: '2025-02-30',
        message: 'Invalid calendar date "2025-02-30"',
      },
    ]) {
      let invalidDateFailure: unknown;
      try {
        await callOperation('add_timeline_entry', {
          slug: 'contract/primary',
          date,
          summary: 'invalid date',
          source: 'effect-contract',
        });
      } catch (error) {
        invalidDateFailure = error;
      }

      if (!(invalidDateFailure instanceof Error)) {
        throw new Error(`timeline validation did not surface an Error for ${date}`);
      }
      expect(invalidDateFailure).not.toBeInstanceOf(OperationError);
      expect(invalidDateFailure.message).toBe(message);
    }
  });

  test('returns timeline entries in descending date order', async () => {
    const slug = 'contract/timeline';
    await seedPage(slug);

    await callOperation('add_timeline_entry', {
      slug,
      date: '2026-01-15',
      summary: 'later event',
      source: 'effect-contract',
    });
    await callOperation('add_timeline_entry', {
      slug,
      date: '2025-01-15',
      summary: 'earlier event',
      source: 'effect-contract',
    });

    const entries = await callOperation('get_timeline', { slug }) as Array<{ date: Date; summary: string }>;
    expect(entries.map(({ date, summary }) => ({ date: date.toISOString().slice(0, 10), summary }))).toEqual([
      { date: '2026-01-15', summary: 'later event' },
      { date: '2025-01-15', summary: 'earlier event' },
    ]);
  });

  test('reports stats, health, and identity through the same operation boundary', async () => {
    const stats = await callOperation('get_stats', {}) as { page_count: number; link_count: number; tag_count: number; timeline_entry_count: number };
    expect(stats).toMatchObject({ page_count: 2, link_count: 0, tag_count: 0, timeline_entry_count: 0 });

    const health = await callOperation('get_health', {}) as { page_count: number; missing_embeddings: number; most_connected: unknown[] };
    expect(health).toMatchObject({ page_count: 2, missing_embeddings: 0, most_connected: [] });

    const identity = await callOperation('get_brain_identity', {}) as { version: string; engine: string; page_count: number };
    expect(identity).toEqual(expect.objectContaining({ version: VERSION, engine: 'pglite', page_count: 2 }));
  });

  test('round-trips source-specific raw data and resolves matching or missing slugs', async () => {
    const slug = 'contract/raw-and-slug';
    const data = { record: { id: 'raw-1' }, values: [3, 5, 8] };
    await seedPage(slug);

    await callOperation('put_raw_data', { slug, source: 'effect-contract', data });

    const rows = await callOperation('get_raw_data', { slug, source: 'effect-contract' }) as Array<{ source: string; data: unknown }>;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ source: 'effect-contract', data });

    expect(await callOperation('resolve_slugs', { partial: 'raw-and' })).toEqual([slug]);
    expect(await callOperation('resolve_slugs', { partial: 'not-present' })).toEqual([]);
  });
});
