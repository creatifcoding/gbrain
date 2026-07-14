import { Effect } from 'effect';
import { describe, expect, test } from 'bun:test';

import type { AiGateway, AiProviderAdapterService } from '../src/core/ai/gateway.ts';
import type { EmbedMultimodalOpts, MultimodalInput } from '../src/core/ai/types.ts';
import {
  embedMultimodal,
  embedMultimodalSafe,
  embedQueryMultimodal,
  embedQueryMultimodalImage,
} from '../src/core/embedding.ts';
import { runGatewayTest } from './helpers/ai-gateway.ts';

function vectors(count: number, dimensions = 1024): ReadonlyArray<Float32Array> {
  return Array.from({ length: count }, (_, index) => new Float32Array(dimensions).fill((index + 1) / 10));
}

function image(data = 'fake'): MultimodalInput {
  return { kind: 'image_base64', data: Buffer.from(data).toString('base64'), mime: 'image/jpeg' };
}

function run<T>(
  program: Effect.Effect<T, unknown, AiGateway>,
  embedMultimodalOverride: AiProviderAdapterService['embedMultimodal'],
): Promise<T> {
  return runGatewayTest(program, {
    config: {
      embedding_model: 'voyage:voyage-multimodal-3',
      embedding_dimensions: 1024,
      credentials: { VOYAGE_API_KEY: 'test-key' },
    },
    provider: { embedMultimodal: embedMultimodalOverride },
  });
}

describe('Voyage multimodal — scoped adapter inputs', () => {
  test('passes text content to the provider', async () => {
    let received: ReadonlyArray<MultimodalInput> = [];
    const result = await run(embedMultimodal([{ kind: 'text', text: 'hello world' }]), async (_config, inputs) => {
      received = inputs;
      return vectors(inputs.length);
    });
    expect(result[0]).toBeInstanceOf(Float32Array);
    expect(received).toEqual([{ kind: 'text', text: 'hello world' }]);
  });

  test('preserves query input type', async () => {
    let options: EmbedMultimodalOpts | undefined;
    await run(embedMultimodal([{ kind: 'text', text: 'q' }], { inputType: 'query' }), async (_config, inputs, received) => {
      options = received;
      return vectors(inputs.length);
    });
    expect(options?.inputType).toBe('query');
  });

  test('leaves omitted input type for the provider default', async () => {
    let options: EmbedMultimodalOpts | undefined;
    await run(embedMultimodal([image()]), async (_config, inputs, received) => {
      options = received;
      return vectors(inputs.length);
    });
    expect(options?.inputType).toBeUndefined();
  });

  test('preserves mixed text and image ordering', async () => {
    let received: ReadonlyArray<MultimodalInput> = [];
    await run(embedMultimodal([{ kind: 'text', text: 'hello' }, image()]), async (_config, inputs) => {
      received = inputs;
      return vectors(inputs.length);
    });
    expect(received.map(input => input.kind)).toEqual(['text', 'image_base64']);
  });
});

describe('multimodal query helpers', () => {
  test('text helper requests query embedding', async () => {
    let received: ReadonlyArray<MultimodalInput> = [];
    let options: EmbedMultimodalOpts | undefined;
    const vector = await run(embedQueryMultimodal('hackathon photos'), async (_config, inputs, receivedOptions) => {
      received = inputs;
      options = receivedOptions;
      return vectors(1);
    });
    expect(vector.length).toBe(1024);
    expect(received).toEqual([{ kind: 'text', text: 'hackathon photos' }]);
    expect(options?.inputType).toBe('query');
  });

  test('image helper requests query embedding', async () => {
    let received: ReadonlyArray<MultimodalInput> = [];
    let options: EmbedMultimodalOpts | undefined;
    const vector = await run(embedQueryMultimodalImage({ data: 'xyz', mime: 'image/webp' }), async (_config, inputs, receivedOptions) => {
      received = inputs;
      options = receivedOptions;
      return vectors(1);
    });
    expect(vector.length).toBe(1024);
    expect(received).toEqual([{ kind: 'image_base64', data: 'xyz', mime: 'image/webp' }]);
    expect(options?.inputType).toBe('query');
  });
});

describe('embedMultimodalSafe — partial-failure representation', () => {
  test('returns all vectors after a successful provider call', async () => {
    const result = await run(embedMultimodalSafe([image(), image(), image()]), async (_config, inputs) => vectors(inputs.length));
    expect(result.failedIndices).toEqual([]);
    expect(result.embeddings).toHaveLength(3);
    expect(result.embeddings.every(vector => vector instanceof Float32Array)).toBe(true);
  });

  test('does not call the provider for empty input', async () => {
    const result = await run(embedMultimodalSafe([]), async () => {
      throw new Error('provider should not receive empty input');
    });
    expect(result).toEqual({ embeddings: [], failedIndices: [] });
  });

  test('records every index when the provider fails', async () => {
    const result = await run(embedMultimodalSafe([image(), image()]), async () => {
      throw new Error('rate limited');
    });
    expect(result.failedIndices).toEqual([0, 1]);
    expect(result.embeddings).toEqual([undefined, undefined]);
  });
});
