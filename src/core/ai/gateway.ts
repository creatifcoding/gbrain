import { Context, Effect, Layer, Redacted, Schedule } from 'effect';

import { AiError } from '../effect/errors.ts';
import { BudgetTrackerService } from '../budget/budget-tracker.ts';
import { getRecipe } from './recipes/index.ts';
import { parseModelId, resolveRecipe } from './model-resolver.ts';
import type {
  AIGatewayConfig,
  EmbedMultimodalOpts,
  MultimodalInput,
  ParsedModelId,
  Recipe,
  TouchpointKind,
} from './types.ts';
import type {
  ChatOpts,
  ChatResult,
  EmbedOpts,
  RerankInput,
  RerankResult,
  ToolLoopOpts,
  ToolLoopResult,
} from './gateway-contract.ts';

export type {
  ChatBlock,
  ChatMessage,
  ChatOpts,
  ChatResult,
  ChatToolDef,
  EmbedOpts,
  RerankInput,
  RerankResult,
  ToolHandler,
  ToolLoopOpts,
  ToolLoopReplayState,
  ToolLoopResult,
} from './gateway-contract.ts';
export type { EmbedMultimodalOpts, MultimodalInput } from './types.ts';
export { DEFAULT_EMBEDDING_DIMENSIONS, DEFAULT_EMBEDDING_MODEL } from './defaults.ts';

export interface AiProviderAdapterService {
  readonly embed: (
    config: AIGatewayConfig,
    texts: ReadonlyArray<string>,
    options: Omit<EmbedOpts, 'abortSignal'> | undefined,
    signal: AbortSignal,
  ) => Promise<ReadonlyArray<Float32Array>>;
  readonly embedMultimodal: (
    config: AIGatewayConfig,
    inputs: ReadonlyArray<MultimodalInput>,
    options: Omit<EmbedMultimodalOpts, 'abortSignal'> | undefined,
    signal: AbortSignal,
  ) => Promise<ReadonlyArray<Float32Array>>;
  readonly chat: (
    config: AIGatewayConfig,
    options: Omit<ChatOpts, 'abortSignal'>,
    signal: AbortSignal,
  ) => Promise<ChatResult>;
  readonly expand: (config: AIGatewayConfig, query: string, signal: AbortSignal) => Promise<ReadonlyArray<string>>;
  readonly toolLoop: <E>(
    config: AIGatewayConfig,
    options: ToolLoopOpts<E>,
    signal: AbortSignal,
  ) => Promise<ToolLoopResult>;
  readonly rerank: (
    config: AIGatewayConfig,
    input: Omit<RerankInput, 'signal'>,
    signal: AbortSignal,
  ) => Promise<ReadonlyArray<RerankResult>>;
}

/** The sole raw Promise/provider-SDK boundary for the AI gateway. */
export class AiProviderAdapter extends Context.Service<AiProviderAdapter, AiProviderAdapterService>()(
  '@gbrain/core/ai/AiProviderAdapter',
) {}

export interface AiGatewayService {
  readonly embed: (
    texts: ReadonlyArray<string>,
    options?: Omit<EmbedOpts, 'abortSignal'>,
  ) => Effect.Effect<ReadonlyArray<Float32Array>, AiError>;
  readonly embedMultimodal: (
    inputs: ReadonlyArray<MultimodalInput>,
    options?: Omit<EmbedMultimodalOpts, 'abortSignal'>,
  ) => Effect.Effect<ReadonlyArray<Float32Array>, AiError>;
  readonly embedOne: (text: string) => Effect.Effect<Float32Array, AiError>;
  readonly embedQuery: (
    text: string,
    options?: Omit<EmbedOpts, 'abortSignal'>,
  ) => Effect.Effect<Float32Array, AiError>;
  readonly chat: (options: Omit<ChatOpts, 'abortSignal'>) => Effect.Effect<ChatResult, AiError>;
  readonly expand: (query: string) => Effect.Effect<ReadonlyArray<string>, AiError>;
  readonly toolLoop: <E>(options: ToolLoopOpts<E>) => Effect.Effect<ToolLoopResult, AiError | E>;
  readonly rerank: (input: Omit<RerankInput, 'signal'>) => Effect.Effect<ReadonlyArray<RerankResult>, AiError>;
  readonly isAvailable: (touchpoint: TouchpointKind, modelOverride?: string) => Effect.Effect<boolean>;
  readonly getEmbeddingModel: () => Effect.Effect<string>;
  readonly getEmbeddingDimensions: () => Effect.Effect<number>;
}

export class AiGateway extends Context.Service<AiGateway, AiGatewayService>()(
  '@gbrain/core/ai/AiGateway',
) {}

/** Carries a domain callback failure across the one provider Promise boundary. */
export class AiGatewayCallbackError extends Error {
  readonly callbackError: unknown;

  constructor(callbackError: unknown) {
    super('AI gateway tool-loop callback failed');
    this.name = 'AiGatewayCallbackError';
    this.callbackError = callbackError;
  }
}

/**
 * Pure configuration diagnosis used before entering the provider Effect
 * boundary. Credentials remain redacted while this checks recipe metadata.
 */
export type EmbeddingDiagnosis =
  | { readonly ok: true; readonly model: string; readonly provider: string; readonly recipeId: string }
  | { readonly ok: false; readonly reason: 'no_model_configured' }
  | { readonly ok: false; readonly reason: 'unknown_provider'; readonly model: string; readonly provider: string; readonly message: string }
  | { readonly ok: false; readonly reason: 'no_touchpoint'; readonly model: string; readonly provider: string; readonly recipeId: string }
  | { readonly ok: false; readonly reason: 'user_provided_dims_unset'; readonly model: string; readonly provider: string; readonly recipeId: string }
  | { readonly ok: false; readonly reason: 'missing_env'; readonly model: string; readonly provider: string; readonly recipeId: string; readonly missingEnvVars: ReadonlyArray<string> };

export function diagnoseEmbedding(
  config: AIGatewayConfig,
  modelOverride?: string,
): EmbeddingDiagnosis {
  const model = modelOverride ?? config.embedding_model ?? DEFAULT_EMBEDDING_MODEL;
  if (!model) return { ok: false, reason: 'no_model_configured' };

  let resolved: { readonly parsed: ParsedModelId; readonly recipe: Recipe };
  try {
    resolved = resolveRecipe(model);
  } catch (error) {
    let provider = 'unknown';
    try {
      provider = parseModelId(model).providerId;
    } catch {
      // The malformed model is already represented by the diagnostic below.
    }
    return {
      ok: false,
      reason: 'unknown_provider',
      model,
      provider,
      message: error instanceof Error ? error.message : String(error),
    };
  }

  const embedding = resolved.recipe.touchpoints.embedding;
  if (!embedding) {
    return {
      ok: false,
      reason: 'no_touchpoint',
      model,
      provider: resolved.parsed.providerId,
      recipeId: resolved.recipe.id,
    };
  }
  if ((embedding.user_provided_models === true || embedding.default_dims === 0) && !config.embedding_dimensions) {
    return {
      ok: false,
      reason: 'user_provided_dims_unset',
      model,
      provider: resolved.parsed.providerId,
      recipeId: resolved.recipe.id,
    };
  }

  const credentials = Redacted.value(config.credentials);
  const missingEnvVars = (resolved.recipe.auth_env?.required ?? []).filter((name) => !credentials[name]);
  if (missingEnvVars.length > 0) {
    return {
      ok: false,
      reason: 'missing_env',
      model,
      provider: resolved.parsed.providerId,
      recipeId: resolved.recipe.id,
      missingEnvVars,
    };
  }
  return {
    ok: true,
    model,
    provider: resolved.parsed.providerId,
    recipeId: resolved.recipe.id,
  };
}

const DEFAULT_EMBEDDING_MODEL = 'zeroentropyai:zembed-1';
const DEFAULT_EMBEDDING_DIMENSIONS = 1280;
const CHAT_TIMEOUT_MS = 300_000;
const EMBED_TIMEOUT_MS = 60_000;
const RERANK_TIMEOUT_MS = 5_000;
const RETRY_SCHEDULE = Schedule.recurs(2);

type AiOperation = 'chat' | 'embed' | 'expand' | 'tool_loop' | 'rerank';

function statusFrom(error: unknown): number | undefined {
  if (typeof error !== 'object' || error === null) return undefined;
  if (!('status' in error)) return undefined;
  const status = error.status;
  return typeof status === 'number' ? status : undefined;
}

/**
 * Converts provider failures into a serializable, redaction-safe domain error.
 * Do not retain provider causes: SDK errors frequently retain request headers.
 */
export function toAiError(error: unknown, provider: string, operation: AiOperation): AiError {
  const status = statusFrom(error);
  if (status === 401 || status === 403) {
    return new AiError({ reason: 'authentication_failed', provider, operation, retryable: false });
  }
  if (status === 413) {
    return new AiError({ reason: 'payload_too_large', provider, operation, retryable: false });
  }
  if (status === 429) {
    return new AiError({ reason: 'rate_limited', provider, operation, retryable: true });
  }
  if (status !== undefined && status >= 500) {
    return new AiError({ reason: 'network_failure', provider, operation, retryable: true });
  }
  if (error instanceof DOMException && error.name === 'AbortError') {
    return new AiError({ reason: 'timeout', provider, operation, retryable: true });
  }
  if (error instanceof Error && /timeout|abort/i.test(error.name)) {
    return new AiError({ reason: 'timeout', provider, operation, retryable: true });
  }
  return new AiError({ reason: 'invalid_response', provider, operation, retryable: false });
}

function providerId(config: AIGatewayConfig, model: string | undefined): string {
  const configured = model ?? config.chat_model ?? config.embedding_model;
  return configured?.split(':', 1)[0] ?? 'unconfigured';
}

function callProvider<A>(
  provider: string,
  operation: AiOperation,
  timeoutMs: number,
  call: (signal: AbortSignal) => Promise<A>,
): Effect.Effect<A, AiError> {
  return Effect.tryPromise({
    try: call,
    catch: (error) => toAiError(error, provider, operation),
  }).pipe(
    Effect.retry(RETRY_SCHEDULE),
    Effect.timeout(timeoutMs),
    Effect.catchTag('TimeoutError', () =>
      Effect.fail(new AiError({ reason: 'timeout', provider, operation, retryable: true })),
    ),
  );
}

type ProviderTouchpointKind = keyof Recipe['touchpoints'];

function isProviderTouchpoint(touchpoint: TouchpointKind): touchpoint is ProviderTouchpointKind {
  return touchpoint === 'embedding'
    || touchpoint === 'expansion'
    || touchpoint === 'chat'
    || touchpoint === 'reranker';
}

function configuredFor(config: AIGatewayConfig, touchpoint: TouchpointKind, modelOverride?: string): boolean {
  const model = modelOverride ?? (
    touchpoint === 'embedding' ? config.embedding_model
      : touchpoint === 'expansion' ? config.expansion_model
      : touchpoint === 'chat' ? config.chat_model
      : touchpoint === 'reranker' ? config.reranker_model
      : undefined
  );
  if (!model) return false;
  const provider = model.split(':', 1)[0];
  const recipe = provider ? getRecipe(provider) : undefined;
  if (!recipe || !isProviderTouchpoint(touchpoint) || !recipe.touchpoints[touchpoint]) return false;
  const credentialNames = recipe.auth_env?.required ?? [];
  const credentials = Redacted.value(config.credentials);
  return credentialNames.every((name) => Boolean(credentials[name])) || credentialNames.length === 0;
}

/**
 * Builds an isolated gateway layer. All cache, retry, and cancellation state is
 * scoped to this layer; there is intentionally no configure/reset singleton.
 */
export function makeAiGatewayLayer(config: AIGatewayConfig): Layer.Layer<AiGateway, never, AiProviderAdapter | BudgetTrackerService> {
  return Layer.effect(
    AiGateway,
    Effect.gen(function*() {
      const adapter = yield* AiProviderAdapter;
      yield* BudgetTrackerService;
      const embeddingModel = config.embedding_model ?? DEFAULT_EMBEDDING_MODEL;
      const embeddingDimensions = config.embedding_dimensions ?? DEFAULT_EMBEDDING_DIMENSIONS;

      const embedAdaptive = (
        texts: ReadonlyArray<string>,
        options: Omit<EmbedOpts, 'abortSignal'> | undefined,
      ): Effect.Effect<ReadonlyArray<Float32Array>, AiError> => {
        const provider = providerId(config, options?.embeddingModel ?? embeddingModel);
        return callProvider(provider, 'embed', EMBED_TIMEOUT_MS, (signal) =>
          adapter.embed(config, texts, options, signal),
        ).pipe(Effect.matchEffect({
          onFailure: (error) => {
            if (error.reason !== 'payload_too_large' || texts.length < 2) return Effect.fail(error);
            const midpoint = Math.ceil(texts.length / 2);
            return Effect.zipWith(
              embedAdaptive(texts.slice(0, midpoint), options),
              embedAdaptive(texts.slice(midpoint), options),
              (left, right) => [...left, ...right],
            );
          },
          onSuccess: Effect.succeed,
        }));
      };

      const embed = Effect.fn('AiGateway.embed')(function*(
        texts: ReadonlyArray<string>,
        options?: Omit<EmbedOpts, 'abortSignal'>,
      ) {
        if (texts.length === 0) return [];
        return yield* embedAdaptive(texts, options);
      });

      const embedOne = Effect.fn('AiGateway.embedOne')(function*(text: string) {
        const vectors = yield* embed([text]);
        const vector = vectors[0];
        if (vector === undefined) {
          return yield* Effect.fail(new AiError({
            reason: 'invalid_response',
            provider: providerId(config, embeddingModel),
            operation: 'embed',
            retryable: false,
          }));
        }
        return vector;
      });

      const embedMultimodal = Effect.fn('AiGateway.embedMultimodal')(function*(
        inputs: ReadonlyArray<MultimodalInput>,
        options?: Omit<EmbedMultimodalOpts, 'abortSignal'>,
      ) {
        if (inputs.length === 0) return [];
        const provider = providerId(config, config.embedding_multimodal_model ?? embeddingModel);
        return yield* callProvider(provider, 'embed', EMBED_TIMEOUT_MS, (signal) =>
          adapter.embedMultimodal(config, inputs, options, signal),
        );
      });

      const embedQuery = Effect.fn('AiGateway.embedQuery')(function*(
        text: string,
        options?: Omit<EmbedOpts, 'abortSignal'>,
      ) {
        const vectors = yield* embed([text], { ...options, inputType: options?.inputType ?? 'query' });
        const vector = vectors[0];
        if (vector === undefined) {
          return yield* Effect.fail(new AiError({
            reason: 'invalid_response',
            provider: providerId(config, options?.embeddingModel ?? embeddingModel),
            operation: 'embed',
            retryable: false,
          }));
        }
        return vector;
      });

      const chat = Effect.fn('AiGateway.chat')(function*(options: Omit<ChatOpts, 'abortSignal'>) {
        const provider = providerId(config, options.model);
        return yield* callProvider(provider, 'chat', CHAT_TIMEOUT_MS, (signal) => adapter.chat(config, options, signal));
      });

      const expand = Effect.fn('AiGateway.expand')(function*(query: string) {
        if (!query.trim()) return [query];
        const provider = providerId(config, config.expansion_model);
        return yield* callProvider(provider, 'expand', CHAT_TIMEOUT_MS, (signal) => adapter.expand(config, query, signal));
      });

      const toolLoop = <E>(options: ToolLoopOpts<E>): Effect.Effect<ToolLoopResult, AiError | E> => {
        const provider = providerId(config, options.model);
        return Effect.tryPromise({
          try: (signal) => adapter.toolLoop(config, options, signal),
          catch: (error) => error instanceof AiGatewayCallbackError ? error : toAiError(error, provider, 'tool_loop'),
        }).pipe(
          Effect.timeout(CHAT_TIMEOUT_MS),
          Effect.catchTag('TimeoutError', () =>
            Effect.fail(new AiError({ reason: 'timeout', provider, operation: 'tool_loop', retryable: true })),
          ),
          Effect.catchIf(
            (error): error is AiGatewayCallbackError => error instanceof AiGatewayCallbackError,
            (error) => Effect.fail(error.callbackError as E),
          ),
        );
      };

      const rerank = Effect.fn('AiGateway.rerank')(function*(input: Omit<RerankInput, 'signal'>) {
        const provider = providerId(config, input.model ?? config.reranker_model);
        return yield* callProvider(provider, 'rerank', input.timeoutMs ?? RERANK_TIMEOUT_MS, (signal) =>
          adapter.rerank(config, input, signal),
        );
      });

      return AiGateway.of({
        embed,
        embedOne,
        embedMultimodal,
        embedQuery,
        chat,
        expand,
        toolLoop,
        rerank,
        isAvailable: (touchpoint, modelOverride) => Effect.sync(() => configuredFor(config, touchpoint, modelOverride)),
        getEmbeddingModel: () => Effect.succeed(embeddingModel),
        getEmbeddingDimensions: () => Effect.succeed(embeddingDimensions),
      });
    }),
  );
}
