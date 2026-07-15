import { Effect } from 'effect';
import { describe, expect, test } from 'bun:test';

import { AiGateway } from '../../src/core/ai/gateway.ts';
import { AiError } from '../../src/core/effect/errors.ts';
import { makeGatewayTestLayer, type GatewayTestLayerOptions } from '../helpers/ai-gateway.ts';

function runEmbed(
  texts: readonly string[],
  provider: GatewayTestLayerOptions['provider'],
) {
  return Effect.runPromise(Effect.gen(function*() {
    return yield* (yield* AiGateway).embed(texts);
  }).pipe(Effect.provide(makeGatewayTestLayer({ provider }))));
}

describe('adaptive embedding at the Effect gateway boundary', () => {
  test('recovers a payload-too-large batch by splitting and retains input order', async () => {
    const calls: string[] = [];
    const output = await runEmbed(['a', 'b', 'c', 'd'], {
      embed: async (_config, texts) => {
        calls.push(texts.join(''));
        if (texts.length > 1) throw { status: 413 };
        return [Float32Array.of(texts[0]!.charCodeAt(0))];
      },
    });

    expect(output.map((vector) => vector[0])).toEqual([97, 98, 99, 100]);
    expect(calls).toEqual(['abcd', 'abcd', 'abcd', 'ab', 'ab', 'ab', 'a', 'b', 'cd', 'cd', 'cd', 'c', 'd']);
  });

  test('does not partition a provider success path', async () => {
    const calls: readonly string[][] = [];
    const output = await runEmbed(Array.from({ length: 100 }, (_, index) => `text-${index}`), {
      embed: async (_config, texts) => {
        (calls as string[][]).push([...texts]);
        return texts.map((_, index) => Float32Array.of(index));
      },
    });

    expect(calls).toHaveLength(1);
    expect(output).toHaveLength(100);
  });

  test('maps a terminal token-limit response to the public payload error', async () => {
    const failure = await Effect.runPromise(Effect.flip(Effect.gen(function*() {
      return yield* (yield* AiGateway).embed(['only-one']);
    }).pipe(Effect.provide(makeGatewayTestLayer({
      provider: { embed: async () => Promise.reject({ status: 413 }) },
    })))));

    expect(failure).toBeInstanceOf(AiError);
    if (failure instanceof AiError) {
      expect(failure.reason).toBe('payload_too_large');
      expect(failure.operation).toBe('embed');
    }
  });
});
