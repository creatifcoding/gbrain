/**
 * v0.41.16.0 — LLM fallback for the conversation parser.
 *
 * When every regex pattern matches 0 lines on a page, AND the user
 * has explicitly opted in via
 * `gbrain config set conversation_parser.llm_fallback_enabled true`
 * (D15: opt-IN by default for PRIVACY of chat logs), AND a budget
 * tracker is active, the orchestrator calls this to ask Haiku to
 * parse the body directly.
 *
 * Per D17 (codex outside voice): NO regex inference, NO persistence
 * to a separate inferred-patterns table. The LLM returns parsed
 * messages for THIS page only; cache hits by content_hash so re-runs
 * are free. Different page with same format = LLM gets called again.
 *
 * Adversarial-input contract: when the body is NOT chat-shaped
 * (README, code, recipe, lyrics), Haiku is instructed to return `[]`.
 * The orchestrator treats `[]` as "skip this page" — no fact
 * extraction. Caught by the adversarial fixture set in the nightly
 * probe.
 */

import { Effect } from 'effect';
import { runLlmCall, parseLlmJson, type ChatTransport } from './llm-base.ts';
import type { BrainEngine } from '../engine.ts';
import type { AiGateway } from '../ai/gateway.ts';
import type { MatchedMessage } from './types.ts';

const FALLBACK_SYSTEM_PROMPT = `You parse messages out of a chat-log body. The body may be from any chat platform (iMessage, Slack, Telegram, Discord, WhatsApp, Signal, IRC, Matrix, Teams, email-thread, etc.).

Return a JSON array of message objects. Each object has these fields:
  - speaker:   The display name of the message author. Strip emoji
               prefixes and platform decorations. Lowercase or
               capitalized to match how the name appears.
  - timestamp: ISO 8601 timestamp. If the body has time-only
               timestamps and no date is supplied here, use
               YYYY-MM-DDTHH:MM:00Z with the date set to
               1970-01-01.
  - text:      The message body. Multi-line messages join with '\\n'.
               Strip platform decorations like reaction blocks,
               attachment placeholders, "(edited)" markers.

Skip system messages ("Alice joined", "Bob left"), reactions on
prior messages, and notification footers.

IF THE BODY IS NOT A CHAT LOG (e.g. it's a README, code file,
recipe, song lyrics, log file with no speakers), return [].

Output ONLY the JSON array. No prose, no markdown fences.`;

export interface RunLlmFallbackOpts {
  modelStr: string;
  /** Page body to parse. */
  body: string;
  /** Sample size — only first N non-empty lines sent to Haiku.
   *  Default 200 (full page) for fallback since regex saw zero. */
  sampleLines?: number;
  /** Engine for DB cache (optional). */
  engine?: BrainEngine;
  /** Test seam. */
  chatTransport?: ChatTransport;
}

export type RunLlmFallbackWithTransport = RunLlmFallbackOpts & {
  chatTransport: ChatTransport;
};

/**
 * Returns parsed messages OR null on any failure (fail-open).
 * Returns `[]` when LLM explicitly signals "this isn't a chat log."
 */
export function sampleFallbackBody(body: string, sampleLines = 200): string {
  return body
    .split(/\r?\n/)
    .filter((line) => line.trim().length > 0)
    .slice(0, sampleLines)
    .join('\n');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object';
}

/** Decodes only well-formed message values from LLM JSON. */
export function parseFallbackMessages(value: unknown): MatchedMessage[] {
  if (!Array.isArray(value)) return [];
  const messages: MatchedMessage[] = [];
  for (const item of value) {
    if (!isRecord(item)) continue;
    const { speaker, timestamp, text } = item;
    if (typeof speaker !== 'string' || typeof timestamp !== 'string' || typeof text !== 'string') {
      continue;
    }
    messages.push({ speaker: speaker.trim(), timestamp, text });
  }
  return messages;
}

const runLlmFallbackInternal = Effect.fn('ConversationParser.runLlmFallback')(function*(
  opts: RunLlmFallbackOpts,
) {
  const sampled = sampleFallbackBody(opts.body, opts.sampleLines);
  return yield* runLlmCall<MatchedMessage[]>({
    shape: 'fallback',
    modelStr: opts.modelStr,
    content: sampled,
    system: FALLBACK_SYSTEM_PROMPT,
    engine: opts.engine,
    chatTransport: opts.chatTransport,
    parse: (text) => {
      const parsed = parseLlmJson<unknown[]>(text, { array: true });
      return parsed === null ? null : parseFallbackMessages(parsed);
    },
  });
});

export function runLlmFallback(
  opts: RunLlmFallbackWithTransport,
): Effect.Effect<MatchedMessage[] | null>;
export function runLlmFallback(
  opts: RunLlmFallbackOpts,
): Effect.Effect<MatchedMessage[] | null, never, AiGateway>;
export function runLlmFallback(opts: RunLlmFallbackOpts) {
  return runLlmFallbackInternal(opts);
}
