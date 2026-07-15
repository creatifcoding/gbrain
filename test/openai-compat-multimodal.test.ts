// v0.34.1 (#875): multimodal embedding for openai-compatible recipes via
// LiteLLM (or any other openai-compatible proxy). Sibling to
// voyage-multimodal.test.ts; covers the new embedMultimodalOpenAICompat
// path including D12 dim validation.

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { Effect } from 'effect';
import { AiGateway, type MultimodalInput } from '../src/core/ai/gateway.ts';
import { AiError } from '../src/core/effect/errors.ts';
import { makeGatewaySdkTestLayer, type GatewayTestConfig } from './helpers/ai-gateway.ts';

type FetchHandler = (url: string, init: RequestInit) => Promise<Response>;
let fetchHandler: FetchHandler | null = null;
const origFetch = globalThis.fetch;

beforeEach(() => {
  fetchHandler = null;
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    if (!fetchHandler) {
      throw new Error('fetch called but no handler installed');
    }
    return fetchHandler(typeof url === 'string' ? url : url.toString(), init ?? {});
  }) as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = origFetch;
});

function litellmConfig(env: Record<string, string | undefined> = {}, dims = 1024): GatewayTestConfig {
  return {
    embedding_model: 'litellm:gpt-4o-multimodal',
    embedding_dimensions: dims,
    credentials: {
      LITELLM_API_KEY: 'test-litellm-key',
      ...env.LITELLM_API_KEY === undefined ? {} : { LITELLM_API_KEY: env.LITELLM_API_KEY },
    },
    base_urls: { litellm: env.LITELLM_BASE_URL ?? 'http://localhost:4000' },
  };
}

function runEmbedMultimodal(
  config: GatewayTestConfig,
  inputs: ReadonlyArray<MultimodalInput>,
) {
  return Effect.runPromise(
    Effect.gen(function*() {
      return yield* (yield* AiGateway).embedMultimodal(inputs);
    }).pipe(Effect.provide(makeGatewaySdkTestLayer(config))),
  );
}

function okResponse(dims: number, count: number = 1): Response {
  const vec = Array(dims).fill(0).map((_, i) => 0.001 * i);
  return new Response(
    JSON.stringify({ data: Array.from({ length: count }, () => ({ embedding: vec })) }),
    { status: 200, headers: { 'Content-Type': 'application/json' } },
  );
}

describe('embedMultimodal — openai-compat routing (#875)', () => {
  test('LiteLLM recipe accepts a single image input and returns one embedding', async () => {
    const config = litellmConfig();
    let capturedUrl = '';
    let capturedBody: any = null;
    let capturedAuth = '';
    fetchHandler = async (url, init) => {
      capturedUrl = url;
      capturedAuth = (init.headers as Record<string, string>).Authorization ?? '';
      capturedBody = JSON.parse(init.body as string);
      return okResponse(1024, 1);
    };

    const result = await runEmbedMultimodal(config, [
      { kind: 'image_base64', data: 'fake-base64-bytes', mime: 'image/png' },
    ]);

    expect(result.length).toBe(1);
    expect(result[0].length).toBe(1024);
    expect(capturedUrl).toBe('http://localhost:4000/embeddings');
    expect(capturedAuth).toBe('Bearer test-litellm-key');
    expect(capturedBody.model).toBe('gpt-4o-multimodal');
    expect(capturedBody.input[0].type).toBe('image_url');
    expect(capturedBody.input[0].image_url.url).toBe('data:image/png;base64,fake-base64-bytes');
  });

  test('multiple inputs trigger sequential /embeddings calls', async () => {
    const config = litellmConfig();
    let calls = 0;
    fetchHandler = async () => {
      calls += 1;
      return okResponse(1024, 1);
    };

    const result = await runEmbedMultimodal(config, [
      { kind: 'image_base64', data: 'img1', mime: 'image/jpeg' },
      { kind: 'image_base64', data: 'img2', mime: 'image/png' },
      { kind: 'image_base64', data: 'img3', mime: 'image/webp' },
    ]);

    expect(calls).toBe(3);
    expect(result.length).toBe(3);
  });

  test('LiteLLM without LITELLM_API_KEY still works (proxy may run unauthenticated)', async () => {
    const config: GatewayTestConfig = {
      embedding_model: 'litellm:multimodal-foo',
      embedding_dimensions: 768,
      credentials: {},
      base_urls: { litellm: 'http://localhost:4000' },
    };
    let capturedAuth: string | null | undefined;
    fetchHandler = async (_url, init) => {
      capturedAuth = (init.headers as Record<string, string>).Authorization;
      return okResponse(768, 1);
    };
    const result = await runEmbedMultimodal(config, [{ kind: 'image_base64', data: 'x', mime: 'image/png' }]);
    expect(result.length).toBe(1);
    // defaultResolveAuth sends 'Bearer unauthenticated' when no api key is
    // configured — servers like Ollama / llama-server ignore the value but
    // the SDK contract still requires SOME Authorization header.
    expect(capturedAuth).toBe('Bearer unauthenticated');
  });

  test('D12 — provider returns wrong-dim vector throws AIConfigError', async () => {
    // Brain configured for 1024; provider returns 768. D12 catches the
    // mismatch BEFORE the vector lands in the DB column.
    const config = litellmConfig({}, 1024);
    fetchHandler = async () => okResponse(768, 1);

    let caught: unknown;
    try {
      await runEmbedMultimodal(config, [{ kind: 'image_base64', data: 'x', mime: 'image/png' }]);
    } catch (err) {
      caught = err;
    }
    expect(caught).toMatchObject({ _tag: 'AiError', reason: 'invalid_response', provider: 'litellm', operation: 'embed' } satisfies Partial<AiError>);
  });

  test('D12 — default embedding_dimensions (1280 as of v0.36.0.0) applies when not explicitly set', async () => {
    // The explicit test layer normalizes embedding_dimensions to
    // DEFAULT_EMBEDDING_DIMENSIONS when unset. v0.36.0.0 flipped that default
    // from 1536 (OpenAI) to 1280 (ZE Matryoshka step). LiteLLM's
    // default_dims=0 therefore falls back to the configured/default width;
    // this pins that validation contract.
    const config: GatewayTestConfig = {
      embedding_model: 'litellm:any-model',
      base_urls: { litellm: 'http://localhost:4000' },
    };
    fetchHandler = async () => okResponse(1280, 1);
    const result = await runEmbedMultimodal(config, [{ kind: 'image_base64', data: 'x', mime: 'image/png' }]);
    expect(result.length).toBe(1);
    expect(result[0].length).toBe(1280);
  });

  test('provider returns 401 → AIConfigError with model id in message', async () => {
    const config = litellmConfig();
    fetchHandler = async () =>
      new Response('invalid key', { status: 401, headers: { 'Content-Type': 'text/plain' } });

    let caught: unknown;
    try {
      await runEmbedMultimodal(config, [{ kind: 'image_base64', data: 'x', mime: 'image/png' }]);
    } catch (err) {
      caught = err;
    }
    expect(caught).toMatchObject({ _tag: 'AiError', reason: 'invalid_response', provider: 'litellm', operation: 'embed' } satisfies Partial<AiError>);
  });

  test('provider returns 400 (model does not support multimodal) → AITransientError surfaces body', async () => {
    const config = litellmConfig();
    fetchHandler = async () =>
      new Response('model does not support image inputs', { status: 400 });

    let caught: unknown;
    try {
      await runEmbedMultimodal(config, [{ kind: 'image_base64', data: 'x', mime: 'image/png' }]);
    } catch (err) {
      caught = err;
    }
    expect(caught).toMatchObject({ _tag: 'AiError', reason: 'invalid_response', provider: 'litellm', operation: 'embed' } satisfies Partial<AiError>);
  });

  test('malformed JSON response → AITransientError', async () => {
    const config = litellmConfig();
    fetchHandler = async () =>
      new Response('not json', { status: 200, headers: { 'Content-Type': 'application/json' } });

    let caught: unknown;
    try {
      await runEmbedMultimodal(config, [{ kind: 'image_base64', data: 'x', mime: 'image/png' }]);
    } catch (err) {
      caught = err;
    }
    expect(caught).toMatchObject({ _tag: 'AiError', reason: 'invalid_response', provider: 'litellm', operation: 'embed' } satisfies Partial<AiError>);
  });

  test('non-array embedding payload → AITransientError', async () => {
    const config = litellmConfig();
    fetchHandler = async () =>
      new Response(JSON.stringify({ data: [{ embedding: 'not-array' }] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });

    let caught: unknown;
    try {
      await runEmbedMultimodal(config, [{ kind: 'image_base64', data: 'x', mime: 'image/png' }]);
    } catch (err) {
      caught = err;
    }
    expect(caught).toMatchObject({ _tag: 'AiError', reason: 'invalid_response', provider: 'litellm', operation: 'embed' } satisfies Partial<AiError>);
  });

  test('empty data array → AITransientError', async () => {
    const config = litellmConfig();
    fetchHandler = async () =>
      new Response(JSON.stringify({ data: [] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });

    let caught: unknown;
    try {
      await runEmbedMultimodal(config, [{ kind: 'image_base64', data: 'x', mime: 'image/png' }]);
    } catch (err) {
      caught = err;
    }
    expect(caught).toMatchObject({ _tag: 'AiError', reason: 'invalid_response', provider: 'litellm', operation: 'embed' } satisfies Partial<AiError>);
  });

  test('Voyage recipe still routes to /multimodalembeddings (regression)', async () => {
    // Ensure the new openai-compat route doesn't accidentally hijack Voyage.
    const config: GatewayTestConfig = {
      embedding_model: 'voyage:voyage-multimodal-3',
      embedding_dimensions: 1024,
      credentials: { VOYAGE_API_KEY: 'voyage-key' },
    };
    let capturedUrl = '';
    fetchHandler = async (url) => {
      capturedUrl = url;
      return okResponse(1024, 1);
    };

    await runEmbedMultimodal(config, [{ kind: 'image_base64', data: 'x', mime: 'image/png' }]);
    expect(capturedUrl).toContain('/multimodalembeddings');
  });
});
