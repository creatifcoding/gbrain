import { Effect, Fiber, Layer, Redacted } from 'effect';

import { AiGatewayCallbackError, AiProviderAdapter, makeAiGatewayLayer } from './gateway.ts';
import type {
  ChatBlock,
  ChatOpts,
  ChatResult,
  EmbedOpts,
  RerankInput,
  ToolLoopOpts,
} from './gateway-contract.ts';
import type { AIGatewayConfig, EmbedMultimodalOpts, MultimodalInput } from './types.ts';
import { makeAiProviderAdapter, type AiProviderAdapterConfig } from './provider-adapter.ts';

function providerConfig(config: AIGatewayConfig): AiProviderAdapterConfig {
  return {
    embedding_model: config.embedding_model,
    embedding_dimensions: config.embedding_dimensions,
    embedding_multimodal_model: config.embedding_multimodal_model,
    expansion_model: config.expansion_model,
    chat_model: config.chat_model,
    reranker_model: config.reranker_model,
    chat_fallback_chain: config.chat_fallback_chain,
    base_urls: config.base_urls,
    // The unredaction is deliberately confined to this provider/SDK edge.
    env: Redacted.value(config.credentials),
  };
}

/**
 * Provider/SDK operations are constructed inside the Layer scope, making their
 * model cache and adaptive embedding state private to one gateway instance.
 */
export function makeAiProviderAdapterLive(config: AIGatewayConfig) {
  return Layer.sync(AiProviderAdapter, () => {
    const provider = makeAiProviderAdapter(providerConfig(config));
    return {
      embed: async (_config, texts, options, signal) => {
        const request = { ...options, abortSignal: signal } as unknown as EmbedOpts;
        return provider.embed([...texts], request);
      },
      embedMultimodal: async (_config, inputs, options, signal) => {
        const request = { ...options, abortSignal: signal } as EmbedMultimodalOpts;
        return provider.embedMultimodal([...inputs], request);
      },
      chat: async (_config, options, signal) => {
        const request = { ...options, abortSignal: signal } as unknown as ChatOpts;
        return provider.chat(request);
      },
      expand: async (_config, query, signal) => provider.expand(query, signal),
      toolLoop: async (_config, options, signal) => {
        const runCallback = async <A>(effect: Effect.Effect<A, unknown, never>): Promise<A> => {
          const fiber = Effect.runFork(effect);
          const interrupt = () => {
            Effect.runFork(Fiber.interrupt(fiber));
          };
          signal.addEventListener('abort', interrupt, { once: true });
          try {
            return await Effect.runPromise(Fiber.join(fiber));
          } catch (error) {
            throw new AiGatewayCallbackError(error);
          } finally {
            signal.removeEventListener('abort', interrupt);
          }
        };
        const onAssistantTurn = options.onAssistantTurn;
        const onToolCallStart = options.onToolCallStart;
        const onToolCallComplete = options.onToolCallComplete;
        const onToolCallFailed = options.onToolCallFailed;
        const onHeartbeat = options.onHeartbeat;
        const request = {
          ...options,
          abortSignal: signal,
          toolHandlers: new Map(
            [...options.toolHandlers].map(([name, handler]) => [
              name,
              {
                idempotent: handler.idempotent,
                execute: (input: unknown) => runCallback(handler.execute(input)),
              },
            ]),
          ),
          onAssistantTurn: onAssistantTurn
            ? (turnIdx: number, messageIdx: number, blocks: ReadonlyArray<ChatBlock>, usage: ChatResult['usage'], model: string) =>
              runCallback(onAssistantTurn(turnIdx, messageIdx, blocks, usage, model))
            : undefined,
          onToolCallStart: onToolCallStart
            ? (turnIdx: number, messageIdx: number, ordinal: number, toolName: string, input: unknown, providerToolCallId: string) =>
              runCallback(onToolCallStart(turnIdx, messageIdx, ordinal, toolName, input, providerToolCallId))
            : undefined,
          onToolCallComplete: onToolCallComplete
            ? (gbrainToolUseId: string, output: unknown) => runCallback(onToolCallComplete(gbrainToolUseId, output))
            : undefined,
          onToolCallFailed: onToolCallFailed
            ? (gbrainToolUseId: string, error: string) => runCallback(onToolCallFailed(gbrainToolUseId, error))
            : undefined,
          onHeartbeat: onHeartbeat
            ? (event: string, data: Readonly<Record<string, unknown>>) => runCallback(onHeartbeat(event, data))
            : undefined,
        };
        return provider.toolLoop(request as never);
      },
      rerank: async (_config, input, signal) => {
        const request = { ...input, signal } as unknown as RerankInput;
        return provider.rerank(request);
      },
    };
  });
}


/** Complete production gateway composition; command and runtime roots provide this layer. */
export function makeAiGatewayLiveLayer(config: AIGatewayConfig) {
  return makeAiGatewayLayer(config).pipe(
    Layer.provide(makeAiProviderAdapterLive(config)),
  );
}
export type { ChatOpts, EmbedOpts, RerankInput, ToolLoopOpts, MultimodalInput };
