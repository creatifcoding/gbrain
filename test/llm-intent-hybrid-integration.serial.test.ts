// Commit 4 integration: hybridSearch escalation fires only when the config
// flag is on, regex returns text, and the modality query is ambiguous.

import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';

import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { hybridSearch, type HybridSearchOpts, type HybridSearchServices } from '../src/core/search/hybrid.ts';
import { makeHybridSearchServices } from '../src/core/search/engine-adapter.ts';
import { makeGatewayTestAdapter, runGatewayTest } from './helpers/ai-gateway.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';

let engine: PGLiteEngine;
let services: HybridSearchServices;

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
});

const chatResult = () => ({
  text: 'image',
  blocks: [],
  stopReason: 'end' as const,
  usage: {
    input_tokens: 0,
    output_tokens: 0,
    cache_read_tokens: 0,
    cache_creation_tokens: 0,
  },
  model: 'test-intent-model',
  providerId: 'anthropic',
});

type ChatTransport = ReturnType<typeof makeGatewayTestAdapter>['chat'];

function runSearch(
  query: string,
  opts: HybridSearchOpts,
  chat: ChatTransport,
): Promise<unknown> {
  return runGatewayTest(hybridSearch(services, query, opts), {
    config: {
      embedding_model: 'openai:text-embedding-3-large',
      embedding_dimensions: 1536,
      embedding_multimodal_model: 'voyage:voyage-multimodal-3',
      chat_model: 'anthropic:claude-haiku-4-5',
    },
    provider: {
      embed: async (_config, texts) => texts.map(() => new Float32Array(1536).fill(0.1)),
      embedMultimodal: async (_config, inputs) => inputs.map(() => new Float32Array(1024).fill(0.1)),
      chat,
    },
  });
}

describe('hybridSearch LLM intent escalation gate (Commit 4)', () => {
  test('flag OFF + ambiguous query does not call the LLM', async () => {
    let chatCalled = 0;
    await runSearch('the chart', { limit: 5 }, async () => {
      chatCalled += 1;
      return chatResult();
    });
    expect(chatCalled).toBe(0);
  });

  test('flag ON + ambiguous query makes exactly one LLM call', async () => {
    await engine.setConfig('search.cross_modal.llm_intent', 'true');
    let chatCalled = 0;
    await runSearch('the chart', { limit: 5 }, async () => {
      chatCalled += 1;
      return chatResult();
    });
    expect(chatCalled).toBe(1);
  });

  test('flag ON + unambiguous text query does not call the LLM', async () => {
    await engine.setConfig('search.cross_modal.llm_intent', 'true');
    let chatCalled = 0;
    await runSearch('what is founder mode', { limit: 5 }, async () => {
      chatCalled += 1;
      return chatResult();
    });
    expect(chatCalled).toBe(0);
  });

  test('flag ON + regex-confident image query does not call the LLM', async () => {
    await engine.setConfig('search.cross_modal.llm_intent', 'true');
    let chatCalled = 0;
    await runSearch('show me photos from the hackathon', { limit: 5 }, async () => {
      chatCalled += 1;
      return chatResult();
    });
    expect(chatCalled).toBe(0);
  });

  test('flag ON + explicit crossModal option does not call the LLM', async () => {
    await engine.setConfig('search.cross_modal.llm_intent', 'true');
    let chatCalled = 0;
    await runSearch('the chart', { crossModal: 'text', limit: 5 }, async () => {
      chatCalled += 1;
      return chatResult();
    });
    expect(chatCalled).toBe(0);
  });

  test('flag ON + failed LLM falls back to the regex result', async () => {
    await engine.setConfig('search.cross_modal.llm_intent', 'true');
    const results = await runSearch('the chart', { limit: 5 }, async () => {
      throw new Error('LLM unavailable');
    });
    expect(Array.isArray(results)).toBe(true);
  });
});
