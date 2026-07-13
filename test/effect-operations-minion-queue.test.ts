import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { Effect } from 'effect';

import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import {
  OperationError,
  operationsByName,
  type OperationContext,
} from '../src/core/operations.ts';
import { runOp } from './helpers/operations.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';

type MinionQueueOperation =
  | 'submit_job'
  | 'submit_agent'
  | 'get_job'
  | 'list_jobs'
  | 'cancel_job'
  | 'retry_job'
  | 'get_job_progress'
  | 'pause_job'
  | 'resume_job'
  | 'replay_job'
  | 'send_job_message'
  | 'chronicle_backfill';

interface JobRecord {
  readonly id: number;
  readonly name: string;
  readonly status: string;
  readonly data: Record<string, unknown>;
  readonly progress: unknown;
  readonly error_text: string | null;
}

const MINION_QUEUE_OPERATIONS: readonly MinionQueueOperation[] = [
  'submit_job',
  'submit_agent',
  'get_job',
  'list_jobs',
  'cancel_job',
  'retry_job',
  'get_job_progress',
  'pause_job',
  'resume_job',
  'replay_job',
  'send_job_message',
  'chronicle_backfill',
];

const EFFECT_PROBES: Record<MinionQueueOperation, Record<string, unknown>> = {
  submit_job: { name: 'effect-probe' },
  submit_agent: { prompt: 'effect probe' },
  get_job: { id: 1 },
  list_jobs: { limit: 1 },
  cancel_job: { id: 1 },
  retry_job: { id: 1 },
  get_job_progress: { id: 1 },
  pause_job: { id: 1 },
  resume_job: { id: 1 },
  replay_job: { id: 1 },
  send_job_message: { id: 1, payload: { probe: true } },
  chronicle_backfill: { dry_run: true },
};

let engine: PGLiteEngine;

function makeContext(overrides: Partial<OperationContext> = {}): OperationContext {
  return {
    engine,
    config: { engine: 'pglite' },
    logger: console,
    dryRun: false,
    remote: false,
    sourceId: 'default',
    ...overrides,
  };
}

async function callOperation(
  name: MinionQueueOperation,
  params: Record<string, unknown>,
  context = makeContext(),
): Promise<unknown> {
  return runOp(engine, name, context, params);
}

async function failureFrom(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error('Expected operation execution to reject');
}

// Construction must be lazy: a migrated handler asks for the engine through
// the Effect service context only when the Effect is run.
const effectProbeEngine = new Proxy(
  { kind: 'pglite' } as unknown as BrainEngine,
  {
    get(_target, property) {
      if (property === 'kind') return 'pglite';
      throw new Error(`unexpected direct ctx.engine access while constructing an Effect: ${String(property)}`);
    },
  },
);

function effectFromHandler(
  name: MinionQueueOperation,
  context: OperationContext,
  params: Record<string, unknown>,
): void {
  const result = operationsByName[name].handler(context, params);
  if (!Effect.isEffect(result)) {
    // Pre-migration Promise handlers can reject after their first lazy import.
    // Observe that rejection so the red contract cannot leak across test files.
    void Promise.resolve(result).catch(() => undefined);
  }
  expect(
    Effect.isEffect(result),
    `${name}.handler must synchronously construct an Effect before execution`,
  ).toBe(true);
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
  // resetPgliteState clears config; MinionQueue.ensureSchema requires the
  // migration marker even though the schema remains initialized.
  await engine.setConfig('version', '85');
});

describe('G4.5 MinionQueue Effect handler construction', () => {
  for (const name of MINION_QUEUE_OPERATIONS) {
    test(`${name} synchronously constructs an Effect before execution`, () => {
      effectFromHandler(
        name,
        makeContext({
          engine: effectProbeEngine,
          dryRun: operationsByName[name].mutating === true,
        }),
        EFFECT_PROBES[name],
      );
    });
  }
});

describe('G4.5 MinionQueue observable operation contracts through runOp', () => {
  test('preserves job retrieval, scoped list filtering, structured progress, and typed missing-job identity', async () => {
    const created = await callOperation('submit_job', {
      name: 'contract-read',
      data: { request: 'read' },
    }) as JobRecord;
    await callOperation('submit_job', { name: 'contract-other', data: { request: 'other' } });

    expect(created).toMatchObject({ name: 'contract-read', status: 'waiting', data: { request: 'read' } });

    const fetched = await callOperation('get_job', { id: created.id }) as JobRecord;
    expect(fetched).toMatchObject({ id: created.id, name: 'contract-read', status: 'waiting', data: { request: 'read' } });

    const filtered = await callOperation('list_jobs', { name: 'contract-read', limit: 1 }) as JobRecord[];
    expect(filtered).toHaveLength(1);
    expect(filtered[0]).toMatchObject({ id: created.id, name: 'contract-read', status: 'waiting' });

    const progress = await callOperation('get_job_progress', { id: created.id });
    expect(progress).toEqual({ id: created.id, name: 'contract-read', status: 'waiting', progress: null });

    const missing = await failureFrom(callOperation('get_job', { id: 999_999 }));
    expect(missing).toBeInstanceOf(OperationError);
    if (!(missing instanceof OperationError)) {
      throw new Error('get_job missing-job failure did not preserve OperationError identity');
    }
    expect(missing.toJSON()).toEqual({
      error: 'invalid_params',
      message: 'Job not found: 999999',
      suggestion: undefined,
      docs: undefined,
    });
  });

  test('preserves queue state transitions and makes sent messages observable to the recipient', async () => {
    const pausable = await callOperation('submit_job', { name: 'contract-pause', data: {} }) as JobRecord;
    expect(await callOperation('pause_job', { id: pausable.id })).toEqual({ id: pausable.id, status: 'paused' });
    expect(await callOperation('resume_job', { id: pausable.id })).toEqual({ id: pausable.id, status: 'waiting' });

    const cancellable = await callOperation('submit_job', { name: 'contract-cancel', data: {} }) as JobRecord;
    const cancelled = await callOperation('cancel_job', { id: cancellable.id }) as JobRecord;
    expect(cancelled).toMatchObject({ id: cancellable.id, status: 'cancelled' });

    const retryable = await callOperation('submit_job', { name: 'contract-retry', data: {} }) as JobRecord;
    await engine.executeRaw(
      `UPDATE minion_jobs SET status = 'failed', error_text = 'contract failure' WHERE id = $1`,
      [retryable.id],
    );
    const retried = await callOperation('retry_job', { id: retryable.id }) as JobRecord;
    expect(retried).toMatchObject({ id: retryable.id, status: 'waiting', error_text: null });

    const messageable = await callOperation('submit_job', { name: 'contract-message', data: {} }) as JobRecord;
    const sent = await callOperation('send_job_message', {
      id: messageable.id,
      payload: { directive: 'continue with the queued work' },
    }) as { sent: boolean; message_id: number; job_id: number };
    expect(sent).toMatchObject({ sent: true, job_id: messageable.id });
    expect(sent.message_id).toBeGreaterThan(0);

    const inboxRows = await engine.executeRaw<{ job_id: number; sender: string; payload: string | Record<string, unknown> }>(
      `SELECT job_id, sender, payload FROM minion_inbox WHERE id = $1`,
      [sent.message_id],
    );
    expect(inboxRows).toHaveLength(1);
    const payload = typeof inboxRows[0].payload === 'string'
      ? JSON.parse(inboxRows[0].payload)
      : inboxRows[0].payload;
    expect({ job_id: inboxRows[0].job_id, sender: inboxRows[0].sender, payload }).toEqual({
      job_id: messageable.id,
      sender: 'admin',
      payload: { directive: 'continue with the queued work' },
    });
  });

  test('replays a terminal job with merged data while preserving typed and plain error identities', async () => {
    const original = await callOperation('submit_job', {
      name: 'contract-replay',
      data: { topic: 'effect migration', depth: 'shallow' },
    }) as JobRecord;
    await engine.executeRaw(
      `UPDATE minion_jobs SET status = 'completed', finished_at = now() WHERE id = $1`,
      [original.id],
    );

    const replay = await callOperation('replay_job', {
      id: original.id,
      data_overrides: { depth: 'deep', audience: 'maintainers' },
    }) as { id: number; name: string; status: string; source_id: number };
    expect(replay).toMatchObject({ name: 'contract-replay', status: 'waiting', source_id: original.id });
    expect(replay.id).not.toBe(original.id);

    const replayed = await callOperation('get_job', { id: replay.id }) as JobRecord;
    expect(replayed.data).toEqual({
      topic: 'effect migration',
      depth: 'deep',
      audience: 'maintainers',
    });

    const plainFailure = await failureFrom(callOperation('submit_job', { name: '   ' }));
    expect(plainFailure).toBeInstanceOf(Error);
    expect(plainFailure).not.toBeInstanceOf(OperationError);
    if (!(plainFailure instanceof Error)) {
      throw new Error('empty job name did not preserve a plain Error identity');
    }
    expect(plainFailure.message).toBe('Job name cannot be empty');
  });
});
