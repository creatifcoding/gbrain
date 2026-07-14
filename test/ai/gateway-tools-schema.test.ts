import { Effect } from 'effect';
import { describe, expect, test } from 'bun:test';

import { AiGateway } from '../../src/core/ai/gateway.ts';
import { makeGatewayTestLayer } from '../helpers/ai-gateway.ts';

describe('gateway message transport boundary', () => {
  test('passes tool-loop message and tool definitions through the explicit provider layer', async () => {
    const initialMessages = [
      { role: 'user' as const, content: 'find foo' },
      { role: 'assistant' as const, content: [{ type: 'tool-call' as const, toolCallId: 'tc1', toolName: 'search', input: { q: 'foo' } }] },
      { role: 'user' as const, content: [{ type: 'tool-result' as const, toolCallId: 'tc1', toolName: 'search', output: { hits: 3 } }] },
    ];
    let captured: unknown;
    await Effect.runPromise(
      Effect.gen(function*() {
        return yield* (yield* AiGateway).toolLoop({
          initialMessages,
          tools: [{ name: 'search', description: 'search the brain', inputSchema: { type: 'object' } }],
          toolHandlers: new Map(),
        });
      }).pipe(Effect.provide(makeGatewayTestLayer({
        provider: {
          toolLoop: async (_config, options) => {
            captured = options;
            return {
              finalText: 'ok',
              totalTurns: 1,
              totalUsage: { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0 },
              stopReason: 'end',
              messages: initialMessages,
            };
          },
        },
      }))),
    );
    expect(captured).toMatchObject({ initialMessages, tools: [{ name: 'search' }] });
  });
});
