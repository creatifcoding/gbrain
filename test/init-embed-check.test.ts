/**
 * #1780 Gap 2 — init-time embedding-key validation.
 *
 * Hermetic: drives `runInitEmbedCheck` with the gateway embed-transport seam
 * (`__setEmbedTransportForTests`) and `withEnv` — no real network, no
 * mock.module. Covers:
 *   - skip paths (--no-embedding / --skip-embed-check / env / no model)
 *   - missing key → loud warning, ok:false (config diagnose)
 *   - CRITICAL regression: file-plane key (config.json, not env) → NO false
 *     "missing key" warning (the effective-env merge, D1A)
 *   - live probe failure is best-effort (warns, ok stays true, never throws)
 *   - live probe success → live_ok:true
 *   - init-specific message names --no-embedding / --skip-embed-check (not --no-embed)
 */

import { Effect, Layer, Redacted } from 'effect';
import { describe, test, expect } from 'bun:test';
import { withEnv } from './helpers/with-env.ts';
import type { GBrainConfig } from '../src/core/config.ts';
import {
  AiProviderAdapter,
  makeAiGatewayLayer,
  type AiProviderAdapterService,
} from '../src/core/ai/gateway.ts';
import { makeBudgetTrackerLayer } from '../src/core/budget/budget-tracker.ts';
import { runInitEmbedCheck } from '../src/core/init-embed-check.ts';

const OPENAI = 'openai:text-embedding-3-large';

function provider(overrides: Partial<AiProviderAdapterService> = {}): AiProviderAdapterService {
  return {
    embed: async (_config, texts) => texts.map(() => Float32Array.of(0)),
    embedMultimodal: async (_config, inputs) => inputs.map(() => Float32Array.of(0)),
    chat: async () => ({
      text: '',
      blocks: [],
      stopReason: 'end',
      usage: { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0 },
      model: 'openai:gpt-4o-mini',
      providerId: 'openai',
    }),
    expand: async () => [],
    toolLoop: async () => ({
      finalText: '',
      totalTurns: 0,
      totalUsage: { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0 },
      stopReason: 'end',
      messages: [],
    }),
    rerank: async () => [],
    ...overrides,
  };
}

function run(opts: Parameters<typeof runInitEmbedCheck>[0], adapter = provider()) {
  const layer = makeAiGatewayLayer({
    embedding_model: OPENAI,
    credentials: Redacted.make({ OPENAI_API_KEY: 'sk-test' }),
  }).pipe(
    Layer.provide(Layer.succeed(AiProviderAdapter)(adapter)),
    Layer.provide(makeBudgetTrackerLayer({ label: 'init-embed-check-test' })),
  );
  return Effect.runPromise(runInitEmbedCheck(opts).pipe(Effect.provide(layer)));
}

function capture() {
  const warned: string[] = [];
  return { warn: (m: string) => warned.push(m), warned };
}

describe('runInitEmbedCheck', () => {
  test('honors all skip paths without probing a provider', async () => {
    const { warn, warned } = capture();
    expect((await run({ resolvedModel: OPENAI, noEmbedding: true, warn })).skipped).toBe('no_embedding');
    expect((await run({ resolvedModel: OPENAI, skipFlag: true, warn })).skipped).toBe('flag');
    expect((await run({})).skipped).toBe('no_model');
    expect(warned).toHaveLength(0);
  });

  test('warns for a missing provider key but accepts config and flag keys', async () => {
    await withEnv({ OPENAI_API_KEY: undefined }, async () => {
      const missing = capture();
      const absent = await run({
        resolvedModel: OPENAI,
        resolvedDim: 1536,
        loadFileConfig: () => ({} as GBrainConfig),
        warn: missing.warn,
      });
      expect(absent).toMatchObject({ ok: false, reason: 'missing_env' });
      expect(missing.warned[0]).toContain('--no-embedding');
      expect(missing.warned[0]).toContain('--skip-embed-check');

      const configured = capture();
      const fromFile = await run({
        resolvedModel: OPENAI,
        resolvedDim: 1536,
        loadFileConfig: () => ({ openai_api_key: 'sk-from-config-file' } as GBrainConfig),
        skipLiveProbe: true,
        warn: configured.warn,
      });
      expect(fromFile.ok).toBe(true);
      expect(configured.warned).toHaveLength(0);
    });
  });

  test('uses the scoped gateway and maps provider failures without exposing provider messages', async () => {
    await withEnv({ OPENAI_API_KEY: 'sk-test' }, async () => {
      const success = await run({
        resolvedModel: OPENAI,
        resolvedDim: 1536,
        loadFileConfig: () => ({} as GBrainConfig),
      });
      expect(success).toMatchObject({ ok: true, live_ok: true });

      const failed = capture();
      const authFailure = await run({
        resolvedModel: OPENAI,
        resolvedDim: 1536,
        loadFileConfig: () => ({} as GBrainConfig),
        warn: failed.warn,
      }, provider({ embed: async () => Promise.reject({ status: 401, message: 'sk-secret' }) }));
      expect(authFailure).toMatchObject({ ok: true, live_ok: false, live_reason: 'auth' });
      expect(failed.warned[0]).not.toContain('sk-secret');
    });
  });

  test('interrupts a stalled provider probe through Effect timeout', async () => {
    let aborted = false;
    const stalled = provider({
      embed: async (_config, _texts, _options, signal) => {
        const deferred = Promise.withResolvers<ReadonlyArray<Float32Array>>();
        signal.addEventListener('abort', () => {
          aborted = true;
          deferred.reject(new DOMException('cancelled', 'AbortError'));
        }, { once: true });
        return deferred.promise;
      },
    });
    const result = await run({
      resolvedModel: OPENAI,
      resolvedDim: 1536,
      liveTimeoutMs: 1,
      loadFileConfig: () => ({ openai_api_key: 'sk-test' } as GBrainConfig),
    }, stalled);
    expect(result).toMatchObject({ ok: true, live_ok: false, live_reason: 'timeout' });
    expect(aborted).toBe(true);
  });
});
