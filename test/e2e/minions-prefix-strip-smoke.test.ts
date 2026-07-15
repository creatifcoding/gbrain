/**
 * Verifies that a subagent job preserves its qualified provider model at the
 * gateway boundary. Provider-specific bare-model conversion belongs inside
 * the provider adapter, not a minion handler.
 */

import { describe, test, expect, beforeAll, afterAll, beforeEach } from 'bun:test';
import { Effect, Layer } from 'effect';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import { MinionQueue } from '../../src/core/minions/queue.ts';
import { makeSubagentHandler } from '../../src/core/minions/handlers/subagent.ts';
import { AiGateway, type AiGatewayService, type ToolLoopOpts } from '../../src/core/ai/gateway.ts';
import type { EffectMinionJobContext, SubagentResult } from '../../src/core/minions/types.ts';

let engine: PGLiteEngine;
let queue: MinionQueue;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  queue = new MinionQueue(engine);
}, 60_000);

afterAll(async () => {
  await engine.disconnect();
});

beforeEach(async () => {
  await engine.executeRaw('DELETE FROM subagent_messages');
  await engine.executeRaw('DELETE FROM subagent_tool_executions');
  await engine.executeRaw('DELETE FROM subagent_rate_leases');
  await engine.executeRaw('DELETE FROM minion_jobs');
}, 30_000);

describe('subagent gateway model routing', () => {
  test('passes the qualified provider:model to the scoped gateway layer', async () => {
    let observed: ToolLoopOpts | undefined;
    const gateway = AiGateway.of({
      toolLoop: (options: ToolLoopOpts) => Effect.sync(() => {
        observed = options;
        return {
          finalText: 'ok',
          totalTurns: 1,
          totalUsage: { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0 },
          stopReason: 'end' as const,
          messages: [],
        };
      }),
    } as unknown as AiGatewayService);
    const handler = makeSubagentHandler({ engine, toolRegistry: [] });
    const job = await queue.add(
      'subagent',
      { prompt: 'hi', model: 'anthropic:claude-sonnet-4-6' },
      {},
      { allowProtectedSubmit: true },
    );
    const ctx: EffectMinionJobContext = {
      id: job.id,
      name: job.name,
      data: { prompt: 'hi', model: 'anthropic:claude-sonnet-4-6' },
      attempts_made: 0,
      readInbox: () => Effect.succeed([]),
      updateTokens: () => Effect.void,
      updateProgress: () => Effect.void,
      log: () => Effect.void,
      isActive: () => Effect.succeed(true),
    };
    await Effect.runPromise(
      handler(ctx).pipe(Effect.provide(Layer.succeed(AiGateway)(gateway))) as Effect.Effect<SubagentResult, unknown, never>,
    );

    expect(observed?.model).toBe('anthropic:claude-sonnet-4-6');
  });
});
