import { describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';

const workerPath = path.join(import.meta.dir, '../src/core/minions/worker-effect.ts');
const workerSource = fs.readFileSync(workerPath, 'utf8');

/**
 * Effect worker regression contracts. Runtime lifecycle behaviour is exercised
 * by effect-minion-worker-lifecycle.test.ts; these pins retain the source-level
 * guardrails around the scoped implementation.
 */
describe('EffectMinionWorker lease and cancellation contracts', () => {
  test('runs a renewable lease in the handler scope and turns a lost lease into a typed failure', () => {
    expect(workerSource).toMatch(/const renewal = \(job: MinionJob, lockToken: string\)/);
    expect(workerSource).toMatch(/queue\.renewLock\(job\.id, lockToken, lockDuration\)/);
    expect(workerSource).toMatch(/reason: 'lease_lost'/);
    expect(workerSource).toMatch(/Effect\.forever/);
    expect(workerSource).toMatch(/Effect\.raceFirst\(timed, renewal\(job, lockToken\)\)/);
  });

  test('completes successful handlers but does not consume an attempt after lease loss', () => {
    expect(workerSource).toMatch(/queue\.completeJob\(job\.id, lockToken, asResult\(result\)\)/);
    expect(workerSource).toMatch(/error instanceof MinionError && error\.reason === 'lease_lost'\s*\? Effect\.void\s*:\s*fail/);
    expect(workerSource).toMatch(/queue\.failJob\(job\.id, lockToken, message\(error\), status, backoffMs\)/);
  });

  test('scopes the handler and guarantees accounting plus semaphore release under interruption', () => {
    expect(workerSource).toMatch(/Effect\.scoped\(/);
    expect(workerSource).toMatch(/Effect\.ensuring\(Ref\.update\(running/);
    expect(workerSource).toMatch(/Effect\.ensuring\(semaphore\.release\(1\)\)/);
    expect(workerSource).toMatch(/const stop = Ref\.set\(stopping, true\)/);
    expect(workerSource).toMatch(/Effect\.forkScoped\(execute\(job, lockToken, handler\)\)/);
  });
});
