import { describe, expect, test } from 'bun:test';
import { Effect } from 'effect';

import { runPhaseConversationFactsBackfill } from '../src/core/cycle/conversation-facts-backfill.ts';
import type { BrainEngine } from '../src/core/engine.ts';

const engineWithConfig = (config: Record<string, string | null>): BrainEngine => ({
  kind: 'pglite',
  getConfig: async (key: string) => config[key] ?? null,
  executeRaw: async () => [],
} as unknown as BrainEngine);

describe('conversation facts backfill phase', () => {
  test('returns the disabled result without requiring AI services', async () => {
    const result = await Effect.runPromise(runPhaseConversationFactsBackfill(
      engineWithConfig({ 'cycle.conversation_facts_backfill.enabled': 'false' }),
    ));

    expect(result).toMatchObject({
      phase: 'conversation_facts_backfill',
      status: 'skipped',
      details: { reason: 'disabled' },
    });
  });

  test('lifts source enumeration and reports an enabled empty brain', async () => {
    const result = await Effect.runPromise(runPhaseConversationFactsBackfill(
      engineWithConfig({ 'cycle.conversation_facts_backfill.enabled': 'true' }),
    ));

    expect(result).toEqual({
      phase: 'conversation_facts_backfill',
      status: 'ok',
      duration_ms: expect.any(Number),
      summary: 'no sources to process',
      details: { sources_count: 0 },
    });
  });
});
