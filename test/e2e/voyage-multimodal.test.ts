import { Effect } from 'effect';
import { describe, expect, test } from 'bun:test';

import { AiGateway } from '../../src/core/ai/gateway.ts';
import { makeGatewaySdkTestLayer } from '../helpers/ai-gateway.ts';

const key = process.env.VOYAGE_API_KEY;

function embedImage(data: string) {
  return Effect.gen(function*() {
    return yield* (yield* AiGateway).embedMultimodal([{ kind: 'image_base64', data, mime: 'image/png' }]);
  });
}

describe.if(Boolean(key))('voyage-multimodal-3 (real API, gated VOYAGE_API_KEY)', () => {
  test('embeds the tiny PNG fixture into a 1024-dim vector', async () => {
    const data = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNgAAIAAAUAAarVyFEAAAAASUVORK5CYII=';
    const output = await Effect.runPromise(embedImage(data).pipe(Effect.provide(makeGatewaySdkTestLayer({
      embedding_model: 'voyage:voyage-multimodal-3',
      embedding_dimensions: 1024,
      credentials: { VOYAGE_API_KEY: key ?? '' },
    }))));
    expect(output).toHaveLength(1);
    expect(output[0]).toBeInstanceOf(Float32Array);
    expect(output[0]?.length).toBe(1024);
    expect(output[0] && Array.from(output[0]).some(value => value !== 0)).toBe(true);
  }, 60_000);
});

if (!key) test.skip('voyage-multimodal-3 E2E skipped (VOYAGE_API_KEY unset)', () => {});
