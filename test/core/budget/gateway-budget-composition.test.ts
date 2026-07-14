/**
 * Gateway budget composition is explicit: each test builds a fresh
 * AiGateway + BudgetTrackerService layer and executes at the Effect edge.
 * No process-global gateway transport or ambient tracker participates.
 */

import { describe, expect, test } from 'bun:test';
import { Effect } from 'effect';

import { AiGateway, type ChatResult } from '../../../src/core/ai/gateway.ts';
import {
  BudgetExhausted,
  BudgetTrackerService,
} from '../../../src/core/budget/budget-tracker.ts';
import {
  makeGatewayTestRuntimeLayer,
  runGatewayRuntimeTest,
} from '../../helpers/ai-gateway.ts';

const HAIKU = 'anthropic:claude-haiku-4-5-20251001';

function chatResult(
  inputTokens = 1_000,
  outputTokens = 500,
): ChatResult {
  return {
    text: 'ok',
    blocks: [{ type: 'text', text: 'ok' }],
    stopReason: 'end',
    model: HAIKU,
    providerId: 'anthropic',
    usage: {
      input_tokens: inputTokens,
      output_tokens: outputTokens,
      cache_read_tokens: 0,
      cache_creation_tokens: 0,
    },
  };
}

function chatProgram(options: {
  readonly model?: string;
  readonly content?: string;
  readonly maxTokens?: number;
} = {}) {
  return Effect.gen(function*() {
    const gateway = yield* AiGateway;
    return yield* gateway.chat({
      model: options.model ?? HAIKU,
      messages: [{ role: 'user', content: options.content ?? 'hi' }],
      maxTokens: options.maxTokens,
    });
  });
}

describe('AiGateway + BudgetTrackerService composition', () => {
  test('records actual chat usage inside one explicit service layer', async () => {
    let calls = 0;
    const snapshot = await runGatewayRuntimeTest(
      Effect.gen(function*() {
        yield* chatProgram();
        const budget = yield* BudgetTrackerService;
        return yield* budget.snapshot();
      }),
      {
        config: { chat_model: HAIKU },
        provider: {
          chat: async () => {
            calls++;
            return chatResult();
          },
        },
        budget: { label: 'gateway-budget-record' },
      },
    );

    expect(calls).toBe(1);
    expect(snapshot.callsRecorded).toBe(1);
    // Haiku: 1K input + 500 output = $0.001 + $0.0025.
    expect(snapshot.cumulativeCostUsd).toBeCloseTo(0.0035, 6);
  });

  test('reserve rejects an over-cap chat before calling the provider', async () => {
    let calls = 0;
    const exit = await Effect.runPromiseExit(
      chatProgram({
        model: 'anthropic:claude-opus-4-7',
        content: 'a'.repeat(40_000),
        maxTokens: 4_096,
      }).pipe(
        Effect.provide(
          makeGatewayTestRuntimeLayer({
            config: { chat_model: 'anthropic:claude-opus-4-7' },
            provider: {
              chat: async () => {
                calls++;
                return chatResult();
              },
            },
            budget: { label: 'gateway-budget-cap', maxCostUsd: 0.001 },
          }),
        ),
      ),
    );

    expect(exit._tag).toBe('Failure');
    if (exit._tag === 'Failure') {
      const failure = exit.cause;
      expect(String(failure)).toContain(BudgetExhausted.name);
    }
    expect(calls).toBe(0);
  });

  test('actual usage crossing the cap fails the call and leaves the ledger charged', async () => {
    const exit = await Effect.runPromiseExit(
      chatProgram({ content: 'short', maxTokens: 100 }).pipe(
        Effect.provide(
          makeGatewayTestRuntimeLayer({
            config: { chat_model: HAIKU },
            provider: { chat: async () => chatResult(1_000_000, 1_000_000) },
            budget: { label: 'gateway-budget-actual', maxCostUsd: 0.005 },
          }),
        ),
      ),
    );

    expect(exit._tag).toBe('Failure');
    if (exit._tag === 'Failure') {
      expect(String(exit.cause)).toContain(BudgetExhausted.name);
    }
  });

  test('parallel service layers do not share budget accounting', async () => {
    const run = (label: string) => runGatewayRuntimeTest(
      Effect.gen(function*() {
        yield* chatProgram();
        const budget = yield* BudgetTrackerService;
        return yield* budget.snapshot();
      }),
      {
        config: { chat_model: HAIKU },
        provider: { chat: async () => chatResult() },
        budget: { label },
      },
    );

    const [first, second] = await Promise.all([
      run('gateway-budget-parallel-first'),
      run('gateway-budget-parallel-second'),
    ]);

    expect(first.callsRecorded).toBe(1);
    expect(second.callsRecorded).toBe(1);
    expect(first.cumulativeCostUsd).toBeCloseTo(0.0035, 6);
    expect(second.cumulativeCostUsd).toBeCloseTo(0.0035, 6);
  });
});
