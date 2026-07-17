// v0.28.11 (PR #719, D5): DB-derived multimodal configuration reaches the
// command-scoped AI gateway layer without mutating process-global gateway state.

import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { Effect, Layer, Redacted } from 'effect';

import { AiGateway, makeAiGatewayLayer } from '../src/core/ai/gateway.ts';
import { buildGatewayConfig } from '../src/core/ai/build-gateway-config.ts';
import { loadConfigWithEngine, type GBrainConfig } from '../src/core/config.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import type { AIGatewayConfig } from '../src/core/ai/types.ts';
import { makeGatewayTestDependencies } from './helpers/ai-gateway.ts';

let engine: PGLiteEngine;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
});

afterAll(async () => {
  await engine.disconnect();
});

beforeEach(async () => {
  // Empty strings are treated as undefined by loadConfigWithEngine, so this
  // removes DB-plane state without creating a second gateway lifecycle.
  await engine.setConfig('embedding_multimodal_model', '');
});

async function inspectCommandGateway(config: AIGatewayConfig): Promise<{
  readonly embeddingModel: string;
  readonly providerConfig: AIGatewayConfig | undefined;
}> {
  let providerConfig: AIGatewayConfig | undefined;
  const credentials = {
    ...Redacted.value(config.credentials),
    OPENAI_API_KEY: 'test-openai-key',
    VOYAGE_API_KEY: 'test-voyage-key',
  };
  const layer = makeAiGatewayLayer({
    ...config,
    credentials: Redacted.make(credentials),
  }).pipe(
    Layer.provide(makeGatewayTestDependencies({
      provider: {
        embedMultimodal: async (received, inputs) => {
          providerConfig = received;
          return inputs.map(() => new Float32Array(1024));
        },
      },
    })),
  );

  const embeddingModel = await Effect.runPromise(
    Effect.gen(function*() {
      const gateway = yield* AiGateway;
      const model = yield* gateway.getEmbeddingModel();
      if (config.embedding_multimodal_model !== undefined) {
        yield* gateway.embedMultimodal([{ kind: 'text', text: 'probe' }]);
      }
      return model;
    }).pipe(Effect.provide(layer)),
  );

  return { embeddingModel, providerConfig };
}

describe('command gateway — embedding_multimodal_model DB plumbing', () => {
  test('DB-set multimodal model reaches a freshly constructed gateway layer', async () => {
    await engine.setConfig('embedding_multimodal_model', 'voyage:voyage-multimodal-3');

    const baseConfig: GBrainConfig = {
      engine: 'pglite',
      embedding_model: 'openai:text-embedding-3-large',
      embedding_dimensions: 1536,
    };

    const merged = await loadConfigWithEngine(engine, baseConfig);
    expect(merged).not.toBeNull();

    const observed = await inspectCommandGateway(buildGatewayConfig(merged!));
    expect(observed.embeddingModel).toBe('openai:text-embedding-3-large');
    expect(observed.providerConfig?.embedding_multimodal_model).toBe(
      'voyage:voyage-multimodal-3',
    );
  });

  test('file value wins over the DB value in the gateway layer', async () => {
    await engine.setConfig('embedding_multimodal_model', 'voyage:voyage-3-large');

    const baseConfig: GBrainConfig = {
      engine: 'pglite',
      embedding_model: 'openai:text-embedding-3-large',
      embedding_dimensions: 1536,
      embedding_multimodal_model: 'voyage:voyage-multimodal-3',
    };

    const merged = await loadConfigWithEngine(engine, baseConfig);
    const observed = await inspectCommandGateway(buildGatewayConfig(merged!));
    expect(observed.providerConfig?.embedding_multimodal_model).toBe(
      'voyage:voyage-multimodal-3',
    );
  });

  test('missing DB value leaves the command gateway model unchanged', async () => {
    const baseConfig: GBrainConfig = {
      engine: 'pglite',
      embedding_model: 'openai:text-embedding-3-large',
      embedding_dimensions: 1536,
    };

    const merged = await loadConfigWithEngine(engine, baseConfig);
    const gatewayConfig = buildGatewayConfig(merged!);
    const observed = await inspectCommandGateway(gatewayConfig);

    expect(observed.embeddingModel).toBe('openai:text-embedding-3-large');
    expect(gatewayConfig.embedding_multimodal_model).toBeUndefined();
    expect(observed.providerConfig).toBeUndefined();
  });
});
