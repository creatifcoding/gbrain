import { Effect } from 'effect';
import { describe, expect, test } from 'bun:test';

import { AiGateway, AiGatewayCallbackError } from '../../src/core/ai/gateway.ts';
import { makeGatewayTestLayer, type GatewayTestLayerOptions } from '../helpers/ai-gateway.ts';

const emptyUsage = { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0 };

function runToolLoop(provider: GatewayTestLayerOptions['provider']) {
  return Effect.runPromise(Effect.gen(function*() {
    return yield* (yield* AiGateway).toolLoop({ initialMessages: [], tools: [], toolHandlers: new Map() });
  }).pipe(Effect.provide(makeGatewayTestLayer({ provider }))));
}

describe('gateway tool-loop Effect boundary', () => {
  test('returns an end result without dispatching ambient transport state', async () => {
    const result = await runToolLoop({
      toolLoop: async () => ({ finalText: 'hello world', totalTurns: 1, totalUsage: emptyUsage, stopReason: 'end', messages: [] }),
    });

    expect(result).toEqual({ finalText: 'hello world', totalTurns: 1, totalUsage: emptyUsage, stopReason: 'end', messages: [] });
  });

  test('preserves provider tool-loop messages, usage, and max-turn termination', async () => {
    const messages = [{ role: 'assistant' as const, content: [{ type: 'tool-call' as const, toolCallId: 'tc-1', toolName: 'search', input: { q: 'gbrain' } }] }];
    const result = await runToolLoop({
      toolLoop: async () => ({
        finalText: '',
        totalTurns: 4,
        totalUsage: { input_tokens: 12, output_tokens: 3, cache_read_tokens: 2, cache_creation_tokens: 1 },
        stopReason: 'max_turns',
        messages,
      }),
    });

    expect(result.stopReason).toBe('max_turns');
    expect(result.totalUsage).toEqual({ input_tokens: 12, output_tokens: 3, cache_read_tokens: 2, cache_creation_tokens: 1 });
    expect(result.messages).toEqual(messages);
  });

  test('returns refusal without invoking any tool handler', async () => {
    let handlerCalls = 0;
    const result = await Effect.runPromise(Effect.gen(function*() {
      return yield* (yield* AiGateway).toolLoop({
        initialMessages: [],
        tools: [],
        toolHandlers: new Map([['mutate', { execute: () => Effect.sync(() => { handlerCalls += 1; }) }]]),
      });
    }).pipe(Effect.provide(makeGatewayTestLayer({
      provider: { toolLoop: async () => ({ finalText: 'I cannot help', totalTurns: 1, totalUsage: emptyUsage, stopReason: 'refusal', messages: [] }) },
    }))));

    expect(result.stopReason).toBe('refusal');
    expect(handlerCalls).toBe(0);
  });

  test('preserves a declared callback failure instead of remapping it as provider failure', async () => {
    const callbackFailure = { _tag: 'ToolPersistenceFailed' as const };
    const failure = await Effect.runPromise(Effect.flip(Effect.gen(function*() {
      return yield* (yield* AiGateway).toolLoop<typeof callbackFailure>({ initialMessages: [], tools: [], toolHandlers: new Map() });
    }).pipe(Effect.provide(makeGatewayTestLayer({
      provider: { toolLoop: async () => { throw new AiGatewayCallbackError(callbackFailure); } },
    })))));

    expect(failure).toBe(callbackFailure);
  });
});
