/**
 * v0.38 autopilot-cycle handler — source_id validation + archive recheck.
 *
 * Covers the codex r1 P1-5 finding: archived-source recheck must happen
 * before lock acquisition (handler entry, not deep in runPhaseSync).
 * Also covers codex r2 P1-B (source_id validation at primitive layer).
 */
import { describe, test, expect, beforeAll, afterAll, beforeEach } from 'bun:test';
import { Effect, Ref } from 'effect';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { MinionError } from '../src/core/effect/errors.ts';
import type { AiGateway } from '../src/core/ai/gateway.ts';
import type { BudgetTrackerService } from '../src/core/budget/budget-tracker.ts';
import type { MinionWorkerEffectService } from '../src/core/minions/worker-effect.ts';
import type { EffectMinionHandler, EffectMinionJobContext } from '../src/core/minions/types.ts';
import { registerBuiltinHandlers } from '../src/commands/jobs.ts';
import { makeGatewayTestRuntimeLayer } from './helpers/ai-gateway.ts';
import { mkdtempSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
let engine: PGLiteEngine;
let brainDir: string;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({ database_url: '' }); // in-memory
  await engine.initSchema();
}, 60_000);

afterAll(async () => {
  await engine.disconnect();
});

beforeEach(async () => {
  // Targeted DELETE preserves the `config.version` key that
  // MinionQueue.ensureSchema requires (full resetPgliteState wipes it).
  // Same pattern as test/minions.test.ts.
  await engine.executeRaw('DELETE FROM minion_jobs').catch(() => {});
  await engine.executeRaw('DELETE FROM gbrain_cycle_locks').catch(() => {});
  await engine.executeRaw(`DELETE FROM sources WHERE id <> 'default'`).catch(() => {});
  brainDir = mkdtempSync(join(tmpdir(), 'gbrain-autopilot-handler-'));
});

async function seedSource(id: string, opts: { archived?: boolean } = {}): Promise<void> {
  await engine.executeRaw(
    `INSERT INTO sources (id, name, local_path, config, archived, created_at)
     VALUES ($1, $2, $3, '{}'::jsonb, $4, NOW())
     ON CONFLICT (id) DO UPDATE SET archived = EXCLUDED.archived`,
    [id, id, brainDir, opts.archived === true],
  );
}

/**
 * Captures the registered handler through a complete, deterministic worker
 * service adapter. This remains a handler-level test: the production worker
 * lifecycle is intentionally exercised by the dedicated worker E2Es.
 */
const autopilotHandler = (): Effect.Effect<EffectMinionHandler, MinionError> =>
  Effect.gen(function*() {
    const registered = yield* Ref.make<EffectMinionHandler | null>(null);
    const worker: MinionWorkerEffectService = {
      register: (name, handler) => name === 'autopilot-cycle'
        ? Ref.set(registered, handler)
        : Effect.void,
      registeredNames: Effect.succeed([]),
      health: Effect.succeed({
        registered: 0,
        running: 0,
        stopping: false,
        rssWatchdogTriggered: false,
        unhealthy: null,
      }),
      stop: Effect.void,
      run: Effect.never,
    };
    yield* registerBuiltinHandlers(worker, engine, { quiet: true });
    const handler = yield* Ref.get(registered);
    if (handler === null) {
      return yield* Effect.fail(new MinionError({
        reason: 'job_not_found',
        operation: 'autopilot-cycle handler registration',
        retryable: false,
      }));
    }
    return handler;
  });

const handlerContext = (data: Record<string, unknown>): EffectMinionJobContext => ({
  id: 1,
  name: 'autopilot-cycle',
  data,
  attempts_made: 0,
  updateProgress: () => Effect.void,
  updateTokens: () => Effect.void,
  log: () => Effect.void,
  isActive: () => Effect.succeed(true),
  readInbox: () => Effect.succeed([]),
});

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null;

const asHandlerResult = (value: unknown): { partial: boolean; status: string; report: Record<string, unknown> } => {
  if (
    !isRecord(value) ||
    typeof value.partial !== 'boolean' ||
    typeof value.status !== 'string' ||
    !isRecord(value.report)
  ) {
    throw new TypeError('autopilot-cycle handler returned an invalid result');
  }
  return { partial: value.partial, status: value.status, report: value.report };
};

function runHandlerOnce(jobData: Record<string, unknown>): Promise<{ partial: boolean; status: string; report: Record<string, unknown> }> {
  return Effect.runPromise(
    Effect.gen(function*() {
      // registerBuiltinHandlers accepts the broad public handler signature.
      // This test narrows it at the deterministic gateway runtime boundary.
      const handler: EffectMinionHandler<unknown, AiGateway | BudgetTrackerService> = yield* autopilotHandler();
      return yield* handler(handlerContext(jobData));
    }).pipe(
      Effect.map(asHandlerResult),
      Effect.provide(makeGatewayTestRuntimeLayer()),
    ),
  );
}

describe('autopilot-cycle handler source_id validation + archive recheck', () => {
  test('missing source_id (legacy caller) runs cycle normally', async () => {
    const result = await runHandlerOnce({ repoPath: brainDir, phases: ['lint'] });
    // status is whatever runCycle decided; just ensure handler didn't reject
    expect(['ok', 'clean', 'partial', 'failed', 'skipped']).toContain(result.status);
  });

  test('valid source_id + existing source runs cycle', async () => {
    await seedSource('alpha');
    const result = await runHandlerOnce({ repoPath: brainDir, source_id: 'alpha', phases: ['lint'] });
    expect(['ok', 'clean']).toContain(result.status);
  });

  test('source_id pointing at non-existent source returns skipped', async () => {
    const result = await runHandlerOnce({ repoPath: brainDir, source_id: 'no-such-source', phases: ['lint'] });
    expect(result.status).toBe('skipped');
    expect(result.report.reason).toBe('source_not_found');
  });

  test('source_id pointing at archived source returns skipped (codex P1-5)', async () => {
    await seedSource('archived-src', { archived: true });
    const result = await runHandlerOnce({ repoPath: brainDir, source_id: 'archived-src', phases: ['lint'] });
    expect(result.status).toBe('skipped');
    expect(result.report.reason).toBe('source_archived');
  });

  test('malformed source_id (regex fail) throws (codex P1-B)', async () => {
    await expect(
      runHandlerOnce({ repoPath: brainDir, source_id: 'BAD ID', phases: ['lint'] }),
    ).rejects.toMatchObject({
      reason: 'job_not_found',
      operation: 'autopilot-cycle.source_id',
      retryable: false,
    });
  });

  test('non-string source_id throws', async () => {
    await expect(
      runHandlerOnce({ repoPath: brainDir, source_id: 42, phases: ['lint'] }),
    ).rejects.toMatchObject({
      reason: 'job_not_found',
      operation: 'autopilot-cycle.source_id',
      retryable: false,
    });
  });

  test('explicit pull: false overrides default pull: true', async () => {
    // Behavior check via lack-of-throw + return shape — no actual pull
    // is invoked because the phase set is just ['lint'].
    await seedSource('echo');
    const result = await runHandlerOnce({ repoPath: brainDir, source_id: 'echo', pull: false, phases: ['lint'] });
    expect(['ok', 'clean']).toContain(result.status);
  });
});
