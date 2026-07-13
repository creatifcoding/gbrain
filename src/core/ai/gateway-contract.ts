export interface EmbedOpts {
  readonly maxRetries?: number;
  readonly inputType?: 'query' | 'document';
  readonly embeddingModel?: string;
  readonly dimensions?: number;
  readonly abortSignal?: AbortSignal;
}

export type ChatRole = 'system' | 'user' | 'assistant' | 'tool';
export type ChatBlock =
  | { readonly type: 'text'; readonly text: string }
  | { readonly type: 'tool-call'; readonly toolCallId: string; readonly toolName: string; readonly input: unknown }
  | { readonly type: 'tool-result'; readonly toolCallId: string; readonly toolName: string; readonly output: unknown; readonly isError?: boolean };

export interface ChatMessage {
  readonly role: ChatRole;
  readonly content: string | ReadonlyArray<ChatBlock>;
}

export interface ChatToolDef {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Readonly<Record<string, unknown>>;
}

export interface ChatResult {
  readonly text: string;
  readonly blocks: ReadonlyArray<ChatBlock>;
  readonly stopReason: 'end' | 'tool_calls' | 'length' | 'refusal' | 'content_filter' | 'other';
  readonly usage: {
    readonly input_tokens: number;
    readonly output_tokens: number;
    readonly cache_read_tokens: number;
    readonly cache_creation_tokens: number;
  };
  readonly model: string;
  readonly providerId: string;
  readonly providerMetadata?: Readonly<Record<string, unknown>>;
}

export interface ChatOpts {
  readonly model?: string;
  readonly system?: string;
  readonly messages: ReadonlyArray<ChatMessage>;
  readonly tools?: ReadonlyArray<ChatToolDef>;
  readonly maxTokens?: number;
  readonly abortSignal?: AbortSignal;
  readonly cacheSystem?: boolean;
}

export interface ToolHandler {
  readonly idempotent?: boolean;
  readonly execute: (input: unknown, signal: AbortSignal) => Promise<unknown>;
}

export type ToolLoopStopReason = 'end' | 'max_turns' | 'refusal' | 'content_filter' | 'aborted' | 'unrecoverable';

export interface ToolLoopOpts {
  readonly model?: string;
  readonly system?: string;
  readonly initialMessages: ReadonlyArray<ChatMessage>;
  readonly tools: ReadonlyArray<ChatToolDef>;
  readonly toolHandlers: ReadonlyMap<string, ToolHandler>;
  readonly maxTurns?: number;
  readonly maxTokens?: number;
  readonly abortSignal?: AbortSignal;
  readonly cacheSystem?: boolean;
}

export interface ToolLoopResult {
  readonly finalText: string;
  readonly totalTurns: number;
  readonly totalUsage: ChatResult['usage'];
  readonly stopReason: ToolLoopStopReason;
  readonly messages: ReadonlyArray<ChatMessage>;
}

export interface RerankInput {
  readonly query: string;
  readonly documents: ReadonlyArray<string>;
  readonly topN?: number;
  readonly model?: string;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
}

export interface RerankResult {
  readonly index: number;
  readonly relevanceScore: number;
}
