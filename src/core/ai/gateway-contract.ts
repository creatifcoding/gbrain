import type { Effect } from 'effect';

import type { AiError } from '../effect/errors.ts';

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

export interface ToolHandler<E = never> {
  readonly idempotent?: boolean;
  readonly execute: (input: unknown) => Effect.Effect<unknown, E, never>;
}

export type ToolLoopStopReason = 'end' | 'max_turns' | 'refusal' | 'content_filter' | 'aborted' | 'unrecoverable';

export interface ToolLoopReplayState {
  readonly priorMessages: ReadonlyArray<ChatMessage>;
  readonly priorTools: ReadonlyMap<string, {
    readonly status: 'pending' | 'complete' | 'failed';
    readonly output?: unknown;
    readonly error?: string;
  }>;
  readonly nextTurnIdx: number;
  readonly nextMessageIdx: number;
}

export interface ToolLoopOpts<E = never> {
  readonly model?: string;
  readonly system?: string;
  readonly initialMessages: ReadonlyArray<ChatMessage>;
  readonly tools: ReadonlyArray<ChatToolDef>;
  readonly toolHandlers: ReadonlyMap<string, ToolHandler<E>>;
  readonly maxTurns?: number;
  readonly maxTokens?: number;
  readonly cacheSystem?: boolean;
  readonly replayState?: ToolLoopReplayState;
  readonly onAssistantTurn?: (
    turnIdx: number,
    messageIdx: number,
    blocks: ReadonlyArray<ChatBlock>,
    usage: ChatResult['usage'],
    model: string,
  ) => Effect.Effect<void, E | AiError, never>;
  readonly onToolCallStart?: (
    turnIdx: number,
    messageIdx: number,
    ordinal: number,
    toolName: string,
    input: unknown,
    providerToolCallId: string,
  ) => Effect.Effect<{ readonly gbrainToolUseId: string }, E | AiError, never>;
  readonly onToolCallComplete?: (
    gbrainToolUseId: string,
    output: unknown,
  ) => Effect.Effect<void, E | AiError, never>;
  readonly onToolCallFailed?: (
    gbrainToolUseId: string,
    error: string,
  ) => Effect.Effect<void, E | AiError, never>;
  readonly onHeartbeat?: (
    event: string,
    data: Readonly<Record<string, unknown>>,
  ) => Effect.Effect<void, E | AiError, never>;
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
