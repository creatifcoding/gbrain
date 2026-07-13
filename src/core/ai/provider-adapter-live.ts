import { Layer, Redacted } from 'effect';

import { AiProviderAdapter } from './gateway.ts';
import type {
  ChatOpts,
  EmbedOpts,
  RerankInput,
  ToolLoopOpts,
} from './gateway-contract.ts';
import type { AIGatewayConfig, EmbedMultimodalOpts, MultimodalInput } from './types.ts';
import * as legacy from './provider-adapter.ts';

function legacyConfig(config: AIGatewayConfig): legacy.LegacyGatewayConfig {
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
 * The one adapter allowed to call Promise-based SDK and fetch APIs. Its input
 * is scoped by `AiGateway`; it does not expose configuration or clients.
 */
export const AiProviderAdapterLive = Layer.succeed(AiProviderAdapter)({
  embed: async (config, texts, options, signal) => {
    legacy.configureGateway(legacyConfig(config));
    const request = { ...options, abortSignal: signal } as unknown as legacy.EmbedOpts;
    return legacy.embed([...texts], request);
  },
  embedMultimodal: async (config, inputs, options, signal) => {
    legacy.configureGateway(legacyConfig(config));
    const request = { ...options, abortSignal: signal } as EmbedMultimodalOpts;
    return legacy.embedMultimodal([...inputs], request);
  },
  chat: async (config, options, signal) => {
    legacy.configureGateway(legacyConfig(config));
    // Legacy SDK declarations require mutable message arrays; the adapter owns
    // this compatibility cast after copying the top-level options object.
    const request = { ...options, abortSignal: signal } as unknown as legacy.ChatOpts;
    return legacy.chat(request);
  },
  expand: async (config, query, signal) => {
    legacy.configureGateway(legacyConfig(config));
    if (signal.aborted) throw signal.reason;
    return legacy.expand(query);
  },
  toolLoop: async (config, options, signal) => {
    legacy.configureGateway(legacyConfig(config));
    const request = { ...options, abortSignal: signal } as unknown as legacy.ToolLoopOpts;
    return legacy.toolLoop(request);
  },
  rerank: async (config, input, signal) => {
    legacy.configureGateway(legacyConfig(config));
    const request = { ...input, signal } as unknown as legacy.RerankInput;
    return legacy.rerank(request);
  },
});

export type { ChatOpts, EmbedOpts, RerankInput, ToolLoopOpts, MultimodalInput };
