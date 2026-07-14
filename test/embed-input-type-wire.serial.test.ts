import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';

import { AiGateway } from '../src/core/ai/gateway.ts';
import type { GatewayTestConfig } from './helpers/ai-gateway.ts';
import { makeGatewaySdkTestLayer } from './helpers/ai-gateway.ts';

type FetchHandler = (url: string, init: RequestInit) => Promise<Response>;
let fetchHandler: FetchHandler | undefined;
const originalFetch = globalThis.fetch;

beforeEach(() => {
  fetchHandler = undefined;
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    if (!fetchHandler) throw new Error('fetch called without an explicit test boundary handler');
    return fetchHandler(typeof url === 'string' ? url : url.toString(), init ?? {});
  }) as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
});

function runEmbedding(config: GatewayTestConfig, query: boolean, value: string): Promise<ReadonlyArray<Float32Array> | Float32Array> {
  return Effect.runPromise(Effect.gen(function*() {
    const gateway = yield* AiGateway;
    return query ? yield* gateway.embedQuery(value) : yield* gateway.embed([value]);
  }).pipe(Effect.provide(makeGatewaySdkTestLayer(config))));
}

function openAIShapedResponse(dims: number, count: number): Response {
  const embedding = Array.from({ length: dims }, () => 0.1);
  return new Response(JSON.stringify({
    data: Array.from({ length: count }, (_, index) => ({ object: 'embedding', index, embedding })),
    usage: { prompt_tokens: 3, total_tokens: 3 },
  }), { status: 200, headers: { 'Content-Type': 'application/json' } });
}

function zeroEntropyShapedResponse(dims: number, count: number): Response {
  const embedding = Array.from({ length: dims }, () => 0.1);
  return new Response(JSON.stringify({
    results: Array.from({ length: count }, () => ({ embedding })),
    usage: { total_bytes: 12, total_tokens: 3 },
  }), { status: 200, headers: { 'Content-Type': 'application/json' } });
}

function voyageShapedResponse(dims: number, count: number): Response {
  const embedding = Buffer.from(new Float32Array(dims).fill(0.1).buffer).toString('base64');
  return new Response(JSON.stringify({
    data: Array.from({ length: count }, (_, index) => ({ object: 'embedding', index, embedding })),
    usage: { total_tokens: 3 },
  }), { status: 200, headers: { 'Content-Type': 'application/json' } });
}

const zeroEntropy: GatewayTestConfig = {
  embedding_model: 'zeroentropyai:zembed-1',
  embedding_dimensions: 1280,
  credentials: { ZEROENTROPY_API_KEY: 'test-key' },
};

describe('embedding input_type wire boundary', () => {
  test('ZeroEntropy query and document calls preserve their distinct wire input types', async () => {
    const inputTypes: string[] = [];
    fetchHandler = async (url, init) => {
      expect(url).toContain('/models/embed');
      inputTypes.push(JSON.parse(init.body as string).input_type);
      return zeroEntropyShapedResponse(1280, 1);
    };
    await runEmbedding(zeroEntropy, true, 'what does foo do?');
    await runEmbedding(zeroEntropy, false, 'document body');
    expect(inputTypes).toEqual(['query', 'document']);
  });

  test('llama-server forwards query input_type for an asymmetric model', async () => {
    let body: Record<string, unknown> | undefined;
    fetchHandler = async (url, init) => {
      expect(url).toContain('/embeddings');
      body = JSON.parse(init.body as string);
      return openAIShapedResponse(1280, 1);
    };
    await runEmbedding({ embedding_model: 'llama-server:zembed-1', embedding_dimensions: 1280, credentials: {} }, true, 'query');
    expect(body?.input_type).toBe('query');
  });

  test('llama-server forwards query input_type for arbitrary local models', async () => {
    let body: Record<string, unknown> | undefined;
    fetchHandler = async (_url, init) => {
      body = JSON.parse(init.body as string);
      return openAIShapedResponse(768, 1);
    };
    await runEmbedding({ embedding_model: 'llama-server:my-gguf', embedding_dimensions: 768, credentials: {} }, true, 'query');
    expect(body?.input_type).toBe('query');
  });

  test('openai-compatible LiteLLM preserves asymmetric model input_type', async () => {
    let body: Record<string, unknown> | undefined;
    fetchHandler = async (_url, init) => {
      body = JSON.parse(init.body as string);
      return openAIShapedResponse(1280, 1);
    };
    await runEmbedding({
      embedding_model: 'litellm:zembed-1', embedding_dimensions: 1280,
      credentials: { LITELLM_API_KEY: 'test-key' }, base_urls: { litellm: 'http://localhost:4000' },
    }, true, 'query');
    expect(body?.input_type).toBe('query');
  });

  test('Voyage keeps query input_type but not document input_type on its opt-in wire contract', async () => {
    const inputTypes: Array<string | undefined> = [];
    fetchHandler = async (_url, init) => {
      const body = JSON.parse(init.body as string) as Record<string, unknown>;
      inputTypes.push(body.input_type as string | undefined);
      expect(body.output_dimension).toBe(1024);
      expect(body.encoding_format).toBe('base64');
      return voyageShapedResponse(1024, 1);
    };
    const config: GatewayTestConfig = {
      embedding_model: 'voyage:voyage-3-large', embedding_dimensions: 1024,
      credentials: { VOYAGE_API_KEY: 'test-key' },
    };
    await runEmbedding(config, true, 'query');
    await runEmbedding(config, false, 'document');
    expect(inputTypes).toEqual(['query', undefined]);
  });
});
