import { Layer, Redacted } from 'effect';

import { AiProviderAdapter, makeAiGatewayLayer } from './gateway.ts';
import type {
  ChatOpts,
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
      expand: async (_config, query, signal) => {
        if (signal.aborted) throw signal.reason;
        return provider.expand(query);
      },
      toolLoop: async (_config, options, signal) => {
        const request = { ...options, abortSignal: signal } as unknown as ToolLoopOpts;
        return provider.toolLoop(request);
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
