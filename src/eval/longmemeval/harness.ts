/**
 * v0.28.1: LongMemEval benchmark harness — reset-in-place over one in-memory PGLite.
 *
 * The benchmark is sequential: 500 questions × independent haystacks. Instead
 * of building a fresh PGLite per question (snapshot fast-path complexity, env
 * mutation, unverified restore semantics), we connect ONE in-memory engine
 * for the whole run and TRUNCATE all public tables between questions.
 *
 * Tables are enumerated at runtime via pg_tables so a future schema migration
 * (a new takes/oauth/dream table) doesn't silently leak across questions.
 */

import { Effect } from 'effect';
import { PGLiteEngine } from '../../core/pglite-engine.ts';

interface PgTablesRow {
  tablename: string;
}

/**
 * Tables that initSchema() seeds rows into and FK-depends on. TRUNCATEing
 * them between benchmark questions either nukes seeded rows (sources.'default'
 * which pages.source_id FK-points to) or coordination state that should
 * survive across the run. Everything else is content + can be cleared.
 */
const PRESERVE_TABLES: ReadonlySet<string> = new Set([
  // FK target for pages.source_id; seeded as 'default' by pglite-schema.ts.
  'sources',
  // Key-value config; empty in a benchmark run, but config is infrastructure.
  'config',
  // Coordination locks; not content.
  'gbrain_cycle_locks',
  'subagent_rate_leases',
]);

export const createBenchmarkBrain = Effect.fn('LongMemEval.createBenchmarkBrain')(function*() {
  const engine = new PGLiteEngine();
  yield* Effect.tryPromise(() => engine.connect({})).pipe(Effect.orDie);
  yield* Effect.tryPromise(() => engine.initSchema()).pipe(Effect.orDie);
  return engine;
});

export const resetTables = Effect.fn('LongMemEval.resetTables')(function*(engine: PGLiteEngine) {
  const rows = yield* Effect.tryPromise(() => engine.executeRaw<PgTablesRow>(
    `SELECT tablename FROM pg_tables WHERE schemaname = 'public'`,
  )).pipe(Effect.orDie);
  const targets = rows.map(r => r.tablename).filter(t => !PRESERVE_TABLES.has(t));
  if (targets.length === 0) return;
  const list = targets.map(t => `"${t.replace(/"/g, '""')}"`).join(', ');
  yield* Effect.tryPromise(() => engine.executeRaw(`TRUNCATE ${list} RESTART IDENTITY CASCADE`)).pipe(Effect.orDie);
});

export const withBenchmarkBrain = <A, E, R>(
  use: (engine: PGLiteEngine) => Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> =>
  Effect.acquireUseRelease(
    createBenchmarkBrain(),
    use,
    engine => Effect.tryPromise(() => engine.disconnect()).pipe(Effect.orDie),
  );
