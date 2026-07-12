/**
 * Lane 1B regression + coverage for the v0.15 queue changes:
 *
 *  - failJob emits child_done(outcome='failed'|'dead') on terminal transition,
 *    BEFORE the parent-terminal UPDATE (insertion order matters so the EXISTS
 *    guard on inbox writes doesn't drop the row on fail_parent paths).
 *  - cancelJob emits child_done(outcome='cancelled') to every descendant's
 *    parent inbox.
 *  - handleTimeouts emits child_done(outcome='timeout') to the parent inbox.
 *  - Parent-resolution terminal set includes 'failed' so a failed child with
 *    on_child_fail='continue' unblocks the aggregator.
 *  - MinionJobInput.max_stalled threads through MinionQueue.add() on INSERT.
 */

import { describe, test, expect, beforeAll, afterAll, beforeEach } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { MinionQueue } from '../src/core/minions/queue.ts';
import type { ChildDoneMessage } from '../src/core/minions/types.ts';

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
  await engine.executeRaw('DELETE FROM minion_jobs');
});

// Helper: read all child_done payloads from a parent's inbox.
async function readChildDoneInbox(
  parentId: number,
  targetEngine: PGLiteEngine = engine,
): Promise<ChildDoneMessage[]> {
  const rows = await targetEngine.executeRaw<{ payload: unknown }>(
    `SELECT payload FROM minion_inbox WHERE job_id = $1 ORDER BY id`,
    [parentId]
  );
  return rows
    .map(r => (typeof r.payload === 'string' ? JSON.parse(r.payload) : r.payload) as ChildDoneMessage)
    .filter(p => p?.type === 'child_done');
}

let tokenSeq = 0;
function nextToken() { return `tok-${++tokenSeq}`; }

class FakeDeadlock extends Error {
  code = '40P01';

  constructor() {
    super('deadlock detected');
    this.name = 'FakeDeadlock';
  }
}

class DeadlockOnceEngine extends PGLiteEngine {
  private armedDeadlock = false;

  armDeadlock(): void {
    this.armedDeadlock = true;
  }

  async executeRaw<T = Record<string, unknown>>(
    sql: string,
    params?: unknown[],
    opts?: { signal?: AbortSignal },
  ): Promise<T[]> {
    if (this.armedDeadlock) {
      this.armedDeadlock = false;
      throw new FakeDeadlock();
    }
    return super.executeRaw<T>(sql, params, opts);
  }
}

// Claim + fail the next job on the default queue for the given name.
async function claimAndFail(name: string, newStatus: 'failed' | 'dead', errorText = 'boom') {
  const token = nextToken();
  const claimed = await queue.claim(token, 30000, 'default', [name]);
  if (!claimed) throw new Error(`nothing to claim for ${name}`);
  return queue.failJob(claimed.id, token, errorText, newStatus);
}

// Claim + complete the next job on the default queue for the given name.
async function claimAndComplete(name: string, result: Record<string, unknown> = {}) {
  const token = nextToken();
  const claimed = await queue.claim(token, 30000, 'default', [name]);
  if (!claimed) throw new Error(`nothing to claim for ${name}`);
  return queue.completeJob(claimed.id, token, result);
}

describe('v0.15 child_done emission', () => {
  test('completeJob emits child_done with outcome=complete (regression)', async () => {
    const parent = await queue.add('parent', {});
    const child = await queue.add('child', {}, { parent_job_id: parent.id, on_child_fail: 'continue' });

    await claimAndComplete('child', { ok: 1 });

    const msgs = await readChildDoneInbox(parent.id);
    expect(msgs.length).toBe(1);
    expect(msgs[0].outcome).toBe('complete');
    expect(msgs[0].child_id).toBe(child.id);
    expect(msgs[0].result).toEqual({ ok: 1 });
    expect(msgs[0].error).toBeUndefined();
  });

  test('failJob emits child_done(outcome=failed) on terminal failure with on_child_fail=continue', async () => {
    const parent = await queue.add('parent', {});
    const child = await queue.add('child', {}, { parent_job_id: parent.id, on_child_fail: 'continue' });

    await claimAndFail('child', 'failed', 'kaboom');

    const msgs = await readChildDoneInbox(parent.id);
    expect(msgs.length).toBe(1);
    expect(msgs[0].outcome).toBe('failed');
    expect(msgs[0].error).toBe('kaboom');
  });

  test('failJob emits child_done(outcome=dead) when newStatus=dead', async () => {
    const parent = await queue.add('parent', {});
    const child = await queue.add('child', {}, { parent_job_id: parent.id, on_child_fail: 'continue' });

    await claimAndFail('child', 'dead', 'exceeded attempts');

    const msgs = await readChildDoneInbox(parent.id);
    expect(msgs.length).toBe(1);
    expect(msgs[0].outcome).toBe('dead');
  });

  test('failJob does NOT emit child_done on a delayed retry (not terminal)', async () => {
    const parent = await queue.add('parent', {});
    const child = await queue.add('child', {}, { parent_job_id: parent.id });

    const token = nextToken();
    const claimed = await queue.claim(token, 30000, 'default', ['child']);
    if (!claimed) throw new Error('no claim');
    await queue.failJob(claimed.id, token, 'transient', 'delayed', 1000);

    const msgs = await readChildDoneInbox(parent.id);
    expect(msgs.length).toBe(0);
  });

  test('failJob with fail_parent emits child_done BEFORE parent-terminal UPDATE (insertion order)', async () => {
    // Regression: if the parent-UPDATE ran first, the EXISTS guard on the
    // child_done INSERT would skip the row once parent.status='failed'. The
    // aggregator would then be unable to see the failure in its inbox.
    const parent = await queue.add('parent', {});
    const child = await queue.add('child', {}, { parent_job_id: parent.id, on_child_fail: 'fail_parent' });

    await claimAndFail('child', 'failed', 'parent kill');

    const msgs = await readChildDoneInbox(parent.id);
    expect(msgs.length).toBe(1);
    expect(msgs[0].outcome).toBe('failed');

    // And the parent-terminal UPDATE still ran.
    const parentNow = await queue.getJob(parent.id);
    expect(parentNow?.status).toBe('failed');
  });

  test('cancelJob on an individual child emits child_done(outcome=cancelled) to its aggregator parent', async () => {
    // This is the real codex scenario: the aggregator (parent) is alive in
    // waiting-children, and a sibling child gets cancelled. The aggregator
    // must see the child_done so it can count "N children resolved" and
    // eventually produce its summary.
    const parent = await queue.add('parent', {});
    const c1 = await queue.add('child1', {}, { parent_job_id: parent.id, on_child_fail: 'continue' });

    await queue.cancelJob(c1.id);

    const msgs = await readChildDoneInbox(parent.id);
    expect(msgs.length).toBe(1);
    expect(msgs[0].outcome).toBe('cancelled');
    expect(msgs[0].child_id).toBe(c1.id);

    // And the aggregator parent itself was unblocked (no non-terminal kids).
    const p = await queue.getJob(parent.id);
    expect(p?.status).toBe('waiting');
  });

  test('cancelJob cascading from parent is a no-op for the terminal parent\'s inbox (by design)', async () => {
    // When the aggregator itself is cancelled, cascading also cancels its
    // children. The child_done writes for those children would target the
    // (now-terminal) parent's inbox — the EXISTS guard drops them, which is
    // correct: a cancelled aggregator won't process its inbox anyway.
    const parent = await queue.add('parent', {});
    await queue.add('child1', {}, { parent_job_id: parent.id });
    await queue.add('child2', {}, { parent_job_id: parent.id });

    await queue.cancelJob(parent.id);

    const msgs = await readChildDoneInbox(parent.id);
    expect(msgs.length).toBe(0);

    // But the cancellation itself succeeded.
    const p = await queue.getJob(parent.id);
    expect(p?.status).toBe('cancelled');
  });

  test('handleTimeouts emits child_done(outcome=timeout) to parent inbox', async () => {
    const parent = await queue.add('parent', {});
    const child = await queue.add('child', {}, { parent_job_id: parent.id, on_child_fail: 'continue' });

    const token = nextToken();
    const claimed = await queue.claim(token, 30000, 'default', ['child']);
    if (!claimed) throw new Error('no claim');
    // Force a past timeout_at for this claimed job.
    await engine.executeRaw(
      `UPDATE minion_jobs SET timeout_at = now() - interval '1 second' WHERE id = $1`,
      [claimed.id]
    );
    const timed = await queue.handleTimeouts();
    expect(timed.length).toBe(1);

    const msgs = await readChildDoneInbox(parent.id);
    expect(msgs.length).toBe(1);
    expect(msgs[0].outcome).toBe('timeout');
  });
});

describe('stalled child terminal completion', () => {
  test('a child stalled at its threshold dead-letters once, sends one child_done, and releases its aggregator parent', async () => {
    const parent = await queue.add('aggregator', {});
    const child = await queue.add('child', {}, {
      parent_job_id: parent.id,
      on_child_fail: 'continue',
      max_stalled: 1,
    });

    expect((await queue.getJob(parent.id))?.status).toBe('waiting-children');

    const childToken = nextToken();
    const claimedChild = await queue.claim(childToken, 30_000, 'default', ['child']);
    if (!claimedChild) throw new Error('child was not claimable');
    await engine.executeRaw(
      `UPDATE minion_jobs SET lock_until = now() - interval '1 second' WHERE id = $1`,
      [claimedChild.id],
    );

    await queue.handleStalled();
    await queue.handleStalled();

    expect(await queue.getJob(child.id)).toMatchObject({
      status: 'dead',
      stalled_counter: 1,
      error_text: 'max stalled count exceeded',
    });
    const childDone = await readChildDoneInbox(parent.id);
    expect(childDone).toHaveLength(1);
    expect(childDone[0]).toMatchObject({
      type: 'child_done',
      child_id: child.id,
      outcome: 'dead',
      error: 'max stalled count exceeded',
    });
    expect((await queue.getJob(parent.id))?.status).toBe('waiting');

    const claimedParent = await queue.claim(nextToken(), 30_000, 'default', ['aggregator']);
    expect(claimedParent?.id).toBe(parent.id);
  });
  test('a stalled fail_parent child emits one safe child_done before failing its parent', async () => {
    const parent = await queue.add('fail-parent-aggregator', {});
    const child = await queue.add('fail-parent-child', {}, {
      parent_job_id: parent.id,
      on_child_fail: 'fail_parent',
      max_stalled: 1,
    });
    const claimedChild = await queue.claim(
      nextToken(),
      30_000,
      'default',
      ['fail-parent-child'],
    );
    if (!claimedChild) throw new Error('child was not claimable');
    await engine.executeRaw(
      `UPDATE minion_jobs SET lock_until = now() - interval '1 second' WHERE id = $1`,
      [claimedChild.id],
    );

    const firstSweep = await queue.handleStalled();
    const repeatedSweep = await queue.handleStalled();

    expect(firstSweep.dead.map(job => job.id)).toEqual([child.id]);
    expect(repeatedSweep.dead).toEqual([]);
    expect(await queue.getJob(child.id)).toMatchObject({
      status: 'dead',
      error_text: 'max stalled count exceeded',
    });
    expect(await readChildDoneInbox(parent.id)).toEqual([
      expect.objectContaining({
        child_id: child.id,
        outcome: 'dead',
        error: 'max stalled count exceeded',
      }),
    ]);
    expect(await queue.getJob(parent.id)).toMatchObject({
      status: 'failed',
      error_text: 'child job stalled past max_stalled',
    });
    expect(
      await queue.claim(nextToken(), 30_000, 'default', ['fail-parent-aggregator']),
    ).toBeNull();
  });

  test('retries a deadlocked stalled-child terminal sweep without double-emitting child_done', async () => {
    const deadlockEngine = new DeadlockOnceEngine();
    await deadlockEngine.connect({ database_url: '' });
    await deadlockEngine.initSchema();
    const deadlockQueue = new MinionQueue(deadlockEngine);
    try {
      const parent = await deadlockQueue.add('deadlock-parent', {});
      const child = await deadlockQueue.add('deadlock-child', {}, {
        parent_job_id: parent.id,
        on_child_fail: 'fail_parent',
        max_stalled: 1,
      });
      const claimedChild = await deadlockQueue.claim(
        nextToken(),
        30_000,
        'default',
        ['deadlock-child'],
      );
      if (!claimedChild) throw new Error('child was not claimable');
      await deadlockEngine.executeRaw(
        `UPDATE minion_jobs SET lock_until = now() - interval '1 second' WHERE id = $1`,
        [claimedChild.id],
      );

      deadlockEngine.armDeadlock();
      const firstSweep = await deadlockQueue.handleStalled();
      const repeatedSweep = await deadlockQueue.handleStalled();

      expect(firstSweep.dead.map(job => job.id)).toEqual([child.id]);
      expect(repeatedSweep.dead).toEqual([]);
      expect(await deadlockQueue.getJob(child.id)).toMatchObject({
        status: 'dead',
        stalled_counter: 1,
        error_text: 'max stalled count exceeded',
      });
      expect(await readChildDoneInbox(parent.id, deadlockEngine)).toEqual([
        expect.objectContaining({
          child_id: child.id,
          outcome: 'dead',
          error: 'max stalled count exceeded',
        }),
      ]);
      expect(await deadlockQueue.getJob(parent.id)).toMatchObject({
        status: 'failed',
        error_text: 'child job stalled past max_stalled',
      });
    } finally {
      await deadlockEngine.disconnect();
    }
  });

  test('a stalled remove_dep child detaches, emits once to its original parent, and releases it', async () => {
    const parent = await queue.add('remove-dep-aggregator', {});
    const child = await queue.add('remove-dep-child', {}, {
      parent_job_id: parent.id,
      on_child_fail: 'remove_dep',
      max_stalled: 1,
    });
    const claimedChild = await queue.claim(
      nextToken(),
      30_000,
      'default',
      ['remove-dep-child'],
    );
    if (!claimedChild) throw new Error('child was not claimable');
    await engine.executeRaw(
      `UPDATE minion_jobs SET lock_until = now() - interval '1 second' WHERE id = $1`,
      [claimedChild.id],
    );

    await queue.handleStalled();
    await queue.handleStalled();

    expect(await queue.getJob(child.id)).toMatchObject({
      status: 'dead',
      parent_job_id: null,
      error_text: 'max stalled count exceeded',
    });
    expect(await readChildDoneInbox(parent.id)).toEqual([
      expect.objectContaining({
        child_id: child.id,
        outcome: 'dead',
        error: 'max stalled count exceeded',
      }),
    ]);
    expect((await queue.getJob(parent.id))?.status).toBe('waiting');
    expect(
      (await queue.claim(
        nextToken(),
        30_000,
        'default',
        ['remove-dep-aggregator'],
      ))?.id,
    ).toBe(parent.id);
  });

  test('two stalled siblings each emit one child_done and their continue parent releases once', async () => {
    const parent = await queue.add('sibling-aggregator', {});
    const firstChild = await queue.add('sibling-child-one', {}, {
      parent_job_id: parent.id,
      on_child_fail: 'continue',
      max_stalled: 1,
    });
    const secondChild = await queue.add('sibling-child-two', {}, {
      parent_job_id: parent.id,
      on_child_fail: 'continue',
      max_stalled: 1,
    });
    const claimedFirst = await queue.claim(
      nextToken(),
      30_000,
      'default',
      ['sibling-child-one'],
    );
    const claimedSecond = await queue.claim(
      nextToken(),
      30_000,
      'default',
      ['sibling-child-two'],
    );
    if (!claimedFirst || !claimedSecond) {
      throw new Error('both siblings were not claimable');
    }
    await engine.executeRaw(
      `UPDATE minion_jobs SET lock_until = now() - interval '1 second' WHERE id IN ($1, $2)`,
      [claimedFirst.id, claimedSecond.id],
    );

    const firstSweep = await queue.handleStalled();
    const repeatedSweep = await queue.handleStalled();

    expect(firstSweep.dead.map(job => job.id).sort()).toEqual(
      [firstChild.id, secondChild.id].sort(),
    );
    expect(repeatedSweep.dead).toEqual([]);
    const childDone = await readChildDoneInbox(parent.id);
    expect(
      childDone
        .map(({ child_id, outcome, error }) => ({ child_id, outcome, error }))
        .sort((left, right) => left.child_id - right.child_id),
    ).toEqual([
      {
        child_id: firstChild.id,
        outcome: 'dead',
        error: 'max stalled count exceeded',
      },
      {
        child_id: secondChild.id,
        outcome: 'dead',
        error: 'max stalled count exceeded',
      },
    ].sort((left, right) => left.child_id - right.child_id));
    expect((await queue.getJob(parent.id))?.status).toBe('waiting');
  });

});

describe('v0.15 parent-resolution terminal set', () => {
  test('failed child with on_child_fail=continue unblocks aggregator parent', async () => {
    const parent = await queue.add('parent', {});
    const c1 = await queue.add('child1', {}, { parent_job_id: parent.id, on_child_fail: 'continue' });
    const c2 = await queue.add('child2', {}, { parent_job_id: parent.id, on_child_fail: 'continue' });

    // Parent should be waiting-children after fan-out.
    let p = await queue.getJob(parent.id);
    expect(p?.status).toBe('waiting-children');

    // Fail c1.
    await claimAndFail('child1', 'failed');
    // Parent still waiting-children (c2 open).
    p = await queue.getJob(parent.id);
    expect(p?.status).toBe('waiting-children');

    // Complete c2.
    await claimAndComplete('child2', { ok: 1 });
    // Parent unblocked.
    p = await queue.getJob(parent.id);
    expect(p?.status).toBe('waiting');
  });

  test('all-failed children still unblock the parent', async () => {
    const parent = await queue.add('parent', {});
    const c1 = await queue.add('child1', {}, { parent_job_id: parent.id, on_child_fail: 'continue' });
    const c2 = await queue.add('child2', {}, { parent_job_id: parent.id, on_child_fail: 'continue' });

    await claimAndFail('child1', 'failed');
    await claimAndFail('child2', 'failed');

    const p = await queue.getJob(parent.id);
    expect(p?.status).toBe('waiting');
  });
});

describe('v0.16 MinionJobInput.max_stalled', () => {
  test('default max_stalled picks up schema DEFAULT when omitted (regression)', async () => {
    // v0.14.3 bumped the schema column DEFAULT from 1 → 5 (max_stalled becomes
    // tolerant of short-lock blips for long-running LLM handlers). The v0.16
    // queue.add conditional-insert skips the column when the caller omits it,
    // so the schema DEFAULT is what actually stores. Pin the current default
    // rather than hardcoding the number.
    const job = await queue.add('child', {});
    expect(job.max_stalled).toBeGreaterThanOrEqual(1);
    expect(job.max_stalled).toBeLessThanOrEqual(100);
    // As of v0.14.3 the default is 5. If someone re-migrates the default up,
    // this assertion will fire and they can update it intentionally.
    expect(job.max_stalled).toBe(5);
  });

  test('per-job max_stalled override threads through INSERT', async () => {
    const job = await queue.add('durable', {}, { max_stalled: 3 });
    expect(job.max_stalled).toBe(3);
  });

  test('idempotency-key replay does NOT mutate existing max_stalled', async () => {
    const first = await queue.add('job', {}, { idempotency_key: 'k1', max_stalled: 3 });
    const second = await queue.add('job', {}, { idempotency_key: 'k1', max_stalled: 7 });
    expect(second.id).toBe(first.id);
    // First submitter wins; second submitter's override is silently ignored
    // (per codex iteration 3 finding — mutation would be a footgun).
    expect(second.max_stalled).toBe(3);
  });
});
