import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { createHash } from 'crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { Effect } from 'effect';
import type { BrainEngine } from '../src/core/engine.ts';
import { BrainStore } from '../src/core/effect/services.ts';
import { makeBrainStorageLayerFromEngine } from '../src/core/effect/storage-layer.ts';
import * as migration from '../src/core/migration.ts';
import type { Page } from '../src/core/types.ts';
import type { SyncResult } from '../src/commands/sync.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { runGatewayTest } from './helpers/ai-gateway.ts';

const rebuildPaths: string[] = [];
let nextSyncResult: SyncResult = {
  status: 'synced',
  fromCommit: null,
  toCommit: 'abc123',
  added: 0,
  modified: 0,
  deleted: 0,
  renamed: 0,
  chunksCreated: 0,
  embedded: 0,
  pagesAffected: [],
};


function makePage(sourceId: string, slug: string, title: string): Page {
  return {
    id: 1,
    source_id: sourceId,
    slug,
    type: 'note',
    title,
    compiled_truth: `Body for ${title}.`,
    timeline: '',
    frontmatter: { migrated: true },
    created_at: new Date('2026-01-01T00:00:00.000Z'),
    updated_at: new Date('2026-01-01T00:00:00.000Z'),
  };
}

describe('gbrain/migration', () => {
  let repoPath: string;

  beforeEach(() => {
    repoPath = mkdtempSync(join(tmpdir(), 'gbrain-migration-'));
    rebuildPaths.length = 0;
    nextSyncResult = {
      status: 'synced',
      fromCommit: null,
      toCommit: 'abc123',
      added: 0,
      modified: 0,
      deleted: 0,
      renamed: 0,
      chunksCreated: 0,
      embedded: 0,
      pagesAffected: [],
    };
  });

  afterEach(() => {
    rmSync(repoPath, { recursive: true, force: true });
  });

  test('strictly loads storage config and classifies every canonical tier', () => {
    writeFileSync(join(repoPath, 'gbrain.yml'), `storage:\n  db_tracked:\n    - notes/\n  db_only:\n    - media/\n`);

    const config = migration.loadMigrationStorageConfig(repoPath);

    expect(config).toEqual({ db_tracked: ['notes/'], db_only: ['media/'] });
    expect(migration.classifyMigrationStorageTier('notes/one', config)).toBe('db_tracked');
    expect(migration.classifyMigrationStorageTier('media/two', config)).toBe('db_only');
    expect(migration.classifyMigrationStorageTier('other/three', config)).toBe('unspecified');
  });

  test('rejects missing and conflicting storage configuration', () => {
    expect(() => migration.loadMigrationStorageConfig(repoPath)).toThrow(
      migration.GBrainMigrationStorageConfigError,
    );

    writeFileSync(join(repoPath, 'gbrain.yml'), `storage:\n  db_tracked:\n    - notes/\n  db_only:\n    - notes/\n`);
    expect(() => migration.loadMigrationStorageConfig(repoPath)).toThrow(
      migration.GBrainMigrationStorageConfigError,
    );
  });

  test('rejects empty migration storage config without logging repository paths', () => {
    const warn = spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      writeFileSync(join(repoPath, 'gbrain.yml'), 'name: migration-fixture\n');
      expect(() => migration.loadMigrationStorageConfig(repoPath)).toThrow(
        migration.GBrainMigrationStorageConfigError,
      );
      writeFileSync(join(repoPath, 'gbrain.yml'), 'storage:\n');
      expect(() => migration.loadMigrationStorageConfig(repoPath)).toThrow(
        migration.GBrainMigrationStorageConfigError,
      );
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  test('returns ordered canonical inventory with serializer bytes, tags, and stable digests', async () => {
    writeFileSync(join(repoPath, 'gbrain.yml'), `storage:\n  db_tracked:\n    - notes/\n  db_only:\n    - media/\n`);
    const config = migration.loadMigrationStorageConfig(repoPath);
    const pages = new Map<string, Page>([
      ['alpha:notes/a', makePage('alpha', 'notes/a', 'Alpha note')],
      ['alpha:media/b', makePage('alpha', 'media/b', 'Media note')],
      ['zeta:misc/z', makePage('zeta', 'misc/z', 'Misc note')],
    ]);
    const getPageCalls: Array<{ slug: string; sourceId?: string }> = [];
    const getTagCalls: Array<{ slug: string; sourceId?: string }> = [];
    const engine = {
      listAllPageRefs: async () => [
        { source_id: 'zeta', slug: 'misc/z' },
        { source_id: 'alpha', slug: 'notes/a' },
        { source_id: 'alpha', slug: 'media/b' },
      ],
      getPage: async (slug: string, opts?: { sourceId?: string }) => {
        getPageCalls.push({ slug, sourceId: opts?.sourceId });
        return pages.get(`${opts?.sourceId}:${slug}`) ?? null;
      },
      getTags: async (slug: string, opts?: { sourceId?: string }) => {
        getTagCalls.push({ slug, sourceId: opts?.sourceId });
        return [`tag-${opts?.sourceId}-${slug}`];
      },
    } as unknown as BrainEngine;

    const inventory = await Effect.runPromise(
      migration.inventoryMigrationProjection(config).pipe(
        Effect.provide(makeBrainStorageLayerFromEngine(engine)),
      ),
    );

    expect(inventory.entries.map(({ sourceId, slug, tier }) => ({ sourceId, slug, tier }))).toEqual([
      { sourceId: 'alpha', slug: 'media/b', tier: 'db_only' },
      { sourceId: 'alpha', slug: 'notes/a', tier: 'db_tracked' },
      { sourceId: 'zeta', slug: 'misc/z', tier: 'unspecified' },
    ]);
    expect(getPageCalls).toEqual([
      { sourceId: 'alpha', slug: 'media/b' },
      { sourceId: 'alpha', slug: 'notes/a' },
      { sourceId: 'zeta', slug: 'misc/z' },
    ]);
    expect(getTagCalls).toEqual(getPageCalls);

    const first = inventory.entries[0];
    const markdown = new TextDecoder().decode(first.canonicalMarkdown);
    expect(markdown).toContain('tag-alpha-media/b');
    expect(first.contentDigest).toBe(createHash('sha256').update(first.canonicalMarkdown).digest('hex'));
    expect(inventory.inventoryDigest).toBe(createHash('sha256')
      .update(inventory.entries.map((entry) => `${entry.sourceId}\0${entry.slug}\0${entry.tier}\0${entry.contentDigest}\n`).join(''))
      .digest('hex'));
  });

  test('omits soft-deleted pages through the real PGLite enumeration boundary', async () => {
    const engine = new PGLiteEngine();
    await engine.connect({});
    try {
      await engine.initSchema();
      await engine.putPage('notes/live', {
        type: 'note',
        title: 'Live',
        compiled_truth: 'Retained.',
        frontmatter: {},
      });
      await engine.putPage('notes/deleted', {
        type: 'note',
        title: 'Deleted',
        compiled_truth: 'Removed.',
        frontmatter: {},
      });
      await engine.executeRaw(
        'UPDATE pages SET deleted_at = now() WHERE source_id = $1 AND slug = $2',
        ['default', 'notes/deleted'],
      );

      const inventory = await Effect.runPromise(
        migration.inventoryMigrationProjection({
          db_tracked: ['notes/'],
          db_only: [],
        }).pipe(
          Effect.provide(makeBrainStorageLayerFromEngine(engine)),
        ),
      );

      expect(inventory.entries.map(({ sourceId, slug }) => ({ sourceId, slug }))).toEqual([
        { sourceId: 'default', slug: 'notes/live' },
      ]);
    } finally {
      await engine.disconnect();
    }
  }, 60_000);

  test('confines rebuild to the explicit repo with full projection options and preserves non-success', async () => {
    writeFileSync(join(repoPath, 'gbrain.yml'), `storage:\n  db_tracked:\n    - notes/\n  db_only: []\n`);
    nextSyncResult = { ...nextSyncResult, status: 'partial', reason: 'timeout' };

    const engine = {
      listAllPageRefs: async () => [],
      getPage: async () => null,
      getTags: async () => [],
    } as unknown as BrainEngine;
    const rebuilder = migration.GBrainMigrationRebuilder.of({
      rebuild: (path) => Effect.sync(() => {
        rebuildPaths.push(path);
        return nextSyncResult;
      }),
    });
    const rebuild = await runGatewayTest(
      migration.rebuildMigrationProjection(repoPath).pipe(
        Effect.provide(makeBrainStorageLayerFromEngine(engine)),
        Effect.provideService(migration.GBrainMigrationRebuilder, rebuilder),
      ),
    );

    expect(rebuildPaths).toEqual([repoPath]);
    expect(rebuild.succeeded).toBe(false);
    expect(rebuild.sync).toBe(nextSyncResult);
    expect(rebuild.inventory).toEqual({
      entries: [],
      inventoryDigest: createHash('sha256').digest('hex'),
    });
  });
});
