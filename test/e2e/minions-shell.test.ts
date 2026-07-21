/**
 * E2E Minions Shell Handler Tests — exercises the full lifecycle against real
 * Postgres: submit → worker claims → spawn → result → status flip.
 *
 * Unit tests in test/minions-shell.test.ts cover the handler in detail
 * (validation, env allowlist, abort, SIGTERM grace, audit log). These E2E
 * tests prove the wiring against real Postgres works end-to-end.
 *
 * Run: DATABASE_URL=... bun test test/e2e/minions-shell.test.ts
 */

import { describe, test, expect, beforeAll, afterAll, beforeEach } from 'bun:test';
import { hasDatabase, setupDB, teardownDB, getConn, getEngine } from './helpers.ts';
import { PostgresEngine } from '../../src/core/postgres-engine.ts';
import { MinionQueueService, makeMinionQueueLayer, type MinionQueueEffectService } from '../../src/core/minions/effect-services.ts'
import { makeMinionWorkerService } from '../../src/core/minions/worker-effect.ts';
import { shellHandler } from '../../src/core/minions/handlers/shell.ts';
import { Effect } from 'effect';
import { runGatewayRuntimeTest } from '../helpers/ai-gateway.ts';
import { runMigrations } from '../../src/core/migrate.ts';
import type { OperationContext } from '../../src/core/operations.ts';
import { runOp } from '../helpers/operations.ts';

const skip = !hasDatabase();
const describeE2E = skip ? describe.skip : describe;

if (skip) {
  console.log('Skipping E2E minions shell tests (DATABASE_URL not set)');
}

async function makeEngine(): Promise<PostgresEngine> {
  const url = process.env.DATABASE_URL!;
  const e = new PostgresEngine();
  await e.connect({ engine: 'postgres', database_url: url, poolSize: 4 });
  return e;
}

async function waitTerminal(
  queue: MinionQueueEffectService,
  id: number,
  timeoutMs = 15000,
): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const job = await Effect.runPromise(queue.getJob(id));
    if (job && ['completed', 'failed', 'dead', 'cancelled'].includes(job.status)) return job.status;
    await Effect.runPromise(Effect.sleep(100));
  }
  const job = await Effect.runPromise(queue.getJob(id));
  throw new Error(`job ${id} did not reach terminal state in ${timeoutMs}ms; last status=${job?.status}`);
}

async function makeShellWorker(queue: MinionQueueEffectService) {
  const worker = await Effect.runPromise(
    makeMinionWorkerService(queue, { pollInterval: 100, lockDuration: 30_000 }),
  );
  await Effect.runPromise(worker.register('shell', shellHandler));
  return worker;
}

describeE2E('E2E: Minions shell handler', () => {
  let originalAllowShellJobs: string | undefined;

  beforeAll(async () => {
    // The shell handler refuses to run unless GBRAIN_ALLOW_SHELL_JOBS=1 is
    // set on the worker process (defense-in-depth: the env var is the
    // operator-trust gate, separate from the trusted-add allowProtectedSubmit
    // flag). The PGLite sibling test sets this in its beforeAll for the same
    // reason; without it shell jobs land in `dead`.
    originalAllowShellJobs = process.env.GBRAIN_ALLOW_SHELL_JOBS;
    process.env.GBRAIN_ALLOW_SHELL_JOBS = '1';
    await setupDB();
    await runMigrations(getEngine());
  }, 30_000);

  afterAll(async () => {
    await teardownDB();
    if (originalAllowShellJobs === undefined) {
      delete process.env.GBRAIN_ALLOW_SHELL_JOBS;
    } else {
      process.env.GBRAIN_ALLOW_SHELL_JOBS = originalAllowShellJobs;
    }
  });

  beforeEach(async () => {
    const conn = getConn();
    await conn.unsafe(`TRUNCATE minion_attachments, minion_inbox, minion_jobs RESTART IDENTITY CASCADE`);
  });

  test('CLI submit → worker claims → shell runs → completes', async () => {
    const engine = await makeEngine();
    try {
      const queue = await Effect.runPromise(Effect.gen(function* () { return yield* MinionQueueService; }).pipe(Effect.provide(makeMinionQueueLayer(engine))));
      const job = await Effect.runPromise(queue.add(
        'shell',
        { cmd: 'echo hello', cwd: '/tmp' },
        {},
        { allowProtectedSubmit: true },
      ));
      expect(job.name).toBe('shell');

      const worker = await makeShellWorker(queue);
      const runPromise = runGatewayRuntimeTest(Effect.scoped(worker.run));

      try {
        // 20s tolerates DB warmup variance when run after other E2E files
        const status = await waitTerminal(queue, job.id, 20000);
        expect(status).toBe('completed');
        const final = await Effect.runPromise(queue.getJob(job.id));
        expect((final!.result as any).exit_code).toBe(0);
        expect((final!.result as any).stdout_tail).toBe('hello\n');
      } finally {
        await Effect.runPromise(worker.stop);
        await runPromise;
      }
    } finally {
      await engine.disconnect();
    }
  }, 45000);

  test('MinionQueue.add("shell",...) without trusted arg → throws (defense-in-depth)', async () => {
    const engine = await makeEngine();
    try {
      const queue = await Effect.runPromise(Effect.gen(function* () { return yield* MinionQueueService; }).pipe(Effect.provide(makeMinionQueueLayer(engine))));
      await expect(Effect.runPromise(queue.add('shell', { cmd: 'echo ok', cwd: '/tmp' }))).rejects.toThrow(/protected job name/);
      // Whitespace bypass defense (Codex #1)
      await expect(Effect.runPromise(queue.add(' shell ', { cmd: 'echo ok', cwd: '/tmp' }))).rejects.toThrow(/protected job name/);
    } finally {
      await engine.disconnect();
    }
  });

  test('submit_job with ctx.remote=true rejects shell (MCP guard)', async () => {
    const engine = await makeEngine();
    try {
      const context: OperationContext = {
        engine,
        config: { engine: 'postgres' } as OperationContext['config'],
        logger: console,
        remote: true,
        dryRun: false,
        sourceId: 'default',
      };
      await expect(
        runOp(
          engine,
          'submit_job',
          context,
          { name: 'shell', data: { cmd: 'echo hi', cwd: '/tmp' } },
        ),
      ).rejects.toThrow(/permission_denied|cannot be submitted over MCP/i);
    } finally {
      await engine.disconnect();
    }
  });

  test('submit_job with ctx.remote=false allows shell (CLI path)', async () => {
    const engine = await makeEngine();
    try {
      const context: OperationContext = {
        engine,
        config: { engine: 'postgres' } as OperationContext['config'],
        logger: console,
        remote: false,
        dryRun: false,
        sourceId: 'default',
      };
      const result = await runOp(
        engine,
        'submit_job',
        context,
        { name: 'shell', data: { cmd: 'echo hi', cwd: '/tmp' } },
      );
      if (result === null || typeof result !== 'object' || !('name' in result) || !('status' in result)) {
        throw new Error('submit_job did not return a job record');
      }
      expect(result.name).toBe('shell');
      expect(result.status).toBe('waiting');
    } finally {
      await engine.disconnect();
    }
  });
});
