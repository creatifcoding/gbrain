/**
 * E2E for `gbrain eval cross-modal` runner via a deterministic `AiGateway`
 * layer. The provider adapter is explicit and local, so no module mocking,
 * mutable gateway configuration, or process-global test state is involved.
 *
 * Verifies the verdict / exit-code contract end-to-end:
 *   PASS         (verdict='pass') when every dim mean >=7 and no model <5
 *   FAIL         (verdict='fail') when any dim breaches mean OR floor
 *   INCONCLUSIVE (verdict='inconclusive') when <2/3 model calls succeed
 */

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { runEval } from '../../src/core/cross-modal-eval/runner.ts';
import type { ChatOpts, ChatResult } from '../../src/core/ai/gateway.ts';
import { runGatewayTest } from '../helpers/ai-gateway.ts';

let tempDir: string;

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), 'gbrain-cme-e2e-'));
});

afterEach(() => {
  rmSync(tempDir, { recursive: true, force: true });
});

const runEvalTest = (
  options: Parameters<typeof runEval>[0],
  chat: (opts: Omit<ChatOpts, 'abortSignal'>) => Promise<ChatResult>,
) => runGatewayTest(runEval(options), {
  provider: {
    chat: async (_config, opts) => chat(opts),
  },
});

function makeChatStub(
  scoresBySlot: Record<string, number[]>,
): (opts: Omit<ChatOpts, 'abortSignal'>) => Promise<ChatResult> {
  let callIdx = 0;
  const order = ['openai:gpt-4o', 'anthropic:claude-opus-4-7', 'google:gemini-1.5-pro'];
  return async (opts) => {
    const model = opts.model ?? '';
    callIdx++;
    const slotIdx = order.indexOf(model);
    const scores = scoresBySlot[model];
    if (!scores) {
      throw new Error(`mock: no scores configured for model ${model}`);
    }
    const goal = scores[0]!;
    const depth = scores[1]!;
    return {
      text: JSON.stringify({
        scores: { goal: { score: goal }, depth: { score: depth } },
        overall: (goal + depth) / 2,
        improvements: [`${slotIdx + 1}. tighten the intro`],
      }),
      blocks: [],
      stopReason: 'end',
      usage: { input_tokens: 100, output_tokens: 50, cache_read_tokens: 0, cache_creation_tokens: 0 },
      model,
      providerId: model.split(':')[0]!,
    };
  };
}

describe('gbrain eval cross-modal — runner verdict contract', () => {
  test('PASS: 3 happy responses, all dims >=7', async () => {
    const chatStub = makeChatStub({
      'openai:gpt-4o': [9, 8],
      'anthropic:claude-opus-4-7': [8, 7],
      'google:gemini-1.5-pro': [8, 8],
    });
    const result = await runEvalTest({
      task: 'sample task',
      output: 'sample output content',
      slug: 'demo',
      receiptDir: tempDir,
      cycles: 1,
    }, chatStub);

    expect(result.finalAggregate.verdict).toBe('pass');
    expect(result.cycles).toHaveLength(1);
    const files = readdirSync(tempDir);
    expect(files.length).toBeGreaterThan(0);
    expect(files[0]!.startsWith('demo-')).toBe(true);
    const receipt = JSON.parse(readFileSync(join(tempDir, files[0]!), 'utf-8'));
    expect(receipt.schema_version).toBe(1);
    expect(receipt.aggregate.verdict).toBe('pass');
  });

  test('FAIL: one dim mean below 7', async () => {
    const chatStub = makeChatStub({
      'openai:gpt-4o': [9, 6],
      'anthropic:claude-opus-4-7': [8, 6],
      'google:gemini-1.5-pro': [8, 6],
    });
    const result = await runEvalTest({
      task: 'sample task',
      output: 'sample output content',
      slug: 'demo',
      receiptDir: tempDir,
      cycles: 1,
    }, chatStub);

    expect(result.finalAggregate.verdict).toBe('fail');
    expect(result.finalAggregate.dimensions.depth!.failReason).toBe('mean_below_7');
  });

  test('FAIL: min-score floor caught when one model scores <5 (Q2)', async () => {
    const chatStub = makeChatStub({
      'openai:gpt-4o': [9, 8],
      'anthropic:claude-opus-4-7': [8, 8],
      'google:gemini-1.5-pro': [4, 8], // goal=4 trips the floor
    });
    const result = await runEvalTest({
      task: 'sample task',
      output: 'sample output content',
      slug: 'demo',
      receiptDir: tempDir,
      cycles: 1,
    }, chatStub);

    expect(result.finalAggregate.verdict).toBe('fail');
    expect(result.finalAggregate.dimensions.goal!.failReason).toBe('min_below_5');
  });

  test('INCONCLUSIVE: 2 of 3 mock 5xx -> exit 2 contract (Q3)', async () => {
    const chatStub = async (opts: Omit<ChatOpts, 'abortSignal'>): Promise<ChatResult> => {
      if (opts.model === 'openai:gpt-4o') {
        return {
          text: JSON.stringify({
            scores: { goal: { score: 8 } },
            improvements: ['1. ok'],
          }),
          blocks: [],
          stopReason: 'end',
          usage: { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0 },
          model: opts.model,
          providerId: 'openai',
        };
      }
      throw new Error(`mock: forced 5xx for ${opts.model}`);
    };
    const result = await runEvalTest({
      task: 'sample task',
      output: 'sample output content',
      slug: 'demo',
      receiptDir: tempDir,
      cycles: 1,
    }, chatStub);

    expect(result.finalAggregate.verdict).toBe('inconclusive');
    expect(result.finalAggregate.successes).toBe(1);
    expect(result.finalAggregate.failures).toBe(2);
    // Receipt is still written even on INCONCLUSIVE — forensics path.
    const files = readdirSync(tempDir);
    expect(files.length).toBe(1);
    const receipt = JSON.parse(readFileSync(join(tempDir, files[0]!), 'utf-8'));
    expect(receipt.aggregate.verdict).toBe('inconclusive');
    expect(receipt.aggregate.errors).toHaveLength(2);
  });
});
