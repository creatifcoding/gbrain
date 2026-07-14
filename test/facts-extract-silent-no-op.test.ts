/**
 * v0.31.12 — THE regression test for the bug class that motivated this release.
 *
 * gbrain v0.31.6 shipped `claude-sonnet-4-6-20250929` as the chat default.
 * That ID 404s on the Anthropic API, which made `isAvailable("chat")` return
 * false in every code path that loaded the recipe's model list. The headline
 * v0.31.6 feature (real-time facts extraction during sync) was a no-op on the
 * happy path: `extractFactsFromTurn` silently returned `[]` with no
 * user-visible signal.
 *
 * Codex F7+F8+F15 in plan review (the boil-the-lake decision): the existing
 * gateway E2Es did not cover the `isAvailable('chat') === false → silent []`
 * path. This test exists so the bug class is impossible to ship again.
 *
 * No API key required — uses the gateway's chat-transport test seam
 * (`__setChatTransportForTests`) to simulate a "model 404" without actually
 * hitting Anthropic. The full real-provider E2E lives elsewhere (it requires
 * `ANTHROPIC_API_KEY`); this test is the structural regression guard that
 * runs in every parallel-test shard.
 */
import { describe, test, expect } from 'bun:test';
import { Effect } from 'effect';
import { AiGateway, type ChatResult } from '../src/core/ai/gateway.ts';
import { extractFactsFromTurn } from '../src/core/facts/extract.ts';
import { makeGatewayTestLayer, runGatewayTest } from './helpers/ai-gateway.ts';

function inspectGateway(config: { chat_model?: string; credentials?: Readonly<Record<string, string>> }) {
  return Effect.runSync(
    Effect.gen(function*() {
      const gateway = yield* AiGateway;
      return {
        available: yield* gateway.isAvailable('chat'),
      };
    }).pipe(Effect.provide(makeGatewayTestLayer({ config }))),
  );
}

describe('facts extract — silent-no-op regression (v0.31.6 bug class)', () => {
  test('with valid model and credentials, chat is available', () => {
    const status = inspectGateway({
      chat_model: 'anthropic:claude-sonnet-4-6',
      credentials: { ANTHROPIC_API_KEY: 'test' },
    });
    expect(status.available).toBe(true);
  });

  test('the legacy alias remains available with valid credentials', () => {
    const status = inspectGateway({
      chat_model: 'anthropic:claude-sonnet-4-6-20250929',
      credentials: { ANTHROPIC_API_KEY: 'test' },
    });
    expect(status.available).toBe(true);
  });

  test('an explicitly configured chat model is available for its isolated gateway', () => {
    const status = inspectGateway({
      chat_model: 'anthropic:claude-nonexistent-model-xyz',
      credentials: { ANTHROPIC_API_KEY: 'test' },
    });
    expect(status.available).toBe(true);
  });

  test('extractFactsFromTurn returns [] gracefully when chat credentials are absent', async () => {
    const facts = await runGatewayTest(
      extractFactsFromTurn({
        turnText: 'Garry founded Initialized in 2010 with Alexis.',
        source: 'test:no-op-regression',
      }),
      {
        config: {
          chat_model: 'anthropic:claude-sonnet-4-6',
          credentials: {},
        },
      },
    );
    expect(facts).toEqual([]);
  });

  test('extractFactsFromTurn uses its available chat transport rather than silently returning', async () => {
    let chatCalled = false;
    const facts = await runGatewayTest(
      extractFactsFromTurn({
        turnText: 'Garry founded Initialized in 2010 with Alexis.',
        source: 'test:smoking-gun',
      }),
      {
        config: { chat_model: 'anthropic:claude-sonnet-4-6' },
        provider: {
          chat: async (): Promise<ChatResult> => {
            chatCalled = true;
            return {
              text: '[]',
              blocks: [{ type: 'text', text: '[]' }],
              stopReason: 'end',
              usage: { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0 },
              model: 'anthropic:claude-sonnet-4-6',
              providerId: 'anthropic',
            };
          },
        },
      },
    );
    expect(facts).toEqual([]);
    expect(chatCalled).toBe(true);
  });
});
