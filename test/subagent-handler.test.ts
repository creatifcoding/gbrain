/**
 * Subagent handler tests with a deterministic scoped gateway transport.
 *
 * Strategy: every test scripts gateway chat responses, supplies them through
 * an explicit Layer, and inspects (a) the SubagentResult the handler returns
 * and (b) persisted subagent_messages + subagent_tool_executions rows.
 *
 * PGLite in-memory so the schema, ON CONFLICT, and two-phase persistence
 * all exercise real SQL.
 */

import { describe, test, expect, beforeAll, afterAll, beforeEach } from 'bun:test';
import { Effect } from 'effect';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { MinionQueue } from '../src/core/minions/queue.ts';
import {
  makeSubagentHandler,
  stripProviderPrefix,
} from '../src/core/minions/handlers/subagent.ts';
import type { ToolDef, EffectMinionHandler, EffectMinionJobContext, SubagentResult } from '../src/core/minions/types.ts';
import type { AiProviderAdapterService, ChatOpts, ToolLoopOpts, ToolLoopResult } from '../src/core/ai/gateway.ts';
import type { AIGatewayConfig } from '../src/core/ai/types.ts';
import type { ToolHandler } from '../src/core/ai/gateway-contract.ts';
import { makeGatewayTestLayer } from './helpers/ai-gateway.ts';

let engine: PGLiteEngine;
let queue: MinionQueue;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({ database_url: '' });
  await engine.initSchema();
  queue = new MinionQueue(engine);
}, 60_000);

afterAll(async () => {
  await engine.disconnect();
});

beforeEach(async () => {
  await engine.executeRaw('DELETE FROM subagent_tool_executions');
  await engine.executeRaw('DELETE FROM subagent_messages');
  await engine.executeRaw('DELETE FROM subagent_rate_leases');
  await engine.executeRaw('DELETE FROM minion_jobs');
});

// ── Scripted deterministic gateway transport ─────────────────

type FakeResponse = {
  readonly content: ReadonlyArray<Record<string, unknown>>;
  readonly stop_reason?: 'end_turn' | 'tool_use';
};

class FakeChatTransport {
  public calls: ChatOpts[] = [];

  constructor(private readonly responses: FakeResponse[]) {}

  readonly toolLoop: AiProviderAdapterService['toolLoop'] = async <E>(
    _config: AIGatewayConfig,
    options: ToolLoopOpts<E>,
    _signal: AbortSignal,
  ): Promise<ToolLoopResult> => {
    const messages = [...(options.replayState?.priorMessages ?? []), ...options.initialMessages];
    const usage = { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0 };
    let turnIdx = options.replayState?.nextTurnIdx ?? 0;
    let messageIdx = options.replayState?.nextMessageIdx ?? messages.length;
    const lastReplay = options.replayState?.priorMessages.at(-1);
    if (lastReplay?.role === 'assistant' && Array.isArray(lastReplay.content) &&
      !lastReplay.content.some((block) => block.type === 'tool-call')) {
      return {
        finalText: lastReplay.content.filter((block) => block.type === 'text').map((block) => block.text).join(''),
        totalTurns: turnIdx,
        totalUsage: usage,
        stopReason: 'end',
        messages,
      };
    }
    const maxTurns = options.maxTurns ?? 20;
    while (turnIdx < maxTurns) {
      this.calls.push({
        model: options.model,
        system: options.system,
        messages,
        tools: options.tools,
        cacheSystem: options.cacheSystem,
      });
      const response = this.responses.shift();
      if (!response) throw new Error('FakeChatTransport: out of scripted responses');
      const blocks = response.content.map((block) => block.type === 'tool_use'
        ? { type: 'tool-call' as const, toolCallId: String(block.id), toolName: String(block.name), input: block.input ?? {} }
        : { type: 'text' as const, text: String(block.text ?? '') });
      const responseUsage = { input_tokens: 10, output_tokens: 5, cache_read_tokens: 0, cache_creation_tokens: 0 };
      usage.input_tokens += responseUsage.input_tokens;
      usage.output_tokens += responseUsage.output_tokens;
      messages.push({ role: 'assistant' as const, content: blocks });
      await Effect.runPromise(options.onAssistantTurn?.(
        turnIdx, messageIdx, blocks, responseUsage, options.model ?? 'anthropic:claude-sonnet-4-6',
      ) ?? Effect.void);
      if (response.stop_reason !== 'tool_use') {
        return {
          finalText: blocks.filter((block) => block.type === 'text').map((block) => block.text).join(''),
          totalTurns: turnIdx + 1,
          totalUsage: usage,
          stopReason: 'end',
          messages,
        };
      }
      for (const [ordinal, block] of blocks.entries()) {
        if (block.type !== 'tool-call') continue;
        const handler = options.toolHandlers.get(block.toolName);
        const started = await Effect.runPromise(options.onToolCallStart?.(
          turnIdx, messageIdx, ordinal, block.toolName, block.input, block.toolCallId,
        ) ?? Effect.succeed({ gbrainToolUseId: block.toolCallId }));
        if (!handler) {
          await Effect.runPromise(options.onToolCallFailed?.(
            started.gbrainToolUseId, `tool "${block.toolName}" is not in the registry`,
          ) ?? Effect.void);
          continue;
        }
        const prior = [...(options.replayState?.priorTools.values() ?? [])][0];
        if (prior?.status === 'pending' && handler.idempotent !== true) {
          throw new Error(`non-idempotent tool "${block.toolName}" cannot be replayed`);
        }
        try {
          const output = prior?.status === 'complete'
            ? prior.output
            : await Effect.runPromise((handler as ToolHandler).execute(block.input));
          await Effect.runPromise(options.onToolCallComplete?.(started.gbrainToolUseId, output) ?? Effect.void);
        } catch (error) {
          await Effect.runPromise(options.onToolCallFailed?.(
            started.gbrainToolUseId,
            error instanceof Error && error.message
              ? error.message
              : JSON.stringify(error),
          ) ?? Effect.void);
        }
      }
      turnIdx += 1;
      messageIdx += 1;
    }
    return { finalText: '', totalTurns: maxTurns, totalUsage: usage, stopReason: 'max_turns', messages };
  };
}

const runSubagent = (
  handler: EffectMinionHandler<SubagentResult>,
  ctx: EffectMinionJobContext,
  transport: FakeChatTransport,
) => Effect.runPromise(
  handler(ctx).pipe(Effect.provide(makeGatewayTestLayer({
    config: { chat_model: 'anthropic:claude-sonnet-4-6' },
    provider: { toolLoop: transport.toolLoop },
  }))) as Effect.Effect<SubagentResult, unknown, never>,
);

async function makeCtx(input: unknown): Promise<EffectMinionJobContext> {
  const job = await queue.add(
    'subagent',
    input as Record<string, unknown>,
    {},
    { allowProtectedSubmit: true },
  );
  return {
    id: job.id,
    name: job.name,
    data: (input as Record<string, unknown>) ?? {},
    attempts_made: 0,
    updateProgress: () => Effect.void,
    updateTokens: () => Effect.void,
    log: () => Effect.void,
    isActive: () => Effect.succeed(true),
    readInbox: () => Effect.succeed([]),
  };
}

// ── Tiny tool registry for tests ────────────────────────────

function makeEchoTool(name = 'echo', idempotent = true): ToolDef {
  return {
    name,
    description: 'echo input',
    input_schema: { type: 'object', properties: { value: { type: 'string' } }, required: [] },
    idempotent,
    async execute(input) { return { echoed: input }; },
  };
}

function makeThrowingTool(name = 'broken'): ToolDef {
  return {
    name,
    description: 'always throws',
    input_schema: { type: 'object', properties: {}, required: [] },
    idempotent: true,
    async execute() { throw new Error('tool broken'); },
  };
}

// ── Tests ───────────────────────────────────────────────────

describe('subagent handler happy path', () => {
  test('no-tool end_turn: returns text response + persists user + assistant rows', async () => {
    const client = new FakeChatTransport([
      { content: [{ type: 'text', text: 'hello world' }] as any, stop_reason: 'end_turn' },
    ]);
    const handler = makeSubagentHandler({ engine, toolRegistry: [] });
    const ctx = await makeCtx({ prompt: 'hi' });

    const result = await runSubagent(handler, ctx, client);

    expect(result.result).toBe('hello world');
    expect(result.turns_count).toBe(1);
    expect(result.stop_reason).toBe('end_turn');
    expect(result.tokens.in).toBe(10);
    expect(result.tokens.out).toBe(5);

    const msgs = await engine.executeRaw<{ count: string }>(
      `SELECT count(*)::text AS count FROM subagent_messages WHERE job_id = $1`,
      [ctx.id],
    );
    expect(parseInt(msgs[0]!.count, 10)).toBe(2); // user seed + assistant
  });

  test('single tool_use turn: tool executes, two-phase row goes complete', async () => {
    const tool = makeEchoTool();
    const client = new FakeChatTransport([
      {
        content: [
          { type: 'tool_use', id: 'tu_1', name: 'echo', input: { value: 'v1' } } as any,
        ],
        stop_reason: 'tool_use' as any,
      },
      {
        content: [{ type: 'text', text: 'done' }] as any,
        stop_reason: 'end_turn',
      },
    ]);
    const handler = makeSubagentHandler({ engine, toolRegistry: [tool] });
    const ctx = await makeCtx({ prompt: 'go' });

    const result = await runSubagent(handler, ctx, client);
    expect(result.stop_reason).toBe('end_turn');
    expect(result.result).toBe('done');
    expect(client.calls.length).toBe(2);

    // tool_executions row complete with echoed output
    const rows = await engine.executeRaw<{ status: string; output: unknown }>(
      `SELECT status, output FROM subagent_tool_executions WHERE job_id = $1`,
      [ctx.id],
    );
    expect(rows.length).toBe(1);
    expect(rows[0]!.status).toBe('complete');
    const out = typeof rows[0]!.output === 'string' ? JSON.parse(rows[0]!.output as string) : rows[0]!.output;
    expect(out).toEqual({ echoed: { value: 'v1' } });
  });

  test('tool throws: row goes failed, model sees error, loop continues', async () => {
    const tool = makeThrowingTool();
    const client = new FakeChatTransport([
      {
        content: [{ type: 'tool_use', id: 'tu_1', name: 'broken', input: {} } as any],
        stop_reason: 'tool_use' as any,
      },
      {
        content: [{ type: 'text', text: 'recovered' }] as any,
        stop_reason: 'end_turn',
      },
    ]);
    const handler = makeSubagentHandler({ engine, toolRegistry: [tool] });
    const ctx = await makeCtx({ prompt: 'try' });

    const result = await runSubagent(handler, ctx, client);
    expect(result.stop_reason).toBe('end_turn');
    expect(result.result).toBe('recovered');

    const rows = await engine.executeRaw<{ status: string; error: string | null }>(
      `SELECT status, error FROM subagent_tool_executions WHERE job_id = $1`,
      [ctx.id],
    );
    expect(rows[0]!.status).toBe('failed');
    expect(rows[0]!.error).toContain('subagent.tool_execute');
  });

  test('unknown tool name fails execution but loop continues', async () => {
    const client = new FakeChatTransport([
      {
        content: [{ type: 'tool_use', id: 'tu_nope', name: 'no_such_tool', input: {} } as any],
        stop_reason: 'tool_use' as any,
      },
      { content: [{ type: 'text', text: 'ok' }] as any, stop_reason: 'end_turn' },
    ]);
    const handler = makeSubagentHandler({ engine, toolRegistry: [] });
    const ctx = await makeCtx({ prompt: 'x' });

    const result = await runSubagent(handler, ctx, client);
    expect(result.stop_reason).toBe('end_turn');

    const rows = await engine.executeRaw<{ status: string; error: string | null }>(
      `SELECT status, error FROM subagent_tool_executions WHERE job_id = $1`,
      [ctx.id],
    );
    expect(rows[0]!.status).toBe('failed');
    expect(rows[0]!.error).toContain('not in the registry');
  });

  test('max_turns exceeded returns stop_reason=max_turns', async () => {
    // Model keeps calling tool_use forever; we cap at 2 turns.
    const echoing: FakeResponse[] = Array.from({ length: 5 }).map((_, i) => ({
      content: [{ type: 'tool_use', id: `tu_${i}`, name: 'echo', input: {} } as any],
      stop_reason: 'tool_use' as any,
    }));
    const client = new FakeChatTransport(echoing);
    const tool = makeEchoTool();
    const handler = makeSubagentHandler({ engine, toolRegistry: [tool] });
    const ctx = await makeCtx({ prompt: 'loop', max_turns: 2 });

    const result = await runSubagent(handler, ctx, client);
    expect(result.stop_reason).toBe('max_turns');
    expect(result.turns_count).toBe(2);
  });
});

describe('subagent handler replay (crash recovery)', () => {
  test('resumes from persisted messages when prior rows exist', async () => {
    // Seed an in-progress conversation by running the first client, then
    // running a second handler on the SAME job with responses starting at
    // turn 2. No duplicate user-seed row (ON CONFLICT DO NOTHING).
    const tool = makeEchoTool();
    const client1 = new FakeChatTransport([
      {
        content: [{ type: 'tool_use', id: 'tu_1', name: 'echo', input: { v: 1 } } as any],
        stop_reason: 'tool_use' as any,
      },
    ]);
    const handler1 = makeSubagentHandler({ engine, toolRegistry: [tool] });
    const ctx = await makeCtx({ prompt: 'start' });

    // The first deterministic transport responds once, then fails before a
    // second provider turn. That leaves the persisted replay boundary intact.
    try {
      await runSubagent(handler1, ctx, client1);
    } catch {
      // Out-of-scripted-responses — simulates worker kill before turn 2.
    }

    // Confirm partial state: 1 user + 1 assistant + 1 synthesized user
    // (tool_result) + 1 tool_exec complete.
    const preRows = await engine.executeRaw<{ c: string }>(
      `SELECT count(*)::text AS c FROM subagent_messages WHERE job_id = $1`,
      [ctx.id],
    );
    const preCount = parseInt(preRows[0]!.c, 10);
    expect(preCount).toBeGreaterThanOrEqual(1);

    // Resume with a fresh handler + client that supplies ONE more response.
    const client2 = new FakeChatTransport([
      { content: [{ type: 'text', text: 'resumed ok' }] as any, stop_reason: 'end_turn' },
    ]);
    const handler2 = makeSubagentHandler({ engine, toolRegistry: [tool] });
    const result = await runSubagent(handler2, ctx, client2);

    expect(result.result).toBe('resumed ok');
    expect(result.stop_reason).toBe('end_turn');
    // Second client should see the prior conversation in the messages
    // array — at minimum the user seed + prior assistant + tool_result.
    expect(client2.calls[0]!.messages.length).toBeGreaterThan(1);
  });

  test('prior completed tool exec is replayed without re-invoking execute', async () => {
    // Prior state: a completed tool row. We assert the tool's execute is
    // NOT called on resume. Use a tool that throws if invoked — passing
    // means we used the replay path.
    const throwingTool = makeThrowingTool('pre_done');
    const ctx = await makeCtx({ prompt: 'start' });

    // Seed prior state manually: user, assistant with tool_use, tool_exec complete.
    await engine.executeRaw(
      `INSERT INTO subagent_messages (job_id, message_idx, role, content_blocks)
       VALUES ($1, 0, 'user', $2::jsonb)`,
      [ctx.id, JSON.stringify([{ type: 'text', text: 'start' }])],
    );
    await engine.executeRaw(
      `INSERT INTO subagent_messages (job_id, message_idx, role, content_blocks, model)
       VALUES ($1, 1, 'assistant', $2::jsonb, 'claude-sonnet-4-6')`,
      [
        ctx.id,
        JSON.stringify([
          { type: 'tool_use', id: 'tu_seeded', name: 'pre_done', input: {} },
        ]),
      ],
    );
    await engine.executeRaw(
      `INSERT INTO subagent_tool_executions (job_id, message_idx, tool_use_id, tool_name, input, status, output)
       VALUES ($1, 1, 'tu_seeded', 'pre_done', '{}'::jsonb, 'complete', $2::jsonb)`,
      [ctx.id, JSON.stringify({ replayed: true })],
    );

    // Handler MUST NOT call the throwing execute and MUST end the loop on
    // the next LLM response.
    const client = new FakeChatTransport([
      { content: [{ type: 'text', text: 'finished after replay' }] as any, stop_reason: 'end_turn' },
    ]);
    const handler = makeSubagentHandler({ engine, toolRegistry: [throwingTool] });
    const result = await runSubagent(handler, ctx, client);

    expect(result.stop_reason).toBe('end_turn');
    expect(result.result).toBe('finished after replay');
    // Only one LLM call made on this resume (we had 2 persisted messages +
    // the tool result synthesis happened when resuming, then model spoke).
    expect(client.calls.length).toBe(1);
  });

  // v0.37.7.0 #1151 regression — terminal-on-resume.
  // Pre-fix, this scenario dead-lettered the job: replay reconciler saw
  // last=assistant with zero tool_uses, did nothing, main loop called
  // messages.create against a conversation ending in assistant → Sonnet
  // 4.6+ rejects assistant-prefill with HTTP 400 → 3 retries → dead.
  // Post-fix, the reconciler short-circuits: reconstructs finalText from
  // the persisted text blocks and returns stop_reason='end_turn' without
  // any LLM call.
  test('text-only assistant tail on resume returns terminal without LLM call (#1151)', async () => {
    const ctx = await makeCtx({ prompt: 'start' });
    // Seed prior state: user prompt, then a TERMINAL assistant turn
    // (text-only, no tool_use blocks). This is the exact shape the
    // #1151 reporter found in their dead jobs (job 190's last message
    // was a synthesis summary listing 3 written slugs).
    await engine.executeRaw(
      `INSERT INTO subagent_messages (job_id, message_idx, role, content_blocks)
       VALUES ($1, 0, 'user', $2::jsonb)`,
      [ctx.id, JSON.stringify([{ type: 'text', text: 'start' }])],
    );
    await engine.executeRaw(
      `INSERT INTO subagent_messages (job_id, message_idx, role, content_blocks, model, tokens_in, tokens_out)
       VALUES ($1, 1, 'assistant', $2::jsonb, 'claude-sonnet-4-6', 100, 50)`,
      [
        ctx.id,
        JSON.stringify([
          { type: 'text', text: 'wrote 3 pages: wiki/notes/a, wiki/notes/b, wiki/notes/c' },
        ]),
      ],
    );

    // The deterministic transport has zero responses. A terminal replay must
    // complete without invoking the scoped AiGateway transport.
    const client = new FakeChatTransport([]);
    const handler = makeSubagentHandler({ engine, toolRegistry: [] });
    const result = await runSubagent(handler, ctx, client);

    expect(result.stop_reason).toBe('end_turn');
    expect(result.result).toBe('wrote 3 pages: wiki/notes/a, wiki/notes/b, wiki/notes/c');
    // Crucial assertion: no messages.create call was made on resume.
    expect(client.calls.length).toBe(0);
    // Replay preserves the persisted usage row even though a terminal
    // gateway replay has no new provider usage to add.
    const persistedUsage = await engine.executeRaw<{ tokens_in: number; tokens_out: number }>(
      `SELECT tokens_in, tokens_out FROM subagent_messages WHERE job_id = $1 AND message_idx = 1`,
      [ctx.id],
    );
    expect(persistedUsage[0]!.tokens_in).toBe(100);
    expect(persistedUsage[0]!.tokens_out).toBe(50);
  });

  // Companion: the existing tool-use replay path is unchanged.
  test('text-only terminal short-circuit does NOT affect tool-use replay path', async () => {
    // This is a smoke test that the new else-branch doesn't accidentally
    // swallow the pending-tool-use case. If we have a persisted assistant
    // with a tool_use block (no synthesized user turn yet), the existing
    // tool-synthesis path must still fire.
    const echoTool = makeEchoTool('echo_x');
    const ctx = await makeCtx({ prompt: 'start' });
    await engine.executeRaw(
      `INSERT INTO subagent_messages (job_id, message_idx, role, content_blocks)
       VALUES ($1, 0, 'user', $2::jsonb)`,
      [ctx.id, JSON.stringify([{ type: 'text', text: 'start' }])],
    );
    await engine.executeRaw(
      `INSERT INTO subagent_messages (job_id, message_idx, role, content_blocks, model)
       VALUES ($1, 1, 'assistant', $2::jsonb, 'claude-sonnet-4-6')`,
      [
        ctx.id,
        JSON.stringify([
          { type: 'tool_use', id: 'tu_pending', name: 'echo_x', input: { v: 'r' } },
        ]),
      ],
    );
    // No prior tool_exec row — replay reconciler will dispatch.
    const client = new FakeChatTransport([
      { content: [{ type: 'text', text: 'done after tool' }] as any, stop_reason: 'end_turn' },
    ]);
    const handler = makeSubagentHandler({ engine, toolRegistry: [echoTool] });
    const result = await runSubagent(handler, ctx, client);
    expect(result.stop_reason).toBe('end_turn');
    expect(result.result).toBe('done after tool');
    // The handler DID call messages.create (one call) after synthesizing
    // the tool_result wrapper.
    expect(client.calls.length).toBe(1);
  });

  test('pending non-idempotent tool exec rejects on resume', async () => {
    const nonIdempotent = { ...makeEchoTool('do_once'), idempotent: false };
    const ctx = await makeCtx({ prompt: 'start' });
    await engine.executeRaw(
      `INSERT INTO subagent_messages (job_id, message_idx, role, content_blocks)
       VALUES ($1, 0, 'user', $2::jsonb)`,
      [ctx.id, JSON.stringify([{ type: 'text', text: 'start' }])],
    );
    await engine.executeRaw(
      `INSERT INTO subagent_messages (job_id, message_idx, role, content_blocks)
       VALUES ($1, 1, 'assistant', $2::jsonb)`,
      [
        ctx.id,
        JSON.stringify([{ type: 'tool_use', id: 'tu_x', name: 'do_once', input: {} }]),
      ],
    );
    await engine.executeRaw(
      `INSERT INTO subagent_tool_executions (job_id, message_idx, tool_use_id, tool_name, input, status)
       VALUES ($1, 1, 'tu_x', 'do_once', '{}'::jsonb, 'pending')`,
      [ctx.id],
    );

    const client = new FakeChatTransport([]);
    const handler = makeSubagentHandler({ engine, toolRegistry: [nonIdempotent] });
    await expect(runSubagent(handler, ctx, client)).rejects.toBeDefined();
  });
});

describe('subagent handler gateway behavior', () => {
  test('runs through a scoped deterministic gateway transport', async () => {
    const client = new FakeChatTransport([
      { content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn' },
    ]);
    const handler = makeSubagentHandler({ engine, toolRegistry: [] });
    const ctx = await makeCtx({ prompt: 'hi' });
    await runSubagent(handler, ctx, client);
    expect(client.calls).toHaveLength(1);
  });

  test('v0.41 Bug 3: stripProviderPrefix strips `anthropic:` qualified model', async () => {
    expect(stripProviderPrefix('anthropic:claude-sonnet-4-6')).toBe('claude-sonnet-4-6');
  });

  test('v0.41 Bug 3: stripProviderPrefix is idempotent on bare names', async () => {
    expect(stripProviderPrefix('claude-sonnet-4-6')).toBe('claude-sonnet-4-6');
  });

  test('v0.41 Bug 3: stripProviderPrefix handles edge inputs', async () => {
    expect(stripProviderPrefix('')).toBe('');
    // Leading colon = no valid provider name; pass through unchanged.
    // The `idx > 0` guard (not `>= 0`) makes this intentional.
    expect(stripProviderPrefix(':')).toBe(':');
    expect(stripProviderPrefix('a:b:c')).toBe('b:c'); // only strips first prefix
  });

  test('passes a qualified model through the gateway transport', async () => {
    const client = new FakeChatTransport([
      { content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn' },
    ]);
    const handler = makeSubagentHandler({ engine, toolRegistry: [] });
    const ctx = await makeCtx({
      prompt: 'hello',
      model: 'anthropic:claude-sonnet-4-6',
    });
    await runSubagent(handler, ctx, client);
    expect(client.calls).toHaveLength(1);
    expect(client.calls[0]!.model).toBe('anthropic:claude-sonnet-4-6');
  });
});

describe('subagent handler input validation', () => {
  test('missing prompt throws', async () => {
    const client = new FakeChatTransport([]);
    const handler = makeSubagentHandler({ engine, toolRegistry: [] });
    const ctx = await makeCtx({});
    await expect(runSubagent(handler, ctx, client)).rejects.toBeDefined();
  });

  test('allowed_tools unknown name rejected at dispatch', async () => {
    const tool = makeEchoTool('real');
    const client = new FakeChatTransport([]);
    const handler = makeSubagentHandler({ engine, toolRegistry: [tool] });
    const ctx = await makeCtx({ prompt: 'x', allowed_tools: ['real', 'ghost_tool'] });
    await expect(runSubagent(handler, ctx, client)).rejects.toThrow(/unknown tool/);
  });
});

describe('makeSubagentHandler gateway contract', () => {
  test('requires its AiGateway at the Effect boundary', async () => {
    const client = new FakeChatTransport([
      { content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn' },
    ]);
    const handler = makeSubagentHandler({ engine, toolRegistry: [] });
    const ctx = await makeCtx({ prompt: 'hello' });
    const result = await runSubagent(handler, ctx, client);

    expect(client.calls).toHaveLength(1);
    expect(result.stop_reason).toBe('end_turn');
    expect(result.result).toBe('ok');
  });
});
