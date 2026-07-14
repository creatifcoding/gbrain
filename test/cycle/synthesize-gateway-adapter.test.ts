/**
 * Gateway-adapter tests for the dream-cycle significance judge (T5 + T6 wave).
 *
 * Replaces the v0.23-era `new Anthropic()` direct-SDK construction with a
 * gateway-routed JudgeClient that works for any provider with a registered
 * recipe (Anthropic, DeepSeek, OpenRouter, Voyage, Ollama, llama-server, ...).
 *
 * Mirrors the test pattern from test/think-gateway-adapter.test.ts for parity
 * with src/core/think/index.ts (v0.35.5.0). The IRON RULE regression R3 lives
 * here too — given identical canned LLM text, judgeSignificance produces the
 * same {worth_processing, reasons} via the gateway-adapter shape as it would
 * via the legacy Anthropic SDK shape. The contract that matters is parsed-
 * verdict SEMANTIC PARITY (not byte-identical Anthropic.Message struct, which
 * codex correctly flagged as a meaningless gate).
 */

import { describe, test, expect } from 'bun:test';
import { Effect, Layer } from 'effect';
import {
  AiGateway,
  type AiGatewayService,
  type ChatOpts,
  type ChatResult,
} from '../../src/core/ai/gateway.ts';
import { AIConfigError } from '../../src/core/ai/errors.ts';
import { makeJudgeClient, judgeSignificance, type JudgeClient } from '../../src/core/cycle/synthesize.ts';
import type { DiscoveredTranscript } from '../../src/core/cycle/transcript-discovery.ts';

const WORTH_PROCESSING_JSON = JSON.stringify({
  worth_processing: true,
  reasons: ['user reflects on portfolio framework', 'concrete strategic call'],
});

const FIXTURE_TRANSCRIPT: DiscoveredTranscript = {
  filePath: '/dev/null/fixture.txt',
  basename: 'fixture',
  content: 'Synthetic transcript content for gateway-adapter parity tests.',
  contentHash: 'sha-fixture-1',
  inferredDate: '2026-05-24',
};

const defaultChatResult: ChatResult = {
  text: WORTH_PROCESSING_JSON,
  blocks: [{ type: 'text', text: WORTH_PROCESSING_JSON }],
  stopReason: 'end',
  usage: { input_tokens: 10, output_tokens: 20, cache_read_tokens: 0, cache_creation_tokens: 0 },
  model: 'test:stub',
  providerId: 'test',
};

function runWithGateway<A, E>(
  program: Effect.Effect<A, E, AiGateway>,
  options: {
    readonly chat?: (options: Omit<ChatOpts, 'abortSignal'>) => Effect.Effect<ChatResult, E>;
    readonly available?: boolean;
  } = {},
): Promise<A> {
  const chat = options.chat ?? (() => Effect.succeed(defaultChatResult));
  const gateway = AiGateway.of({
    chat,
    isAvailable: () => Effect.succeed(options.available ?? true),
  } as unknown as AiGatewayService); // The judge only reads chat and isAvailable.
  return Effect.runPromise(program.pipe(Effect.provide(Layer.succeed(AiGateway)(gateway))));
}

describe('makeJudgeClient — construction-time provider probe', () => {
  test('A1: returns null when the Anthropic chat capability is unavailable', async () => {
    expect(await runWithGateway(makeJudgeClient('claude-haiku-4-5-20251001'), { available: false })).toBeNull();
  });

  test('A2: returns a JudgeClient when the Anthropic chat capability is available', async () => {
    const judge = await runWithGateway(makeJudgeClient('claude-haiku-4-5-20251001'));
    expect(judge).not.toBeNull();
    expect(typeof judge?.create).toBe('function');
  });

  test('A8: returns null when verdict model has an unknown provider prefix', async () => {
    expect(await runWithGateway(makeJudgeClient('notarealprovider:some-model'))).toBeNull();
  });

  test('A9: returns a JudgeClient for non-Anthropic providers without an availability preflight', async () => {
    const judge = await runWithGateway(makeJudgeClient('deepseek:deepseek-chat'), { available: false });
    expect(judge).not.toBeNull();
    expect(typeof judge?.create).toBe('function');
  });

  test('A8b (#1698): typo native model returns null at construction', async () => {
    expect(await runWithGateway(makeJudgeClient('anthropic:claude-bogus-9'))).toBeNull();
  });
});

describe('JudgeClient.create — gateway routing', () => {
  test('A3: routes through named AiGateway.chat with normalized model and system prompt', async () => {
    let received: Omit<ChatOpts, 'abortSignal'> | undefined;
    const text = await runWithGateway(
      Effect.gen(function* () {
        const judge = yield* makeJudgeClient('claude-haiku-4-5-20251001');
        expect(judge).not.toBeNull();
        return yield* judge!.create({
          model: 'claude-haiku-4-5-20251001',
          maxTokens: 200,
          system: 'judge system prompt',
          messages: [{ role: 'user', content: 'judge this' }],
        });
      }),
      {
        chat: (options) => Effect.sync(() => {
          received = options;
          return defaultChatResult;
        }),
      },
    );
    expect(text).toBe(WORTH_PROCESSING_JSON);
    expect(received?.system).toBe('judge system prompt');
    expect(received?.model).toBe('anthropic:claude-haiku-4-5-20251001');
  });

  test('A4: returns the gateway text result unchanged', async () => {
    const text = await runWithGateway(
      Effect.gen(function* () {
        const judge = yield* makeJudgeClient('claude-haiku-4-5-20251001');
        return yield* judge!.create({
          model: 'claude-haiku-4-5-20251001',
          maxTokens: 100,
          system: 's',
          messages: [{ role: 'user', content: 'u' }],
        });
      }),
      { chat: () => Effect.succeed({ ...defaultChatResult, text: 'mapped text content' }) },
    );
    expect(text).toBe('mapped text content');
  });

  test('A5: preserves empty text from the gateway', async () => {
    const text = await runWithGateway(
      Effect.gen(function* () {
        const judge = yield* makeJudgeClient('claude-haiku-4-5-20251001');
        return yield* judge!.create({
          model: 'claude-haiku-4-5-20251001',
          maxTokens: 100,
          system: 's',
          messages: [{ role: 'user', content: 'u' }],
        });
      }),
      { chat: () => Effect.succeed({ ...defaultChatResult, text: '' }) },
    );
    expect(text).toBe('');
  });

  test('A6: gateway failures propagate to the caller', async () => {
    const error = new Error('network blip');
    await expect(runWithGateway(
      Effect.gen(function* () {
        const judge = yield* makeJudgeClient('claude-haiku-4-5-20251001');
        return yield* judge!.create({
          model: 'claude-haiku-4-5-20251001',
          maxTokens: 100,
          system: 's',
          messages: [{ role: 'user', content: 'u' }],
        });
      }),
      { chat: () => Effect.fail(error) },
    )).rejects.toThrow('network blip');
  });

  test('A7: AIConfigError from gateway preserves its domain type', async () => {
    const error = new AIConfigError('anthropic_api_key revoked mid-run');
    await expect(runWithGateway(
      Effect.gen(function* () {
        const judge = yield* makeJudgeClient('claude-haiku-4-5-20251001');
        return yield* judge!.create({
          model: 'claude-haiku-4-5-20251001',
          maxTokens: 100,
          system: 's',
          messages: [{ role: 'user', content: 'u' }],
        });
      }),
      { chat: () => Effect.fail(error) },
    )).rejects.toBe(error);
  });
});

describe('R3 — parsed-verdict semantic parity', () => {
  test('gateway-routed JudgeClient and deterministic JudgeClient produce the same parsed verdict', async () => {
    const deterministicJudge: JudgeClient = { create: () => Effect.succeed(WORTH_PROCESSING_JSON) };
    const [legacyVerdict, gatewayVerdict] = await runWithGateway(Effect.all([
      judgeSignificance(deterministicJudge, FIXTURE_TRANSCRIPT, 'claude-haiku-4-5-20251001'),
      Effect.gen(function* () {
        const judge = yield* makeJudgeClient('claude-haiku-4-5-20251001');
        return yield* judgeSignificance(judge!, FIXTURE_TRANSCRIPT, 'claude-haiku-4-5-20251001');
      }),
    ]));
    expect(gatewayVerdict.worth_processing).toBe(legacyVerdict.worth_processing);
    expect(gatewayVerdict.reasons).toEqual(legacyVerdict.reasons);
    expect(legacyVerdict.worth_processing).toBe(true);
    expect(legacyVerdict.reasons.length).toBeGreaterThan(0);
  });

  test('unparseable output returns the cheap fallback for both clients', async () => {
    const deterministicJudge: JudgeClient = { create: () => Effect.succeed('not json at all') };
    const [legacyVerdict, gatewayVerdict] = await runWithGateway(Effect.all([
      judgeSignificance(deterministicJudge, FIXTURE_TRANSCRIPT, 'claude-haiku-4-5-20251001'),
      Effect.gen(function* () {
        const judge = yield* makeJudgeClient('claude-haiku-4-5-20251001');
        return yield* judgeSignificance(judge!, FIXTURE_TRANSCRIPT, 'claude-haiku-4-5-20251001');
      }),
    ]), { chat: () => Effect.succeed({ ...defaultChatResult, text: 'not json at all' }) });
    expect(legacyVerdict.worth_processing).toBe(false);
    expect(gatewayVerdict.worth_processing).toBe(false);
    expect(gatewayVerdict.reasons).toEqual(legacyVerdict.reasons);
  });
});
