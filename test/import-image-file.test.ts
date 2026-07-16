// Phase 8 (D1-D3 + cherry-2 + cherry-3 + Sec5 + Eng-1C): importImageFile
// + withImportTransaction shared helper. Verifies the core ingest path on
// PGLite without a real Voyage API key (uses noEmbed=true).
//
// Real-API embedding is exercised in test/e2e/voyage-multimodal.test.ts (gated
// VOYAGE_API_KEY) and the dual-engine parity gate lands in Phase 10.

import { describe, expect, test, beforeAll, afterAll, beforeEach } from 'bun:test';
import { mkdtempSync, writeFileSync, copyFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Effect, Semaphore } from 'effect';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { importImageFile, isImageFilePath, makeGbrainImportLayerFromEngine, SUPPORTED_IMAGE_EXTS } from '../src/core/import-file.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { runGatewayTest } from './helpers/ai-gateway.ts';

let engine: PGLiteEngine;
let tmpDir: string;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  tmpDir = mkdtempSync(join(tmpdir(), 'gbrain-img-test-'));
});

afterAll(async () => {
  await engine.disconnect();
});

beforeEach(async () => {
  await resetPgliteState(engine);
});

describe('isImageFilePath / SUPPORTED_IMAGE_EXTS', () => {
  test('recognizes all supported extensions', () => {
    for (const ext of SUPPORTED_IMAGE_EXTS) {
      expect(isImageFilePath(`some/path/foo${ext}`)).toBe(true);
      expect(isImageFilePath(`some/path/FOO${ext.toUpperCase()}`)).toBe(true);
    }
  });

  test('rejects non-image extensions', () => {
    expect(isImageFilePath('readme.md')).toBe(false);
    expect(isImageFilePath('script.ts')).toBe(false);
    expect(isImageFilePath('image_no_ext')).toBe(false);
  });
});

describe('Effect semaphore (Eng-1C)', () => {
  test('bounds work to the configured concurrency', async () => {
    const limiter = Semaphore.makeUnsafe(2);
    const order: string[] = [];
    const run = (name: string, milliseconds: number) =>
      Semaphore.withPermits(limiter, 1)(
        Effect.sync(() => order.push(`${name}-start`)).pipe(
          Effect.andThen(Effect.sleep(`${milliseconds} millis`)),
          Effect.andThen(Effect.sync(() => order.push(`${name}-end`))),
        ),
      );

    await Effect.runPromise(Effect.forEach(
      [['A', 20], ['B', 20], ['C', 5], ['D', 5]] as const,
      ([name, milliseconds]) => run(name, milliseconds),
      { concurrency: 'unbounded', discard: true },
    ));

    expect(order.indexOf('A-start')).toBeLessThan(order.indexOf('C-start'));
    expect(order.indexOf('B-start')).toBeLessThan(order.indexOf('C-start'));
    expect(order.filter((entry) => entry.endsWith('-end'))).toHaveLength(4);
  });

  test('releases the permit after a failure', async () => {
    const limiter = Semaphore.makeUnsafe(1);
    const rejected = Semaphore.withPermits(limiter, 1)(Effect.fail(new Error('boom')));
    await expect(Effect.runPromise(rejected)).rejects.toThrow('boom');

    const ok = await Effect.runPromise(
      Semaphore.withPermits(limiter, 1)(Effect.succeed('ok')),
    );
    expect(ok).toBe('ok');
  });
});

describe('importImageFile happy path (noEmbed)', () => {
  test('imports a PNG fixture, creates a single image chunk + files row', async () => {
    // Copy the tiny.avif fixture as a stand-in for a generic image; the test
    // runs noEmbed:true so no decode/voyage call fires. Rename to .png so the
    // dispatcher routes correctly without needing actual decode.
    const target = join(tmpDir, 'photo.png');
    copyFileSync('test/fixtures/images/tiny.avif', target);

    const result = await runGatewayTest(importImageFile(target, 'originals/photos/photo.png', { noEmbed: true }).pipe(Effect.provide(makeGbrainImportLayerFromEngine(engine))));
    expect(result.status).toBe('imported');
    expect(result.chunks).toBe(1);

    const page = await engine.getPage('originals/photos/photo.png');
    expect(page).not.toBeNull();
    expect(page!.type).toBe('image');
    expect((page!.frontmatter as Record<string, unknown>).mime_type).toBe('image/png');

    const file = await engine.getFile('default', 'originals/photos/photo.png');
    expect(file).not.toBeNull();
    expect(file!.filename).toBe('photo.png');
    expect(file!.mime_type).toBe('image/png');
    expect(file!.page_id).toBe(page!.id);

    const chunks = await engine.getChunks('originals/photos/photo.png');
    expect(chunks.length).toBe(1);
    expect((chunks[0] as { chunk_source: string }).chunk_source).toBe('image_asset');
    // chunk_text falls back to filename when OCR is off (default).
    expect(chunks[0].chunk_text).toBe('photo.png');
  });

  test('idempotent on content_hash: re-import same bytes returns skipped', async () => {
    const target = join(tmpDir, 'photo2.png');
    writeFileSync(target, Buffer.from('fake-png-bytes-stable'));

    const r1 = await runGatewayTest(importImageFile(target, 'photos/photo2.png', { noEmbed: true }).pipe(Effect.provide(makeGbrainImportLayerFromEngine(engine))));
    expect(r1.status).toBe('imported');
    const r2 = await runGatewayTest(importImageFile(target, 'photos/photo2.png', { noEmbed: true }).pipe(Effect.provide(makeGbrainImportLayerFromEngine(engine))));
    expect(r2.status).toBe('skipped');
  });

  test('refuses oversized files (>20MB)', async () => {
    const target = join(tmpDir, 'huge.png');
    // Write a 21MB file. Buffer.alloc is fast.
    writeFileSync(target, Buffer.alloc(21 * 1024 * 1024));
    const result = await runGatewayTest(importImageFile(target, 'photos/huge.png', { noEmbed: true }).pipe(Effect.provide(makeGbrainImportLayerFromEngine(engine))));
    expect(result.status).toBe('skipped');
    expect(result.error).toMatch(/Image too large/);
  });
});
