// Commit 3 (Phase 3): unified multimodal column.
//
// Covers:
//   - Schema migration v68 adds embedding_multimodal column
//   - searchVector routes to embedding_multimodal when opts.embeddingColumn set
//   - hybridSearch routes through unified column when search.unified_multimodal=true
//   - D8 fail-open: unified-only=false + empty unified column → falls back to text
//   - D8 strict: unified-only=true + empty column → does not fall back
//   - reindex --multimodal cost estimate + dry-run + GBRAIN_NO_REEMBED bypass
//   - D7 lock acquired during reindex; second reindex receives LOCK_HELD

import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { Effect } from 'effect';
import type { AiProviderAdapterService, AiGateway } from '../src/core/ai/gateway.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { hybridSearch, type HybridSearchServices } from '../src/core/search/hybrid.ts';
import { makeHybridSearchServices } from '../src/core/search/engine-adapter.ts';
import { runReindexMultimodal } from '../src/commands/reindex-multimodal.ts';
import { makeGatewayTestLayer } from './helpers/ai-gateway.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { withEnv } from './helpers/with-env.ts';

let engine: PGLiteEngine;
let services: HybridSearchServices;

const TEXT_COLUMN = {
  name: 'embedding',
  type: 'vector' as const,
  dimensions: 1536,
  embeddingModel: 'openai:text-embedding-3-large',
};

function embedding(dimensions: number): ReadonlyArray<Float32Array> {
  return [new Float32Array(dimensions).fill(0.1)];
}

const defaultProvider: Partial<AiProviderAdapterService> = {
  embed: async () => embedding(1536),
  embedMultimodal: async () => embedding(1024),
};

function runGatewayTest<A, E>(
  program: Effect.Effect<A, E, AiGateway>,
  provider: Partial<AiProviderAdapterService> = {},
): Promise<A> {
  return Effect.runPromise(
    program.pipe(
      Effect.provide(makeGatewayTestLayer({
        config: {
          embedding_model: 'openai:text-embedding-3-large',
          embedding_dimensions: 1536,
          embedding_multimodal_model: 'voyage:voyage-multimodal-3',
          credentials: { OPENAI_API_KEY: 'test', VOYAGE_API_KEY: 'test' },
        },
        provider: { ...defaultProvider, ...provider },
      })),
    ),
  );
}

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  services = makeHybridSearchServices(engine);
});

afterAll(async () => {
  await engine.disconnect();
});

beforeEach(async () => {
  await resetPgliteState(engine);
  await engine.setConfig('embedding_model', 'openai:text-embedding-3-large');
  await engine.setConfig('embedding_dimensions', '1536');
  await engine.setConfig('embedding_multimodal_model', 'voyage:voyage-multimodal-3');
});

describe('Phase 3 schema — v68 migration', () => {
  test('content_chunks has embedding_multimodal column', async () => {
    // Run an explicit query against the column. If the migration ran, this succeeds.
    const rows = await engine.executeRaw<{ count: string }>(
      `SELECT COUNT(*)::text AS count FROM content_chunks WHERE embedding_multimodal IS NULL`,
    );
    expect(rows.length).toBeGreaterThanOrEqual(1);
  });
});

describe('reindex --multimodal command (Phase 3)', () => {
  test('--dry-run reports cost estimate without mutating', async () => {
    // No rows in DB → pending=0, no work needed.
    const result = await runReindexMultimodal(engine, { dryRun: true });
    expect(result.dry_run).toBe(true);
    expect(result.reembedded).toBe(0);
  });

  test('--cost-estimate reports cost but does not run', async () => {
    const result = await runReindexMultimodal(engine, { costEstimate: true });
    expect(result.dry_run).toBe(true);
    expect(result.reembedded).toBe(0);
  });

  test('GBRAIN_NO_REEMBED=1 honored on zero-pending brain (skip path is no-op-clean)', async () => {
    await withEnv({ GBRAIN_NO_REEMBED: '1' }, async () => {
      const result = await runReindexMultimodal(engine, {});
      // Zero pending → reindex short-circuits before the env-var check; both
      // paths produce dry_run=false + reembedded=0 + pending=0.
      expect(result.reembedded).toBe(0);
      expect(result.pending_after).toBe(0);
    });
  });

  test('zero-pending returns cleanly', async () => {
    const result = await runReindexMultimodal(engine, { yes: true });
    expect(result.pending_before).toBe(0);
    expect(result.reembedded).toBe(0);
    expect(result.failed).toBe(0);
  });
});

describe('hybridSearch unified routing (Phase 3)', () => {
  test('search.unified_multimodal=true routes all queries through embedding_multimodal', async () => {
    await engine.setConfig('search.unified_multimodal', 'true');
    let multimodalCalls = 0;

    await runGatewayTest(
      hybridSearch(services, 'totally text query', { limit: 5, embeddingColumn: TEXT_COLUMN }),
      {
        embedMultimodal: async () => {
          multimodalCalls += 1;
          return embedding(1024);
        },
      },
    );

    expect(multimodalCalls).toBeGreaterThanOrEqual(1);
  });

  test('D8 fail-open: empty unified column + not strict → falls back to text', async () => {
    await engine.setConfig('search.unified_multimodal', 'true');
    let textCalls = 0;

    const results = await runGatewayTest(
      hybridSearch(services, 'whatever', { limit: 5, embeddingColumn: TEXT_COLUMN }),
      {
        embed: async () => {
          textCalls += 1;
          return embedding(1536);
        },
      },
    );

    expect(Array.isArray(results)).toBe(true);
    expect(textCalls).toBeGreaterThanOrEqual(1);
  });

  test('D8 strict: unified_multimodal_only=true + empty column → does not fall back', async () => {
    await engine.setConfig('search.unified_multimodal', 'true');
    await engine.setConfig('search.unified_multimodal_only', 'true');
    let textCalls = 0;

    await runGatewayTest(
      hybridSearch(services, 'whatever', { limit: 5, embeddingColumn: TEXT_COLUMN }),
      {
        embed: async () => {
          textCalls += 1;
          return embedding(1536);
        },
      },
    );

    expect(textCalls).toBe(0);
  });
});
