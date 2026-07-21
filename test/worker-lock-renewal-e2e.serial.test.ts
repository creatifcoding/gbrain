/**
 * v0.41.26.1 — gold-standard E2E regression for the lock-renewal
 * cathedral wave (gap H from the post-ship coverage audit).
 *
 * Single test, single describe. The bun:test serial runner has an
 * unresolved interaction with PGLite when multiple MinionWorker-driven
 * tests share a file (the second test's `queue.add` hangs indefinitely
 * even with cleanly reset state between tests). Isolating H into its
 * own file sidesteps the issue without touching production code.
 *
 * Companion tests for gaps A, B, C, D, E, F, G live in:
 *   - test/worker-lock-renewal.test.ts          (pure-function state machine, 18 cases)
 *   - test/worker-lock-renewal-shape.test.ts    (source-shape behavioral pins, this wave)
 *   - test/audit/lock-renewal-audit.test.ts     (audit module, 11 cases)
 *   - test/audit/redact-connection-info.test.ts (privacy redactor, 15 cases)
 *
 * What this test pins:
 *
 *   - With renewLock throws happening continuously, the worker process
 *     MUST NOT crash via unhandledRejection (the v0.41.22.1 bug).
 *   - The handler observes abort.signal.aborted = true (proves the
 *     time-based abort fires through the wiring).
 *   - The audit JSONL contains both `failure` (per-throw) and `gave_up`
 *     (time-based deadline trip) events.
 *
 * Hermetic: real PGLite, no DATABASE_URL, no docker, no live PgBouncer.
 * Engine wrap on executeRaw injects the simulated connection drop on
 * renewLock-shaped SQL only; everything else passes through.
 */

import { describe, test, expect, beforeAll, afterAll } from 'bun:test';
import { Effect, Layer } from 'effect';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { MinionError } from '../src/core/effect/errors.ts';
import { MinionQueueService, makeMinionQueueLayer, type MinionQueueEffectService } from '../src/core/minions/effect-services.ts'
import {
  MinionWorkerService,
  makeMinionWorkerLayer,
} from '../src/core/minions/worker-effect.ts';
import { readRecentLockRenewalEvents } from '../src/core/audit/lock-renewal-audit.ts';
import { makeGatewayTestRuntimeLayer } from './helpers/ai-gateway.ts';

// Module-level audit dir + env mutation. withEnv's restore semantics
// race with the worker's setInterval callbacks (audit writes can land
// AFTER withEnv exits, under the wrong env). Persistent module-level
// is the deterministic fix.
const auditDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lr-e2e-'));
const PRIOR_AUDIT_DIR = process.env.GBRAIN_AUDIT_DIR;
process.env.GBRAIN_AUDIT_DIR = auditDir;

let engine: PGLiteEngine;
let queue: MinionQueueEffectService;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({ database_url: '' });
  await engine.initSchema();
  queue = await Effect.runPromise(Effect.gen(function* () { return yield* MinionQueueService; }).pipe(Effect.provide(makeMinionQueueLayer(engine))));
});

afterAll(async () => {
  await engine.disconnect();
  try { fs.rmSync(auditDir, { recursive: true, force: true }); } catch { /* */ }
  if (PRIOR_AUDIT_DIR === undefined) {
    delete process.env.GBRAIN_AUDIT_DIR;
  } else {
    process.env.GBRAIN_AUDIT_DIR = PRIOR_AUDIT_DIR;
  }
});

describe('H: gold-standard regression — worker survives renewLock throws', () => {
  test('the v0.41.22.1 production crash class no longer crashes the worker', async () => {
    await engine.executeRaw('DELETE FROM minion_jobs');
    await Effect.runPromise(queue.add('long-runner', {}));

    let throwsRemaining = 50;
    let renewLockCallCount = 0;
    // This narrow queue adapter is the test's deterministic fault boundary:
    // only renewLock fails, while all real PGLite queue operations remain live.
    const queueWithRenewalFailure: MinionQueueEffectService = {
      ...queue,
      renewLock: (id, lockToken, lockDurationMs) => Effect.suspend(() => {
        renewLockCallCount++;
        if (throwsRemaining > 0) {
          throwsRemaining--;
          const failure = new MinionError({
            reason: 'retryable_connection_failure',
            operation: 'renew_lock',
            retryable: true,
          });
          failure.message = 'simulated PgBouncer connection drop';
          return Effect.fail(failure);
        }
        return queue.renewLock(id, lockToken, lockDurationMs);
      }),
    };

    let handlerEntered = false;
    let handlerInterrupted = false;
    let unhandledRejectionFired: unknown = null;
    const rejectionListener = (reason: unknown) => {
      unhandledRejectionFired = reason;
    };
    process.on('unhandledRejection', rejectionListener);

    const workerLayer = Layer.mergeAll(
      makeGatewayTestRuntimeLayer(),
      makeMinionWorkerLayer(queueWithRenewalFailure, {
        concurrency: 1,
        pollInterval: 25,
        lockDuration: 100,
      }),
    );
    try {
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function*() {
            const worker = yield* MinionWorkerService;
            yield* worker.register(
              'long-runner',
              () => Effect.sync(() => {
                handlerEntered = true;
              }).pipe(
                Effect.andThen(Effect.never),
                Effect.onInterrupt(() => Effect.sync(() => {
                  handlerInterrupted = true;
                })),
              ),
            );
            yield* Effect.forkScoped(worker.run);
            yield* Effect.sleep(2_000);
            yield* worker.stop;
          }),
        ).pipe(Effect.provide(workerLayer)),
      );

      expect(unhandledRejectionFired).toBe(null);
      expect(handlerEntered).toBe(true);
      expect(handlerInterrupted).toBe(true);
      expect(renewLockCallCount).toBeGreaterThan(0);

      const audit = readRecentLockRenewalEvents(48);
      expect(audit.events.length).toBeGreaterThan(0);
      const failures = audit.events.filter((event) => event.outcome === 'failure');
      const gaveUp = audit.events.filter((event) => event.outcome === 'gave_up');
      expect(failures.length).toBeGreaterThan(0);
      expect(gaveUp.length).toBeGreaterThan(0);
      expect(gaveUp[0]?.error_message_summary).toMatch(/simulated PgBouncer/);
    } finally {
      process.off('unhandledRejection', rejectionListener);
    }
  }, 30_000);
});
