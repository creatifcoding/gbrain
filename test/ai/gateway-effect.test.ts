import { Effect, Layer, Redacted } from 'effect';
import { describe, expect, test } from 'bun:test';

import {
  AiGateway,
  AiGatewayCallbackError,
  AiProviderAdapter,
  makeAiGatewayLayer,
  toAiError,
  type AiProviderAdapterService,
} from '../../src/core/ai/gateway.ts';
import { providerHeaders } from '../../src/core/ai/provider-auth.ts';
import type { AIGatewayConfig } from '../../src/core/ai/types.ts';
import { BudgetExhausted, BudgetTrackerService, makeBudgetTrackerLayer } from '../../src/core/budget/budget-tracker.ts';

function gatewayConfig(token = 'sk-test-secret-12345'): AIGatewayConfig {
  return {
    embedding_model: 'openai:text-embedding-3-large',
    chat_model: 'openai:gpt-4o-mini',
    reranker_model: 'zeroentropyai:zerank-2',
    credentials: Redacted.make({ OPENAI_API_KEY: token, ZEROENTROPY_API_KEY: token }),
  };
}

function result(text: string) {
  return {
    text,
    blocks: [{ type: 'text' as const, text }],
    stopReason: 'end' as const,
    usage: { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0 },
    model: 'openai:gpt-4o-mini',
    providerId: 'openai',
  };
}

function adapter(overrides: Partial<AiProviderAdapterService> = {}): AiProviderAdapterService {
  return {
    embed: async (_config, texts) => texts.map((_, index) => Float32Array.of(index)),
    embedMultimodal: async (_config, inputs) => inputs.map((_, index) => Float32Array.of(index)),
    chat: async () => result('ok'),
    expand: async (_config, query) => [query],
    toolLoop: async () => ({
      finalText: 'ok',
      totalTurns: 1,
      totalUsage: { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0 },
      stopReason: 'end',
      messages: [],
    }),
    rerank: async () => [],
    ...overrides,
  };
}

function layer(config: AIGatewayConfig, provider: AiProviderAdapterService) {
  return makeAiGatewayLayer(config).pipe(
    Layer.provide(Layer.merge(
      Layer.succeed(AiProviderAdapter)(provider),
      makeBudgetTrackerLayer({ label: 'gateway-effect-test' }),
    )),
  );
}

describe('Effect AI gateway', () => {
  test('redacts credentials and maps provider statuses without retaining provider errors', async () => {
    const secret = 'sk-test-secret-12345';
    expect(String(gatewayConfig(secret).credentials)).not.toContain(secret);

    for (const [status, reason] of [[401, 'authentication_failed'], [429, 'rate_limited'], [500, 'network_failure']] as const) {
      const output = await Effect.runPromise(
        Effect.gen(function*() {
          const gateway = yield* AiGateway;
          return yield* gateway.embed(['one']);
        }).pipe(
          Effect.match({
            onFailure: (error) => error.reason,
            onSuccess: () => 'unexpected_success',
          }),
          Effect.provide(layer(gatewayConfig(secret), adapter({
            embed: async () => Promise.reject({ status, message: secret }),
          }))),
        ),
      );
      expect(output).toBe(reason);
    }

    const error = toAiError({ status: 401, message: secret }, 'openai', 'embed');
    expect(JSON.stringify(error)).not.toContain(secret);
    expect(toAiError(new DOMException('deadline', 'AbortError'), 'openai', 'embed').reason).toBe('timeout');
  });

  test('isolates state per layer and preserves adaptive split order', async () => {
    const calls: Array<ReadonlyArray<string>> = [];
    const splittingAdapter = adapter({
      embed: async (_config, texts) => {
        calls.push(texts);
        if (texts.length > 1) return Promise.reject({ status: 413 });
        return [Float32Array.of(Number(texts[0]))];
      },
    });
    const ordered = await Effect.runPromise(
      Effect.gen(function*() {
        const gateway = yield* AiGateway;
        return yield* gateway.embed(['1', '2', '3']);
      }).pipe(Effect.provide(layer(gatewayConfig(), splittingAdapter))),
    );
    expect(ordered.map((vector) => vector[0])).toEqual([1, 2, 3]);
    expect(calls.map((call) => call.join(','))).toEqual(['1,2,3', '1,2,3', '1,2,3', '1,2', '1,2', '1,2', '1', '2', '3']);

    const first = await Effect.runPromise(
      Effect.gen(function*() {
        const gateway = yield* AiGateway;
        return yield* gateway.embed(['one']);
      }).pipe(Effect.provide(layer(gatewayConfig('first'), adapter({ embed: async () => [Float32Array.of(1)] })))),
    );
    const second = await Effect.runPromise(
      Effect.gen(function*() {
        const gateway = yield* AiGateway;
        return yield* gateway.embed(['one']);
      }).pipe(Effect.provide(layer(gatewayConfig('second'), adapter({ embed: async () => [Float32Array.of(2)] })))),
    );
    expect([first[0]?.[0], second[0]?.[0]]).toEqual([1, 2]);
  });

  test('cancels the provider adapter and cleans up the pending request', async () => {
    let cleaned = 0;
    const pendingAdapter = adapter({
      embed: async (_config, _texts, _options, signal) => {
        const deferred = Promise.withResolvers<ReadonlyArray<Float32Array>>();
        signal.addEventListener('abort', () => {
          cleaned += 1;
          deferred.reject(new DOMException('cancelled', 'AbortError'));
        }, { once: true });
        return deferred.promise;
      },
    });

    await Effect.runPromise(
      Effect.gen(function*() {
        const gateway = yield* AiGateway;
        return yield* gateway.embed(['one']);
      }).pipe(
        Effect.timeout(10),
        Effect.match({ onFailure: () => undefined, onSuccess: () => undefined }),
        Effect.provide(layer(gatewayConfig(), pendingAdapter)),
      ),
    );
    expect(cleaned).toBe(1);
  });

  test('cancels a pending tool-loop adapter call through the Effect signal', async () => {
    let cleaned = 0;
    const pendingAdapter = adapter({
      toolLoop: async (_config, _options, signal) => {
        const deferred = Promise.withResolvers<never>();
        signal.addEventListener('abort', () => {
          cleaned += 1;
          deferred.reject(new DOMException('cancelled', 'AbortError'));
        }, { once: true });
        return deferred.promise;
      },
    });

    await Effect.runPromise(
      Effect.gen(function*() {
        const gateway = yield* AiGateway;
        return yield* gateway.toolLoop({ initialMessages: [], tools: [], toolHandlers: new Map() });
      }).pipe(
        Effect.timeout(10),
        Effect.match({ onFailure: () => undefined, onSuccess: () => undefined }),
        Effect.provide(layer(gatewayConfig(), pendingAdapter)),
      ),
    );
    expect(cleaned).toBe(1);
  });

  test('runs tool loops as Effect operations and keeps provider headers at the adapter edge', async () => {
    const toolResult = await Effect.runPromise(
      Effect.gen(function*() {
        const gateway = yield* AiGateway;
        return yield* gateway.toolLoop({ initialMessages: [], tools: [], toolHandlers: new Map() });
      }).pipe(Effect.provide(layer(gatewayConfig(), adapter()))),
    );
    expect(toolResult.finalText).toBe('ok');

    expect(providerHeaders('openai', gatewayConfig('adapter-only-key').credentials)).toEqual({
      Authorization: 'Bearer adapter-only-key',
    });
  });

  test('preserves declared Effect callback failures instead of mapping them to provider errors', async () => {
    const callbackFailure = { _tag: 'ToolPersistenceFailed' as const };
    const callbackAdapter = adapter({
      toolLoop: async () => {
        throw new AiGatewayCallbackError(callbackFailure);
      },
    });

    const failure = await Effect.runPromise(
      Effect.flip(
        Effect.gen(function*() {
          const gateway = yield* AiGateway;
          return yield* gateway.toolLoop<typeof callbackFailure>({
            initialMessages: [],
            tools: [],
            toolHandlers: new Map(),
          });
        }).pipe(Effect.provide(layer(gatewayConfig(), callbackAdapter))),
      ),
    );
    expect(failure).toBe(callbackFailure);
  });
});

test('reserves before chat dispatch and records actual chat usage in its scoped tracker', async () => {
  let calls = 0;
  const config: AIGatewayConfig = {
    ...gatewayConfig(),
    chat_model: 'anthropic:claude-haiku-4-5-20251001',
    credentials: Redacted.make({ ANTHROPIC_API_KEY: 'test-key' }),
  };
  const provider = adapter({
    chat: async () => {
      calls += 1;
      return {
        ...result('accounted'),
        model: 'anthropic:claude-haiku-4-5-20251001',
        providerId: 'anthropic',
        usage: { input_tokens: 1000, output_tokens: 500, cache_read_tokens: 0, cache_creation_tokens: 0 },
      };
    },
  });
  const gatewayLayer = makeAiGatewayLayer(config).pipe(
    Layer.provideMerge(Layer.merge(
      Layer.succeed(AiProviderAdapter)(provider),
      makeBudgetTrackerLayer({ label: 'gateway-budget-accounting', maxCostUsd: 1 }),
    )),
  );

  const snapshot = await Effect.runPromise(
    Effect.gen(function*() {
      const gateway = yield* AiGateway;
      const budget = yield* BudgetTrackerService;
      yield* gateway.chat({ messages: [{ role: 'user', content: 'account this call' }], maxTokens: 32 });
      return yield* budget.snapshot();
    }).pipe(Effect.provide(gatewayLayer)),
  );

  expect(calls).toBe(1);
  expect(snapshot.callsRecorded).toBe(1);
  expect(snapshot.cumulativeCostUsd).toBeGreaterThan(0);

  const rejectingLayer = makeAiGatewayLayer({
    ...config,
    chat_model: 'anthropic:claude-opus-4-7',
  }).pipe(
    Layer.provideMerge(Layer.merge(
      Layer.succeed(AiProviderAdapter)(provider),
      makeBudgetTrackerLayer({ label: 'gateway-budget-preflight', maxCostUsd: 0.001 }),
    )),
  );
  const failure = await Effect.runPromise(
    Effect.flip(
      Effect.gen(function*() {
        const gateway = yield* AiGateway;
        return yield* gateway.chat({
          messages: [{ role: 'user', content: 'a'.repeat(40_000) }],
          maxTokens: 4096,
        });
      }).pipe(Effect.provide(rejectingLayer)),
    ),
  );
  expect(failure).toBeInstanceOf(BudgetExhausted);
  expect(calls).toBe(1);

  const overageProvider = adapter({
    chat: async () => ({
      ...result('over cap after provider response'),
      model: 'anthropic:claude-haiku-4-5-20251001',
      providerId: 'anthropic',
      usage: { input_tokens: 1_000_000, output_tokens: 1_000_000, cache_read_tokens: 0, cache_creation_tokens: 0 },
    }),
  });
  const overageLayer = makeAiGatewayLayer(config).pipe(
    Layer.provideMerge(Layer.merge(
      Layer.succeed(AiProviderAdapter)(overageProvider),
      makeBudgetTrackerLayer({ label: 'gateway-budget-actual-overage', maxCostUsd: 0.005 }),
    )),
  );
  const overage = await Effect.runPromise(
    Effect.gen(function*() {
      const gateway = yield* AiGateway;
      const budget = yield* BudgetTrackerService;
      const failure = yield* gateway.chat({
        messages: [{ role: 'user', content: 'short' }],
        maxTokens: 100,
      }).pipe(Effect.match({ onFailure: (error) => error, onSuccess: () => null }));
      return { failure, snapshot: yield* budget.snapshot() };
    }).pipe(Effect.provide(overageLayer)),
  );
  expect(overage.failure).toBeInstanceOf(BudgetExhausted);
  expect(overage.snapshot.callsRecorded).toBe(1);
});
