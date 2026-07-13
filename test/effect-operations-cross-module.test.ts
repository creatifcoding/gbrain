import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { Effect } from 'effect';

import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import {
  OperationError,
  operationsByName,
  type OperationContext,
} from '../src/core/operations.ts';
import { withoutAnthropicKey } from './helpers/no-anthropic-key.ts';
import { runOp } from './helpers/operations.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';

type CrossModuleOperation =
  | 'advisor'
  | 'run_doctor'
  | 'sync_brain'
  | 'sources_add'
  | 'sources_list'
  | 'sources_remove'
  | 'sources_status'
  | 'get_status_snapshot'
  | 'extract_facts'
  | 'recall'
  | 'forget_fact'
  | 'code_def'
  | 'code_refs'
  | 'code_blast'
  | 'code_flow'
  | 'code_traversal_cache_clear'
  | 'get_recent_transcripts'
  | 'volunteer_context'
  | 'volunteer_chronicle'
  | 'get_calibration_profile'
  | 'find_orphans'
  | 'find_experts'
  | 'think'
  | 'list_skills'
  | 'get_skill'
  | 'list_brain_skillpack'
  | 'schema_stats'
  | 'schema_lint'
  | 'schema_graph'
  | 'schema_explain_type'
  | 'schema_apply_mutations'
  | 'reload_schema_pack'
  | 'get_active_schema_pack'
  | 'list_schema_packs'
  | 'run_onboard'
  | 'run_skillopt';

const CROSS_MODULE_OPERATIONS: readonly CrossModuleOperation[] = [
  'advisor',
  'run_doctor',
  'sync_brain',
  'sources_add',
  'sources_list',
  'sources_remove',
  'sources_status',
  'get_status_snapshot',
  'extract_facts',
  'recall',
  'forget_fact',
  'code_def',
  'code_refs',
  'code_blast',
  'code_flow',
  'code_traversal_cache_clear',
  'get_recent_transcripts',
  'volunteer_context',
  'volunteer_chronicle',
  'get_calibration_profile',
  'find_orphans',
  'find_experts',
  'think',
  'list_skills',
  'get_skill',
  'list_brain_skillpack',
  'schema_stats',
  'schema_lint',
  'schema_graph',
  'schema_explain_type',
  'schema_apply_mutations',
  'reload_schema_pack',
  'get_active_schema_pack',
  'list_schema_packs',
  'run_onboard',
  'run_skillopt',
];

const EFFECT_PROBES: Record<CrossModuleOperation, Record<string, unknown>> = {
  advisor: {},
  run_doctor: {},
  sync_brain: { dry_run: true },
  sources_add: { id: 'effect-probe' },
  sources_list: {},
  sources_remove: { id: 'effect-probe', dry_run: true },
  sources_status: { id: 'effect-probe' },
  get_status_snapshot: {},
  extract_facts: { turn_text: 'Effect construction probe' },
  recall: {},
  forget_fact: { id: 1 },
  code_def: { symbol: 'effectProbe' },
  code_refs: { symbol: 'effectProbe' },
  code_blast: { symbol: 'effectProbe', source_id: 'default' },
  code_flow: { entry_point: 'effectProbe', source_id: 'default' },
  code_traversal_cache_clear: { source_id: 'default' },
  get_recent_transcripts: {},
  volunteer_context: { stats: true },
  volunteer_chronicle: {},
  get_calibration_profile: {},
  find_orphans: {},
  find_experts: { topic: 'effect migration' },
  think: { question: 'What needs an Effect migration?' },
  list_skills: {},
  get_skill: { name: 'effect-probe' },
  list_brain_skillpack: {},
  schema_stats: {},
  schema_lint: {},
  schema_graph: {},
  schema_explain_type: { type: 'person' },
  schema_apply_mutations: { pack: 'effect-probe', mutations: [] },
  reload_schema_pack: {},
  get_active_schema_pack: {},
  list_schema_packs: {},
  run_onboard: { mode: 'auto' },
  run_skillopt: { skill_name: 'effect-probe' },
};

let engine: PGLiteEngine;

function makeContext(overrides: Partial<OperationContext> = {}): OperationContext {
  return {
    engine,
    config: { engine: 'pglite' } as OperationContext['config'],
    logger: console,
    dryRun: false,
    remote: false,
    sourceId: 'default',
    ...overrides,
  };
}

async function expectOperationFailure(promise: Promise<unknown>): Promise<OperationError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(OperationError);
    if (error instanceof OperationError) return error;
    throw new Error('Operation rejection did not preserve its OperationError identity');
  }
  throw new Error('Expected operation execution to reject');
}

// Construction must be lazy: after G4.6, handlers read the driver only through
// Effect services when the Effect runs, never while they construct it.
const effectProbeEngine = new Proxy(
  { kind: 'pglite' } as unknown as BrainEngine,
  {
    get(_target, property) {
      if (property === 'kind') return 'pglite';
      throw new Error(`unexpected direct ctx.engine access while constructing an Effect: ${String(property)}`);
    },
  },
);

function assertEffectConstruction(name: CrossModuleOperation): void {
  const operation = operationsByName[name];
  if (operation === undefined) {
    throw new Error(`Missing G4.6 operation: ${name}`);
  }

  const result = operation.handler(
    makeContext({
      engine: effectProbeEngine,
      dryRun: operation.mutating === true,
    }),
    EFFECT_PROBES[name],
  );


  expect(
    Effect.isEffect(result),
    `${name}.handler must synchronously construct an Effect before execution`,
  ).toBe(true);
}

async function seedCodeFlowGraph(): Promise<void> {
  await engine.executeRaw(
    `INSERT INTO pages (slug, source_id, type, page_kind, title, content_hash)
     VALUES ('code/main', 'default', 'code', 'code', 'main', 'h1'),
            ('code/foo', 'default', 'code', 'code', 'foo', 'h2'),
            ('code/baz', 'default', 'code', 'code', 'baz', 'h3')`,
    [],
  );
  await engine.executeRaw(
    `INSERT INTO content_chunks (page_id, chunk_index, chunk_text, symbol_name, symbol_name_qualified, language)
     SELECT id, 0, 'stub', 'run', 'src/main.ts::run', 'typescript'
       FROM pages WHERE slug = 'code/main'
     UNION ALL
     SELECT id, 0, 'stub', 'bar', 'src/foo.ts::bar', 'typescript'
       FROM pages WHERE slug = 'code/foo'
     UNION ALL
     SELECT id, 0, 'stub', 'baz', 'src/baz.ts::baz', 'typescript'
       FROM pages WHERE slug = 'code/baz'`,
    [],
  );
  await engine.executeRaw(
    `INSERT INTO code_edges_symbol (from_chunk_id, from_symbol_qualified, to_symbol_qualified, edge_type, source_id)
     SELECT cc.id, 'src/main.ts::run', 'src/foo.ts::bar', 'calls', 'default'
       FROM content_chunks cc JOIN pages p ON p.id = cc.page_id WHERE p.slug = 'code/main'
     UNION ALL
     SELECT cc.id, 'src/foo.ts::bar', 'src/baz.ts::baz', 'calls', 'default'
       FROM content_chunks cc JOIN pages p ON p.id = cc.page_id WHERE p.slug = 'code/foo'
     UNION ALL
     SELECT cc.id, 'src/baz.ts::baz', 'fetch', 'calls', 'default'
       FROM content_chunks cc JOIN pages p ON p.id = cc.page_id WHERE p.slug = 'code/baz'`,
    [],
  );
}

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
});

afterAll(async () => {
  await engine.disconnect();
});

beforeEach(async () => {
  await resetPgliteState(engine);
});

describe('G4.6 cross-module Effect handler construction', () => {
  for (const name of CROSS_MODULE_OPERATIONS) {
    test(`${name} synchronously constructs an Effect before execution`, () => {
      assertEffectConstruction(name);
    });
  }
});

describe('G4.6 cross-module observable contracts through runOp', () => {
  test('extract_facts dry-run avoids extraction while recall and forget preserve the active-fact lifecycle', async () => {
    expect(
      await runOp(
        engine,
        'extract_facts',
        makeContext({ dryRun: true }),
        { turn_text: 'This text must not enter the facts pipeline during dry run.' },
      ),
    ).toEqual({ dry_run: true, action: 'extract_facts' });

    await engine.putPage('people/effect-contract', {
      type: 'person',
      title: 'Effect Contract',
      compiled_truth: 'A page anchors the canonical entity slug used by recall.',
      timeline: '',
    });
    const inserted = await engine.insertFact(
      {
        fact: 'A fact that must disappear from active recall after forgetting.',
        kind: 'fact',
        entity_slug: 'people/effect-contract',
        source: 'effect-cross-module-test',
      },
      { source_id: 'default' },
    );

    const recalled = await runOp(engine, 'recall', makeContext(), {
      entity: 'people/effect-contract',
    }) as {
      total: number;
      facts: Array<{ id: number; fact: string; expired_at: string | null }>;
    };
    expect(recalled).toMatchObject({
      total: 1,
      facts: [{ id: inserted.id, fact: 'A fact that must disappear from active recall after forgetting.', expired_at: null }],
    });

    const forgotten = await runOp(engine, 'forget_fact', makeContext(), {
      id: inserted.id,
      reason: 'no longer current',
    }) as { id: number; expired: boolean; reason: string };
    expect(forgotten).toMatchObject({ id: inserted.id, expired: true, reason: 'no longer current' });

    const afterForget = await runOp(engine, 'recall', makeContext(), {
      entity: 'people/effect-contract',
    }) as { total: number; facts: unknown[] };
    expect(afterForget).toEqual({ total: 0, facts: [] });
  });

  test('code_blast retains caller direction and code_flow retains terminal sink classification', async () => {
    await seedCodeFlowGraph();

    const blast = await runOp(engine, 'code_blast', makeContext(), {
      symbol: 'baz',
      source_id: 'default',
      depth: 5,
    }) as {
      result: string;
      depth_groups?: Array<{ depth: number; nodes: Array<{ symbol: string }> }>;
    };
    expect(blast.result).toBe('ok');
    expect(blast.depth_groups?.find((group) => group.depth === 1)?.nodes).toContainEqual(
      expect.objectContaining({ symbol: 'src/foo.ts::bar' }),
    );

    const flow = await runOp(engine, 'code_flow', makeContext(), {
      entry_point: 'run',
      source_id: 'default',
      depth: 5,
    }) as {
      result: string;
      terminal_nodes?: Array<{ symbol: string; sink_kind: string }>;
    };
    expect(flow.result).toBe('ok');
    expect(flow.terminal_nodes).toContainEqual({ symbol: 'fetch', sink_kind: 'http_call' });
  });

  test('get_calibration_profile returns null when a source has no resolved calibration history', async () => {
    expect(
      await runOp(engine, 'get_calibration_profile', makeContext(), {
        holder: 'people/effect-contract',
      }),
    ).toBeNull();
  });

  test('think prevents remote save and take requests from persisting', async () => {
    await withoutAnthropicKey(async () => {
      const result = await runOp(engine, 'think', makeContext({ remote: true }), {
        question: 'What changed in the Effect migration?',
        save: true,
        take: true,
      }) as {
        remote_persisted_blocked: boolean;
        saved_slug: string | null;
        warnings: string[];
      };
      expect(result).toMatchObject({
        remote_persisted_blocked: true,
        saved_slug: null,
      });
      expect(result.warnings).toContain('NO_ANTHROPIC_API_KEY');
    });
  });

  test('remote callers cannot read any skill filesystem surface until the owner publishes skills', async () => {
    const remoteContext = makeContext({ remote: true });
    for (const [name, params] of [
      ['list_skills', {}],
      ['get_skill', { name: 'effect-probe' }],
      ['list_brain_skillpack', {}],
    ] as const) {
      const error = await expectOperationFailure(runOp(engine, name, remoteContext, params));
      expect(error.code).toBe('permission_denied');
    }
  });

  test('run_onboard and run_skillopt preserve their pre-flight OperationError contracts', async () => {
    const onboardFailure = await expectOperationFailure(
      runOp(engine, 'run_onboard', makeContext({ remote: true }), { mode: 'auto' }),
    );
    expect(onboardFailure.toJSON()).toMatchObject({
      error: 'invalid_params',
      message: "mode='auto' requires max_usd (cron-safety cap)",
    });

    const skilloptFailure = await expectOperationFailure(
      runOp(engine, 'run_skillopt', makeContext(), { skill_name: '../outside-skills' }),
    );
    expect(skilloptFailure.code).toContain('skill_name must be kebab-case');
    expect(skilloptFailure.message).toBe('invalid_params');
  });
});
