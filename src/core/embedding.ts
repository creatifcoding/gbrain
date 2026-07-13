import { Effect } from 'effect';
import { AiError } from './effect/errors.ts';

import { AiGateway } from './ai/gateway.ts';
import type { EmbedMultimodalOpts, MultimodalBatchResult, MultimodalInput } from './ai/types.ts';
import { lookupEmbeddingPrice } from './embedding-pricing.ts';

export type { EmbedMultimodalOpts, MultimodalBatchResult, MultimodalInput } from './ai/types.ts';

/** Embed one document-side text through the scoped AI gateway. */
export const embed = Effect.fn('Embedding.embed')(function*(text: string) {
  const gateway = yield* AiGateway;
  return yield* gateway.embedOne(text);
});

/** Embed one query-side text through the scoped AI gateway. */
export const embedQuery = Effect.fn('Embedding.embedQuery')(function*(
  text: string,
  options?: { readonly embeddingModel?: string; readonly dimensions?: number },
) {
  const gateway = yield* AiGateway;
  return yield* gateway.embedQuery(text, { ...options, inputType: 'query' });
});

export const embedMultimodal = Effect.fn('Embedding.embedMultimodal')(function*(
  inputs: ReadonlyArray<MultimodalInput>,
  options?: EmbedMultimodalOpts,
) {
  const gateway = yield* AiGateway;
  return yield* gateway.embedMultimodal(inputs, options);
});
export const embedQueryMultimodal = Effect.fn('Embedding.embedQueryMultimodal')(function*(text: string) {
  const vectors = yield* embedMultimodal([{ kind: 'text', text }], { inputType: 'query' });
  const vector = vectors[0];
  if (vector === undefined) {
    return yield* Effect.fail(new AiError({
      reason: 'invalid_response',
      provider: 'unconfigured',
      operation: 'embed',
      retryable: false,
    }));
  }
  return vector;
});

export const embedQueryMultimodalImage = Effect.fn('Embedding.embedQueryMultimodalImage')(function*(
  input: { readonly data: string; readonly mime: string },
) {
  const vectors = yield* embedMultimodal([{ kind: 'image_base64', ...input }], { inputType: 'query' });
  const vector = vectors[0];
  if (vector === undefined) {
    return yield* Effect.fail(new AiError({
      reason: 'invalid_response',
      provider: 'unconfigured',
      operation: 'embed',
      retryable: false,
    }));
  }
  return vector;
});

/** Partial-failure representation for batch consumers that can persist progress. */
export const embedMultimodalSafe = Effect.fn('Embedding.embedMultimodalSafe')(function*(
  inputs: ReadonlyArray<MultimodalInput>,
  options?: EmbedMultimodalOpts,
) {
  return yield* embedMultimodal(inputs, options).pipe(Effect.match({
    onFailure: () => ({
      embeddings: Array.from({ length: inputs.length }),
      failedIndices: inputs.map((_, index) => index),
    } satisfies MultimodalBatchResult),
    onSuccess: (embeddings) => ({
      embeddings: [...embeddings],
      failedIndices: [],
    } satisfies MultimodalBatchResult),
  }));
});

export interface EmbedBatchOptions {
  readonly onBatchComplete?: (done: number, total: number) => void;
  readonly maxRetries?: number;
}

const BATCH_SIZE = 100;

/**
 * Sequential paginator preserves input order and gives callers deterministic
 * progress boundaries while the gateway owns provider retry/cancellation.
 */
export const embedBatch = Effect.fn('Embedding.embedBatch')(function*(
  texts: ReadonlyArray<string>,
  options: EmbedBatchOptions = {},
) {
  if (texts.length === 0) return [];
  const gateway = yield* AiGateway;
  const vectors: Array<Float32Array> = [];
  for (let offset = 0; offset < texts.length; offset += BATCH_SIZE) {
    const batch = yield* gateway.embed(texts.slice(offset, offset + BATCH_SIZE), { maxRetries: options.maxRetries });
    vectors.push(...batch);
    options.onBatchComplete?.(vectors.length, texts.length);
  }
  return vectors;
});

export const getEmbeddingModelName = Effect.fn('Embedding.getEmbeddingModelName')(function*() {
  const gateway = yield* AiGateway;
  const configured = yield* gateway.getEmbeddingModel();
  return configured.split(':').slice(1).join(':') || 'text-embedding-3-large';
});

export const getEmbeddingDimensions = Effect.fn('Embedding.getEmbeddingDimensions')(function*() {
  const gateway = yield* AiGateway;
  return yield* gateway.getEmbeddingDimensions();
});

export const currentEmbeddingPricePerMTok = Effect.fn('Embedding.currentPrice')(function*() {
  const gateway = yield* AiGateway;
  const model = yield* gateway.getEmbeddingModel();
  const price = lookupEmbeddingPrice(model);
  return price.kind === 'known' ? price.pricePerMTok : 0.13;
});

export const estimateEmbeddingCostUsd = Effect.fn('Embedding.estimateCost')(function*(tokens: number) {
  return (tokens / 1_000_000) * (yield* currentEmbeddingPricePerMTok());
});

export const currentEmbeddingSignature = Effect.fn('Embedding.currentSignature')(function*() {
  const gateway = yield* AiGateway;
  return `${yield* gateway.getEmbeddingModel()}:${yield* gateway.getEmbeddingDimensions()}`;
});

export type SyncEmbedMode = 'deferred' | 'inline';

export function willEmbedSynchronously(opts: {
  readonly v2Enabled: boolean;
  readonly serialFlag: boolean;
  readonly noEmbed: boolean;
}): SyncEmbedMode {
  return opts.v2Enabled && !opts.serialFlag && !opts.noEmbed ? 'deferred' : opts.noEmbed ? 'deferred' : 'inline';
}

export function shouldBlockSync(
  costUsd: number,
  floorUsd: number,
  mode: SyncEmbedMode,
  posture: 'gated' | 'tokenmax' = 'gated',
): boolean {
  return posture !== 'tokenmax' && mode === 'inline' && costUsd > floorUsd;
}

export const EMBEDDING_MODEL = 'text-embedding-3-large';
export const EMBEDDING_DIMENSIONS = 1536;
export const EMBEDDING_COST_PER_1K_TOKENS = 0.00013;
