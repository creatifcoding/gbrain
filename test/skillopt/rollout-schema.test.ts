import { describe, expect, test } from 'bun:test';
import { Effect } from 'effect';
import { runRollout } from '../../src/core/skillopt/rollout.ts';
import { buildWriteCaptureRegistry } from '../../src/core/skillopt/write-capture.ts';
import type { ChatToolDef, ToolLoopOpts } from '../../src/core/ai/gateway.ts';
import { runGatewayTest } from '../helpers/ai-gateway.ts';

// v0.42 AI SDK v6 fix: both skillopt tool-schema mappers (rollout.ts AND
// write-capture.ts) previously mapped only {type,description}, silently
// dropping enum/default/items. Both now route through the canonical
// paramDefToSchema(). This pins that the dropped metadata survives in BOTH
// sites (the "fix every path or one silently diverges" class).

function findTool(defs: ChatToolDef[], name: string): ChatToolDef {
  const t = defs.find((d) => d.name === name);
  expect(t).toBeDefined();
  return t!;
}

function record(value: unknown, label: string): Readonly<Record<string, unknown>> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${label} must be an object`);
  }
  return Object.fromEntries(Object.entries(value));
}

function enumValues(def: ChatToolDef, property: string): readonly unknown[] {
  const properties = record(def.inputSchema.properties, `${def.name}.properties`);
  const schema = record(properties[property], `${def.name}.${property}`);
  const values = schema.enum;
  if (!Array.isArray(values)) throw new Error(`${def.name}.${property}.enum must be an array`);
  return values;
}

describe('skillopt rollout tool schemas preserve ParamDef metadata', () => {
  test('rollout.ts: enum metadata survives for list_pages.sort + traverse_graph.direction', async () => {
    let captured: ChatToolDef[] = [];
    await runGatewayTest(runRollout({
      engine: {} as never,
      skillText: 'Answer the task using read-only brain tools when useful.',
      task: { task_id: 'schema-capture', task: 'noop', judge: { kind: 'rule', checks: [] } },
      targetModel: 'anthropic:claude-sonnet-4-6',
      toolLoopFn: <E>(opts: ToolLoopOpts<E>) => Effect.sync(() => {
        captured = [...opts.tools];
        return {
          finalText: 'done',
          totalTurns: 0,
          totalUsage: { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0 },
          stopReason: 'end' as const,
          messages: [{ role: 'assistant', content: [{ type: 'text', text: 'done' }] }],
        };
      }),
    }));

    const listPages = findTool(captured, 'brain_list_pages');
    expect(enumValues(listPages, 'sort')).toContain('updated_desc');

    const traverse = findTool(captured, 'brain_traverse_graph');
    expect(enumValues(traverse, 'direction')).toEqual(['in', 'out', 'both']);
  });

  test('write-capture.ts: the second mapper preserves the same enum metadata', () => {
    const { defs } = buildWriteCaptureRegistry({} as never);

    const traverse = findTool(defs, 'brain_traverse_graph');
    expect(enumValues(traverse, 'direction')).toEqual(['in', 'out', 'both']);

    const listPages = findTool(defs, 'brain_list_pages');
    expect(enumValues(listPages, 'sort')).toContain('updated_desc');
  });
});
