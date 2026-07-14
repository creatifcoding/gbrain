/**
 * issue #1678 — bounded single-hold drain for extract_atoms.
 *
 * The operator/agent escape hatch for a backlog the routine cycle won't touch
 * (pack-gated off) or can't keep up with. Design per Codex #8/#9/#10:
 *
 *  - SINGLE continuous lock hold (no release/reacquire between batches). The
 *    caller wraps the loop in `withRefreshingLock(cycleLockIdFor(sourceId))` —
 *    the SAME lock id the routine cycle uses for that source — so the two
 *    genuinely contend (no source-vs-legacy lock mismatch) and there's no
 *    release-gap where autopilot/sync could mutate pages mid-drain (which would
 *    let the drain extract atoms from stale content).
 *  - REDISCOVER eligibility each batch (the injected `runBatch` re-runs the
 *    NOT-EXISTS-on-source_hash discovery), so stale content simply doesn't
 *    match — no cross-window cursor of page lists.
 *  - BOUNDED by a wallclock window; reports `remaining` so a cron/agent loop
 *    knows whether to run again.
 *
 * Pure over injected deps: no DB, no LLM, no lock primitive imported here, so
 * the loop logic is unit-testable. The wiring helper `runExtractAtomsDrainForSource`
 * (below) builds the real deps; it uses DYNAMIC imports so this module's static
 * graph stays empty and the pure-loop unit tests don't drag in db-lock / cycle.
 */

import { Effect } from 'effect';
import type { BrainEngine } from '../engine.ts';
import { LockUnavailableError, tryAcquireDbLock } from '../db-lock.ts';
import { cycleLockIdFor } from '../cycle.ts';
import { countExtractAtomsBacklog, runPhaseExtractAtoms } from './extract-atoms.ts';

export interface ExtractAtomsDrainDeps {
  /**
   * Run the loop body while holding the cycle lock. Implemented by the caller
   * via `withRefreshingLock`. MUST throw when the lock is held by another
   * process (e.g. `LockUnavailableError`) — the drain lets that propagate so
   * the caller can report `cycle_already_running` and exit, matching the
   * routine cycle's skip contract.
   */
  withLock: <A, E, R>(work: () => Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
  /** Process one bounded batch (rediscovers eligibility). Returns counts. */
  runBatch: () => Effect.Effect<{ extracted: number; skipped: number }, unknown, unknown>;
  /** Count remaining eligible-but-unextracted pages, or null on query error. */
  countRemaining: () => Effect.Effect<number | null, unknown, unknown>;
  /** Injectable clock. Production: Date.now. */
  now: () => number;
  /** Optional progress sink (one line per batch). */
  onBatch?: (info: { batch: number; extracted: number; remaining: number | null }) => void;
}

export interface ExtractAtomsDrainOpts {
  /** Wallclock budget in ms. The loop stops after this elapses. */
  windowMs: number;
  /** Hard cap on batches (belt-and-suspenders against a 0-progress loop). Default 1000. */
  maxBatches?: number;
}

export interface ExtractAtomsDrainResult {
  phase: 'extract_atoms';
  status: 'ok';
  extracted: number;
  skipped: number;
  /** Eligible pages still pending after the window. null if the count errored. */
  remaining: number | null;
  /** Batches actually processed. */
  batches: number;
  /** Why the loop stopped: drained | window | no_progress | max_batches. */
  stopped: 'drained' | 'window' | 'no_progress' | 'max_batches';
}

export const runExtractAtomsDrain = Effect.fn('Cycle.runExtractAtomsDrain')(function*(
  deps: ExtractAtomsDrainDeps,
  opts: ExtractAtomsDrainOpts,
) {
  const maxBatches = opts.maxBatches ?? 1000;
  return yield* deps.withLock(() => Effect.gen(function*() {
    const deadline = deps.now() + opts.windowMs;
    let extracted = 0;
    let skipped = 0;
    let batches = 0;
    let stopped: ExtractAtomsDrainResult['stopped'] = 'window';
    while (deps.now() < deadline) {
      if (batches >= maxBatches) { stopped = 'max_batches'; break; }
      const before = yield* deps.countRemaining();
      if (before === 0) { stopped = 'drained'; break; }
      const result = yield* deps.runBatch();
      extracted += result.extracted;
      skipped += result.skipped;
      batches++;
      deps.onBatch?.({ batch: batches, extracted: result.extracted, remaining: before });
      if (result.extracted === 0 && result.skipped === 0) { stopped = 'no_progress'; break; }
    }
    const remaining = yield* deps.countRemaining();
    if (remaining === 0) stopped = 'drained';
    return { phase: 'extract_atoms' as const, status: 'ok' as const, extracted, skipped, remaining, batches, stopped };
  }));
});

// ─── Shared wiring helper (v0.42.x #1685 DECISION 5A) ──────────────────────
//
// ONE drain path, three callers: `gbrain dream --phase extract_atoms --drain`
// (dream.ts), the `extract-atoms-drain` Minion handler (jobs.ts), and the
// autopilot auto-drain submission (which routes through the handler). Before
// this helper the lock/batch/count wiring lived inline in dream.ts:482; a second
// copy in the handler would let lock id / window default / defer-on-lock-busy
// drift. Keeping the wiring here means those three callers can't diverge.
//
// Imports are dynamic so the pure `runExtractAtomsDrain` above stays cheap to
// import in unit tests (no db-lock / cycle / extract-atoms in the static graph).
//
// `LockUnavailableError` is NOT caught here — the pure loop's `withLock`
// (withRefreshingLock) throws it and it propagates to the caller, because each
// caller reports the busy-lock case differently (dream → exit 3;
// handler → `{ deferred: true }`). That matches the contract documented on
// `ExtractAtomsDrainDeps.withLock`.

export interface DrainForSourceOpts {
  /**
   * The RESOLVED source id, or `undefined` for the legacy unscoped cycle.
   * `undefined` → `cycleLockIdFor(undefined)` = the bare `gbrain-cycle` lock the
   * unscoped routine cycle holds; a real id → `gbrain-cycle:<id>`. Either way the
   * drain and the routine cycle for THIS source genuinely contend (Codex #9).
   * The extraction/backlog source is `sourceId ?? 'default'`.
   */
  sourceId: string | undefined;
  /** Wallclock budget in seconds. */
  windowSeconds: number;
  /** Brain checkout dir, threaded to `runPhaseExtractAtoms` (optional — DB-only ok). */
  brainDir?: string;
  /** Hard batch cap (belt-and-suspenders). */
  maxBatches?: number;
  /** Optional per-batch progress sink (stderr line in dream; job progress in the handler). */
  onBatch?: ExtractAtomsDrainDeps['onBatch'];
}

export const runExtractAtomsDrainForSource = Effect.fn('Cycle.runExtractAtomsDrainForSource')(function*(
  engine: BrainEngine,
  opts: DrainForSourceOpts,
) {
  const extractionSourceId = opts.sourceId ?? 'default';
  const lockId = cycleLockIdFor(opts.sourceId);
  const handle = yield* Effect.tryPromise(() => tryAcquireDbLock(engine, lockId, 5));
  if (!handle) return yield* Effect.fail(new LockUnavailableError(lockId));
  return yield* runExtractAtomsDrain(
    {
      withLock: (work) => work(),
      runBatch: () => Effect.gen(function*() {
        const result = yield* runPhaseExtractAtoms(engine, {
          sourceId: extractionSourceId,
          dryRun: false,
          brainDir: opts.brainDir,
          yieldDuringPhase: () => Effect.tryPromise(() => handle.refresh()).pipe(Effect.catch(() => Effect.void)),
        });
        yield* Effect.tryPromise(() => handle.refresh()).pipe(Effect.catch(() => Effect.void));
        const details = result.details as Record<string, unknown>;
        return {
          extracted: Number(details.atoms_extracted ?? 0),
          skipped: Number(details.duplicates_skipped ?? 0),
        };
      }),
      countRemaining: () => countExtractAtomsBacklog(engine, extractionSourceId),
      now: Date.now,
      onBatch: opts.onBatch,
    },
    { windowMs: opts.windowSeconds * 1000, maxBatches: opts.maxBatches },
  ).pipe(
    Effect.ensuring(Effect.tryPromise(() => handle.release()).pipe(Effect.catch(() => Effect.void))),
  );
});
