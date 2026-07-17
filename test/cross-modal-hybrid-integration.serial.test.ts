// Phase 1 integration test — hybridSearch cross-modal routing.
//
// Uses real PGLite + stubbed gateway fetch. Verifies the routing decisions
// from query-intent through hybrid.ts to engine.searchVector with the
// correct embeddingColumn.

import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { Effect } from 'effect';
import type { AiProviderAdapterService } from '../src/core/ai/gateway.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { hybridSearch, type HybridSearchOpts, type HybridSearchServices } from '../src/core/search/hybrid.ts';
import { makeHybridSearchServices } from '../src/core/search/engine-adapter.ts';
import {
  makeGatewayTestLayer,
  type GatewayTestConfig,
} from './helpers/ai-gateway.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';

let engine: PGLiteEngine;
let services: HybridSearchServices;

const BOTH_GATEWAY_CONFIG = {
  embedding_model: 'openai:text-embedding-3-large',
  embedding_dimensions: 1280,
  embedding_multimodal_model: 'voyage:voyage-multimodal-3',
  credentials: {
    OPENAI_API_KEY: 'test-key',
    VOYAGE_API_KEY: 'voyage-test-key',
  },
} satisfies GatewayTestConfig;

const TEXT_GATEWAY_CONFIG = {
  embedding_model: 'openai:text-embedding-3-large',
  embedding_dimensions: 1280,
  credentials: { OPENAI_API_KEY: 'test-key' },
} satisfies GatewayTestConfig;

const TEXT_COLUMN = {
  name: 'embedding',
  type: 'vector' as const,
  dimensions: 1280,
  embeddingModel: 'openai:text-embedding-3-large',
};

function embedding(dimensions: number, value = 0.1): ReadonlyArray<Float32Array> {
  return [new Float32Array(dimensions).fill(value)];
}

const defaultProvider: Partial<AiProviderAdapterService> = {
  embed: async () => embedding(1280),
  embedMultimodal: async () => embedding(1024),
};

async function runHybrid(
  query: string,
  options: HybridSearchOpts,
  config: GatewayTestConfig = BOTH_GATEWAY_CONFIG,
  provider: Partial<AiProviderAdapterService> = {},
) {
  if (config.embedding_multimodal_model) {
    await engine.setConfig('embedding_multimodal_model', config.embedding_multimodal_model);
  }
  return Effect.runPromise(
    hybridSearch(services, query, { ...options, embeddingColumn: TEXT_COLUMN }).pipe(
      Effect.provide(makeGatewayTestLayer({
        config,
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
  await engine.setConfig('embedding_dimensions', '1280');
});


describe('hybridSearch cross-modal routing (Phase 1 integration)', () => {
  test("explicit crossModal: 'image' calls the multimodal transport, not text", async () => {
    let textCalls = 0;
    let multimodalCalls = 0;

    const results = await runHybrid(
      'hackathon stuff',
      { crossModal: 'image', limit: 5 },
      BOTH_GATEWAY_CONFIG,
      {
        embed: async () => {
          textCalls += 1;
          return embedding(1280);
        },
        embedMultimodal: async () => {
          multimodalCalls += 1;
          return embedding(1024, 0.5);
        },
      },
    );

    expect(Array.isArray(results)).toBe(true);
    expect(multimodalCalls).toBeGreaterThanOrEqual(1);
    expect(textCalls).toBe(0);
  });

  test('explicit crossModal: "image" threads inputType=query to the multimodal transport (D22-2)', async () => {
    let observedInputType: 'document' | 'query' | undefined;

    await runHybrid(
      'any text',
      { crossModal: 'image', limit: 5 },
      BOTH_GATEWAY_CONFIG,
      {
        embedMultimodal: async (_config, _inputs, options) => {
          observedInputType = options?.inputType;
          return embedding(1024, 0.5);
        },
      },
    );

    expect(observedInputType).toBe('query');
  });

  test('default crossModal=text query does not call the multimodal transport', async () => {
    let multimodalCalls = 0;

    await runHybrid(
      'what is founder mode',
      { limit: 5 },
      BOTH_GATEWAY_CONFIG,
      {
        embedMultimodal: async () => {
          multimodalCalls += 1;
          return embedding(1024);
        },
      },
    );

    expect(multimodalCalls).toBe(0);
  });

  test("'auto' literal normalizes to undefined (D22-1) — text query still routes text", async () => {
    let multimodalCalls = 0;

    await runHybrid(
      'what is founder mode',
      { crossModal: 'auto', limit: 5 },
      BOTH_GATEWAY_CONFIG,
      {
        embedMultimodal: async () => {
          multimodalCalls += 1;
          return embedding(1024);
        },
      },
    );

    expect(multimodalCalls).toBe(0);
  });

  test('"show me photos from the hackathon" auto-detects to image routing', async () => {
    let multimodalCalls = 0;

    await runHybrid(
      'show me photos from the hackathon',
      { limit: 5 },
      BOTH_GATEWAY_CONFIG,
      {
        embedMultimodal: async () => {
          multimodalCalls += 1;
          return embedding(1024, 0.3);
        },
      },
    );

    expect(multimodalCalls).toBeGreaterThanOrEqual(1);
  });

  test("'both' mode calls both transports", async () => {
    let textCalls = 0;
    let multimodalCalls = 0;

    await runHybrid(
      'anything',
      { crossModal: 'both', limit: 5 },
      BOTH_GATEWAY_CONFIG,
      {
        embed: async () => {
          textCalls += 1;
          return embedding(1280);
        },
        embedMultimodal: async () => {
          multimodalCalls += 1;
          return embedding(1024, 0.3);
        },
      },
    );

    expect(textCalls).toBeGreaterThanOrEqual(1);
    expect(multimodalCalls).toBeGreaterThanOrEqual(1);
  });

  test('fail-open: multimodal unconfigured → image-intent query falls back to text', async () => {
    let textCalls = 0;
    let multimodalCalls = 0;

    const results = await runHybrid(
      'show me photos',
      { crossModal: 'image', limit: 5 },
      TEXT_GATEWAY_CONFIG,
      {
        embed: async () => {
          textCalls += 1;
          return embedding(1280);
        },
        embedMultimodal: async () => {
          multimodalCalls += 1;
          return embedding(1024);
        },
      },
    );

    expect(Array.isArray(results)).toBe(true);
    expect(textCalls).toBeGreaterThanOrEqual(1);
    expect(multimodalCalls).toBe(0);
  });
});
