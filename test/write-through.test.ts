/**
 * Shared write-through helper tests (src/core/write-through.ts).
 *
 * Covers the skip/error branches and the atomic-write guarantee. The helper is
 * the canonical disk sink shared by `put_page` and `gbrain brainstorm/lsd
 * --save`, extracted from the v0.38 put_page write-through and upgraded to write
 * atomically (.tmp + rename).
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { writePageThrough, type WriteThroughResult } from '../src/core/write-through.ts';
import { importFromContent, makeGbrainImportLayerFromEngine } from '../src/core/import-file.ts';
import { serializePageToMarkdown } from '../src/core/markdown.ts';
import type { BrainEngine, TransactionOptions } from '../src/core/engine.ts';
import { runGatewayTest } from './helpers/ai-gateway.ts';
import { Effect } from 'effect';

let engine: PGLiteEngine;
let tmpRoot: string;
let brainDir: string;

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
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gbrain-wt-helper-'));
  brainDir = path.join(tmpRoot, 'brain');
  fs.mkdirSync(brainDir, { recursive: true });
});

afterEach(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

async function seedPage(slug: string): Promise<void> {
  await runGatewayTest(importFromContent(slug, `---\ntitle: T\ntype: note\n---\n\n# Body ${slug}\n`, {
    noEmbed: true,
    sourceId: 'default',
    sourcePath: `${slug}.md`,
  }).pipe(Effect.provide(makeGbrainImportLayerFromEngine(engine))));
}

function walkFiles(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else out.push(p);
    }
  };
  walk(dir);
  return out;
}

describe('writePageThrough', () => {
  test('writes the file rendered from the saved row; no .tmp leftover', async () => {
    await engine.setConfig('sync.repo_path', brainDir);
    const slug = 'wiki/ideas/2026-01-01-lsd-foo-abc123';
    await seedPage(slug);

    const res = await writePageThrough(engine, slug, { sourceId: 'default' });

    const expectedPath = path.join(brainDir, `${slug}.md`);
    expect(fs.existsSync(expectedPath)).toBe(true);
    const canonicalBytes = fs.readFileSync(expectedPath);
    expect(res).toEqual({
      written: true,
      canonicalRelativePath: `${slug}.md`,
      contentDigest: createHash('sha256').update(canonicalBytes).digest('hex'),
    });

    // Content is the canonical serialization of the saved row (the file is
    // rendered FROM the row, so the sinks can't diverge).
    const page = await engine.getPage(slug, { sourceId: 'default' });
    const tags = await engine.getTags(slug, { sourceId: 'default' });
    const expected = serializePageToMarkdown(page!, tags);
    expect(canonicalBytes.toString('utf8')).toBe(expected);

    // Atomic write left no temp sibling.
    const dir = path.dirname(expectedPath);
    expect(fs.readdirSync(dir).some((f) => f.includes('.tmp.'))).toBe(false);
  });

  test('no sync.repo_path → skipped no_repo_configured', async () => {
    await engine.setConfig('sync.repo_path', '');
    const slug = 'wiki/ideas/x-1';
    await seedPage(slug);
    const res = await writePageThrough(engine, slug);
    expect(res).toEqual({ written: false, skipped: 'no_repo_configured' });
  });

  test('sync.repo_path is a file, not a directory → skipped repo_not_found', async () => {
    const fileAsRepo = path.join(tmpRoot, 'not-a-dir');
    fs.writeFileSync(fileAsRepo, 'x');
    await engine.setConfig('sync.repo_path', fileAsRepo);
    const slug = 'wiki/ideas/x-2';
    await seedPage(slug);
    const res = await writePageThrough(engine, slug);
    expect(res).toEqual({ written: false, skipped: 'repo_not_found' });
  });

  test('row missing → skipped page_not_found_after_write', async () => {
    await engine.setConfig('sync.repo_path', brainDir);
    const res = await writePageThrough(engine, 'wiki/ideas/does-not-exist');
    expect(res).toEqual({ written: false, skipped: 'page_not_found_after_write' });
  });

  test('[REGRESSION #2018] default page (null local_path) in a multi-source brain → skipped, no leak into a sibling source repo', async () => {
    // A sibling federated source with its OWN working tree.
    const siblingDir = path.join(tmpRoot, 'housefax');
    fs.mkdirSync(siblingDir, { recursive: true });
    await engine.executeRaw(
      `INSERT INTO sources (id, name, local_path, config) VALUES ('housefax', 'Housefax', $1, '{}'::jsonb)`,
      [siblingDir],
    );
    // The leak trigger: global sync.repo_path points at the sibling's tree
    // while the default source (re-seeded by resetPgliteState) has no
    // local_path of its own.
    await engine.setConfig('sync.repo_path', siblingDir);

    const slug = 'internal/cross-cutting-note';
    await seedPage(slug); // sourceId 'default'

    const res = await writePageThrough(engine, slug, { sourceId: 'default' });

    expect(res).toEqual({ written: false, skipped: 'source_repo_belongs_to_other_source' });
    // The sibling source's repo stays clean — the whole point of #2018.
    expect(walkFiles(siblingDir).some((f) => f.endsWith('.md'))).toBe(false);
  });

  test('[#2018] page assigned to a source with its own local_path writes to that tree root, not the global path', async () => {
    const alphaDir = path.join(tmpRoot, 'alpha-repo');
    fs.mkdirSync(alphaDir, { recursive: true });
    const globalDir = path.join(tmpRoot, 'global-repo');
    fs.mkdirSync(globalDir, { recursive: true });
    await engine.executeRaw(
      `INSERT INTO sources (id, name, local_path, config) VALUES ('alpha', 'Alpha', $1, '{}'::jsonb)`,
      [alphaDir],
    );
    // Must NOT be used — the assigned source has its own tree.
    await engine.setConfig('sync.repo_path', globalDir);

    const slug = 'notes/alpha-thing';
    await runGatewayTest(importFromContent(slug, `---\ntitle: T\ntype: note\n---\n\n# Body\n`, {
      noEmbed: true,
      sourceId: 'alpha',
      sourcePath: `${slug}.md`,
    }).pipe(Effect.provide(makeGbrainImportLayerFromEngine(engine))));

    const res = await writePageThrough(engine, slug, { sourceId: 'alpha' });
    const expectedPath = path.join(alphaDir, `${slug}.md`);
    expect(fs.existsSync(expectedPath)).toBe(true);
    const canonicalBytes = fs.readFileSync(expectedPath);
    expect(res).toEqual({
      written: true,
      canonicalRelativePath: `${slug}.md`,
      contentDigest: createHash('sha256').update(canonicalBytes).digest('hex'),
    });
    // The global repo path is untouched.
    expect(walkFiles(globalDir).some((f) => f.endsWith('.md'))).toBe(false);
  });

  test('[REGRESSION] mkdir ENOTDIR (parent is a file) → error, no partial .md, no .tmp', async () => {
    await engine.setConfig('sync.repo_path', brainDir);
    // Block the `wiki/` directory by putting a FILE named "wiki" under the repo,
    // so `mkdir -p <repo>/wiki/ideas` throws ENOTDIR deterministically.
    fs.writeFileSync(path.join(brainDir, 'wiki'), 'blocker');
    const slug = 'wiki/ideas/blocked-1';
    await seedPage(slug);

    const res = await writePageThrough(engine, slug, { sourceId: 'default' });

    expect(res.written).toBe(false);
    expect(typeof res.error).toBe('string');
    const files = walkFiles(brainDir);
    expect(files.some((f) => f.endsWith('.md'))).toBe(false);
    expect(files.some((f) => f.includes('.tmp.'))).toBe(false);
  });
  test('publishes its snapshot receipt before a staged page mutation can become canonical', async () => {
    await engine.setConfig('sync.repo_path', brainDir);
    const slug = 'wiki/ideas/same-slug-current-row';
    await seedPage(slug);

    const originalGetPage = engine.getPage;
    const snapshotRead = Promise.withResolvers<void>();
    const releaseSnapshot = Promise.withResolvers<void>();
    const mutationStaged = Promise.withResolvers<void>();
    const releaseMutation = Promise.withResolvers<void>();
    let snapshotPaused = false;
    let mutationCompleted = false;
    engine.getPage = async function (requestedSlug, options) {
      const page = await originalGetPage.call(this, requestedSlug, options);
      if (!snapshotPaused && requestedSlug === slug) {
        snapshotPaused = true;
        snapshotRead.resolve();
        await releaseSnapshot.promise;
      }
      return page;
    };

    let snapshotReceipt: WriteThroughResult | undefined;
    let currentReceipt: WriteThroughResult | undefined;
    let mutation: Promise<void> | undefined;
    try {
      const snapshotWrite = writePageThrough(engine, slug, { sourceId: 'default' });
      await snapshotRead.promise;

      mutation = (async () => {
        mutationStaged.resolve();
        await releaseMutation.promise;
        await runGatewayTest(importFromContent(slug, '---\ntitle: Newer saved row\ntype: note\n---\n\nThe newer row must become canonical after the snapshot receipt.\n', {
          noEmbed: true,
          sourceId: 'default',
          sourcePath: `${slug}.md`,
        }).pipe(Effect.provide(makeGbrainImportLayerFromEngine(engine))));
        mutationCompleted = true;
      })();
      await mutationStaged.promise;
      expect(mutationCompleted).toBe(false);

      releaseSnapshot.resolve();
      snapshotReceipt = await snapshotWrite;
      expect(mutationCompleted).toBe(false);
      if (!snapshotReceipt.written) {
        throw new Error('snapshot writer must produce a receipt before the staged mutation');
      }
      const snapshotBytes = fs.readFileSync(path.join(brainDir, `${slug}.md`));
      expect(snapshotReceipt).toEqual({
        written: true,
        canonicalRelativePath: `${slug}.md`,
        contentDigest: createHash('sha256').update(snapshotBytes).digest('hex'),
      });

      releaseMutation.resolve();
      await mutation;
      currentReceipt = await writePageThrough(engine, slug, { sourceId: 'default' });
    } finally {
      releaseSnapshot.resolve();
      releaseMutation.resolve();
      engine.getPage = originalGetPage;
      await mutation;
    }

    if (!currentReceipt?.written) {
      throw new Error('post-mutation writer must produce the current canonical receipt');
    }
    const currentPage = await engine.getPage(slug, { sourceId: 'default' });
    if (!currentPage) throw new Error('newer page row was not persisted');
    expect(currentPage.compiled_truth).toBe(
      'The newer row must become canonical after the snapshot receipt.',
    );
    const currentMarkdown = serializePageToMarkdown(
      currentPage,
      await engine.getTags(slug, { sourceId: 'default' }),
    );
    const currentBytes = fs.readFileSync(path.join(brainDir, `${slug}.md`));
    expect(currentBytes.toString('utf8')).toBe(currentMarkdown);
    expect(currentReceipt).toEqual({
      written: true,
      canonicalRelativePath: `${slug}.md`,
      contentDigest: createHash('sha256').update(currentBytes).digest('hex'),
    });
  });

  test('renders each page-and-tag revision through a repeatable-read transaction snapshot', async () => {
    await engine.setConfig('sync.repo_path', brainDir);
    const slug = 'wiki/ideas/transactional-page-tag-revision';
    await seedPage(slug);

    const originalTransaction = engine.transaction;
    const originalGetPage = engine.getPage;
    const originalGetTags = engine.getTags;
    let activeSnapshotReads = 0;
    engine.transaction = async function <T>(
      fn: (tx: BrainEngine) => Promise<T>,
      options?: TransactionOptions,
    ): Promise<T> {
      if (
        options?.isolation !== 'repeatable_read' ||
        options.readOnly !== true
      ) {
        throw new Error('write-through page-and-tag reads require a repeatable-read read-only snapshot');
      }
      return originalTransaction.call(this, async (tx) => {
        activeSnapshotReads += 1;
        try {
          return await fn(tx);
        } finally {
          activeSnapshotReads -= 1;
        }
      }, options) as Promise<T>;
    };
    engine.getPage = async function (requestedSlug, options) {
      if (requestedSlug === slug && activeSnapshotReads === 0) {
        throw new Error('page read escaped its snapshot revision');
      }
      return originalGetPage.call(this, requestedSlug, options);
    };
    engine.getTags = async function (requestedSlug, options) {
      if (requestedSlug === slug && activeSnapshotReads === 0) {
        throw new Error('tag read escaped its snapshot revision');
      }
      return originalGetTags.call(this, requestedSlug, options);
    };

    let receipt: WriteThroughResult;
    try {
      receipt = await writePageThrough(engine, slug, { sourceId: 'default' });
    } finally {
      engine.transaction = originalTransaction;
      engine.getPage = originalGetPage;
      engine.getTags = originalGetTags;
    }

    expect(receipt.written).toBe(true);
    expect(receipt.canonicalRelativePath).toBe(`${slug}.md`);
    const canonicalBytes = fs.readFileSync(path.join(brainDir, `${slug}.md`));
    expect(receipt.contentDigest).toBe(
      createHash('sha256').update(canonicalBytes).digest('hex'),
    );
  });

});
