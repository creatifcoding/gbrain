import { Effect, Schema } from 'effect';

import type { ChatOpts, ChatResult } from '../ai/gateway.ts';

export type FitStrategy = 'batch' | 'summarize';

type ChatFn<E, R> = (opts: ChatOpts) => Effect.Effect<ChatResult, E, R>;

export interface FitOptions<T, E = never, R = never> {
  readonly items: ReadonlyArray<T>;
  readonly strategy: FitStrategy;
  readonly maxTokensPerCall: number;
  readonly estimateTokens: (item: T) => number;
  readonly embedFn?: (text: string) => Effect.Effect<Float32Array, E, R>;
  readonly chatFn?: ChatFn<E, R>;
  readonly itemToText?: (item: T) => string;
  readonly summaryToItem?: (summary: string, cluster: ReadonlyArray<T>) => T;
  readonly parallelism?: number;
  readonly min_success_ratio?: number;
  readonly summarizeModel?: string;
}

export interface FitResult<T> {
  readonly fitted: ReadonlyArray<T>;
  readonly strategy: FitStrategy;
  readonly dropped: number;
  readonly success_ratio: number;
  readonly degraded: boolean;
  readonly usage?: ChatResult['usage'];
}

export class PayloadFitterConfigurationError extends Schema.TaggedErrorClass<PayloadFitterConfigurationError>()(
  'PayloadFitterConfigurationError',
  { message: Schema.String },
) {}

const DEFAULT_PARALLELISM = 4;
const DEFAULT_MIN_SUCCESS_RATIO = 0.75;

/**
 * Fits a payload without introducing a Promise boundary. The caller supplies
 * scoped gateway effects, so gateway cancellation and budget context flow into
 * both embedding and summarization work.
 */
export const fit = Effect.fn('PayloadFitter.fit')(<T, E, R>(
  opts: FitOptions<T, E, R>,
): Effect.Effect<FitResult<T>, PayloadFitterConfigurationError | E, R> => {
  if (opts.strategy === 'batch') return Effect.succeed(fitBatch(opts));
  if (opts.strategy !== 'summarize') {
    return Effect.fail(new PayloadFitterConfigurationError({ message: 'Unknown payload fitting strategy' }));
  }
  return fitSummarize(opts);
});

function fitBatch<T, E, R>(opts: FitOptions<T, E, R>): FitResult<T> {
  const dropped = opts.items.filter((item) => opts.estimateTokens(item) > opts.maxTokensPerCall).length;
  return {
    fitted: [...opts.items],
    strategy: 'batch',
    dropped,
    success_ratio: opts.items.length === 0 ? 1 : (opts.items.length - dropped) / opts.items.length,
    degraded: false,
  };
}

function fitSummarize<T, E, R>(
  opts: FitOptions<T, E, R>,
): Effect.Effect<FitResult<T>, PayloadFitterConfigurationError | E, R> {
  const { embedFn, chatFn, itemToText, summaryToItem } = opts;
  if (!embedFn || !chatFn || !itemToText || !summaryToItem) {
    return Effect.fail(
      new PayloadFitterConfigurationError({
        message: "strategy='summarize' requires embedFn, chatFn, itemToText, and summaryToItem",
      }),
    );
  }
  if (opts.items.length === 0) {
    return Effect.succeed({ fitted: [], strategy: 'summarize', dropped: 0, success_ratio: 1, degraded: false });
  }

  const parallelism = Math.max(1, opts.parallelism ?? DEFAULT_PARALLELISM);
  const texts = opts.items.map(itemToText);
  return Effect.gen(function* () {
    const embeddings = yield* Effect.forEach(texts, embedFn, { concurrency: parallelism });
    const clusters = cluster(opts.items, embeddings);
    const settled = yield* Effect.forEach(
      clusters,
      (group) => Effect.exit(summarizeCluster(group, texts, chatFn, opts.summarizeModel)),
      { concurrency: parallelism },
    );

    const fitted: T[] = [];
    let failed = 0;
    let inputTokens = 0;
    let outputTokens = 0;
    let cacheReadTokens = 0;
    let cacheCreationTokens = 0;
    for (let index = 0; index < settled.length; index += 1) {
      const outcome = settled[index];
      if (outcome._tag !== 'Success') {
        failed += 1;
        continue;
      }
      const group = clusters[index];
      fitted.push(summaryToItem(outcome.value.summary, group.map((itemIndex) => opts.items[itemIndex])));
      inputTokens += outcome.value.usage.input_tokens;
      outputTokens += outcome.value.usage.output_tokens;
      cacheReadTokens += outcome.value.usage.cache_read_tokens ?? 0;
      cacheCreationTokens += outcome.value.usage.cache_creation_tokens ?? 0;
    }

    const succeeded = clusters.length - failed;
    const successRatio = clusters.length === 0 ? 1 : succeeded / clusters.length;
    return {
      fitted,
      strategy: 'summarize' as const,
      dropped: failed,
      success_ratio: successRatio,
      degraded: successRatio < (opts.min_success_ratio ?? DEFAULT_MIN_SUCCESS_RATIO),
      usage: {
        input_tokens: inputTokens,
        output_tokens: outputTokens,
        cache_read_tokens: cacheReadTokens,
        cache_creation_tokens: cacheCreationTokens,
      },
    };
  });
}

interface SummarizeOutcome {
  readonly summary: string;
  readonly usage: ChatResult['usage'];
}

function summarizeCluster<E, R>(
  group: ReadonlyArray<number>,
  texts: ReadonlyArray<string>,
  chat: ChatFn<E, R>,
  model: string | undefined,
): Effect.Effect<SummarizeOutcome, E, R> {
  const lines = group.map((index) => `- ${texts[index]}`).join('\n');
  const prompt = `Summarize the following items in ~3 sentences capturing the load-bearing themes. Do not paraphrase verbatim.\n\n${lines}`;
  return chat({ model, messages: [{ role: 'user', content: prompt }], maxTokens: 400 }).pipe(
    Effect.map((result) => ({ summary: result.text.trim(), usage: result.usage })),
  );
}

function cluster<T>(items: ReadonlyArray<T>, embeddings: ReadonlyArray<Float32Array>): Array<Array<number>> {
  const count = Math.max(1, Math.ceil(items.length / 4));
  const clusterSize = Math.ceil(items.length / count);
  const claimed = new Set<number>();
  const clusters: Array<Array<number>> = [];
  for (let clusterIndex = 0; clusterIndex < count && claimed.size < items.length; clusterIndex += 1) {
    const seed = items.findIndex((_, index) => !claimed.has(index));
    if (seed < 0) break;
    claimed.add(seed);
    const group = [seed];
    const candidates = items
      .map((_, index) => index)
      .filter((index) => index !== seed && !claimed.has(index))
      .map((index) => ({ index, similarity: cosine(embeddings[seed], embeddings[index]) }))
      .sort((left, right) => right.similarity - left.similarity);
    for (const candidate of candidates) {
      if (group.length >= clusterSize) break;
      claimed.add(candidate.index);
      group.push(candidate.index);
    }
    clusters.push(group);
  }
  return clusters;
}

function cosine(left: Float32Array, right: Float32Array): number {
  const length = Math.min(left.length, right.length);
  let dot = 0;
  let leftMagnitude = 0;
  let rightMagnitude = 0;
  for (let index = 0; index < length; index += 1) {
    dot += left[index] * right[index];
    leftMagnitude += left[index] * left[index];
    rightMagnitude += right[index] * right[index];
  }
  return leftMagnitude === 0 || rightMagnitude === 0 ? 0 : dot / (Math.sqrt(leftMagnitude) * Math.sqrt(rightMagnitude));
}
