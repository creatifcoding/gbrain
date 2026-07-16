import { Effect, Layer } from 'effect';

import type { BrainEngine } from '../engine.ts';

import { BrainEngineError } from './errors.ts';
import {
  BrainEngineResource,
  BrainMigrations,
  BrainReservedSession,
  BrainSql,
  BrainTransactor,
  type BrainMigrationsService,
  type BrainMigrationRunResult,
  type BrainMigrationTryResult,
  type BrainReservedSessionService,
} from './services.ts';

/**
 * An explicitly supplied migration plan. The production registry stays in the
 * legacy migration module; this adapter owns only the Effect-facing execution
 * boundary and therefore accepts the plan from its composition root.
 */
export interface BrainMigrationPlanStep {
  readonly version: number;
  readonly name: string;
  readonly sql: string;
  readonly sqlFor?: Partial<Record<BrainEngine['kind'], string>>;
  readonly transaction?: boolean;
  readonly idempotent?: boolean;
  readonly handler?: (engine: BrainEngine) => Effect.Effect<void, unknown, unknown>;
  readonly verify?: (engine: BrainEngine) => Effect.Effect<boolean, unknown, unknown>;
}

export type BrainMigrationPlan = readonly [
  BrainMigrationPlanStep,
  ...ReadonlyArray<BrainMigrationPlanStep>,
];

export interface BrainMigrationPlanOptions {
  readonly plan: BrainMigrationPlan;
}

const migrationError = (
  reason: BrainEngineError['reason'],
  operation: 'hasPending' | 'runPending' | 'tryRunPending',
  retryable = false,
): BrainEngineError => new BrainEngineError({ reason, operation, retryable });

const errorCode = (error: unknown): string | undefined =>
  typeof error === 'object' && error !== null && 'code' in error &&
    typeof error.code === 'string'
    ? error.code
    : undefined;

const migrationFailure = (
  error: unknown,
  operation: 'hasPending' | 'runPending' | 'tryRunPending',
): BrainEngineError => {
  switch (errorCode(error)) {
    case '55P03':
      return migrationError('migration_lock_failed', operation, true);
    case '57014':
      return migrationError('migration_statement_timeout', operation, true);
    case '40P01':
      return migrationError('migration_deadlock_persistent', operation, true);
    default:
      return migrationError('migration_failed', operation);
  }
};

/**
 * Adapts one callback/Promise-shaped engine operation into an interruptible
 * Effect. The callback signal is the caller fiber's signal, so legacy engine
 * work can be cancelled without turning an abort into a database failure.
 */
function legacyEffect<A>(
  execute: (signal: AbortSignal) => Promise<A>,
): Effect.Effect<A, unknown> {
  return Effect.callback((resume, signal) => {
    if (signal.aborted) {
      resume(Effect.interrupt);
      return;
    }

    let pending: Promise<A>;
    try {
      pending = execute(signal);
    } catch (error) {
      resume(signal.aborted ? Effect.interrupt : Effect.fail(error));
      return;
    }

    const onAbort = () => resume(Effect.interrupt);
    signal.addEventListener('abort', onAbort, { once: true });
    void pending.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resume(Effect.succeed(value));
      },
      (error) => {
        signal.removeEventListener('abort', onAbort);
        resume(signal.aborted ? Effect.interrupt : Effect.uninterruptible(Effect.fail(error)));
      },
    );
    return Effect.promise(() => pending.then(() => undefined, () => undefined));
  });
}

function currentVersion(
  engine: BrainEngine,
  operation: 'hasPending' | 'runPending' | 'tryRunPending',
): Effect.Effect<number, BrainEngineError> {
  return legacyEffect((signal) => {
    if (signal.aborted) return Promise.reject(signal.reason);
    return engine.getConfig('version');
  }).pipe(
    Effect.map((version) => {
      const parsed = Number.parseInt(version ?? '0', 10);
      return Number.isFinite(parsed) ? parsed : 0;
    }),
    Effect.catch((error) => Effect.fail(migrationFailure(error, operation))),
  );
}

function hookEffect<A>(
  hook: ((engine: BrainEngine) => Effect.Effect<A, unknown, unknown>) | undefined,
  engine: BrainEngine,
  failure: BrainEngineError,
): Effect.Effect<A | undefined, BrainEngineError, unknown> {
  if (hook === undefined) return Effect.succeed(undefined);

  return Effect.suspend(() => {
    try {
      return hook(engine).pipe(Effect.mapError(() => failure));
    } catch {
      return Effect.fail(failure);
    }
  });
}

function executeTransactionalSql(
  engine: BrainEngine,
  migration: BrainMigrationPlanStep,
  sql: string,
): Effect.Effect<void, unknown> {
  return legacyEffect(async (signal) => {
    await engine.transaction(
      async (transaction) => transaction.runMigration(migration.version, sql),
      { signal },
    );
  });
}

/**
 * Executes Postgres transaction:false DDL through one raw reserved connection.
 * This is intentionally below the public reserved SQL boundary so SQLSTATE can
 * be classified for retry before the public adapter closes database errors.
 */
function executeReservedSql(
  engine: BrainEngine,
  sql: string,
): Effect.Effect<void, unknown> {
  return legacyEffect(async (signal) => {
    await engine.withReservedConnection(async (connection) => {
      await connection.executeRaw("SET statement_timeout = '600000'", undefined, { signal });
      await connection.executeRaw(sql, undefined, { signal });
    });
  });
}

function executeSql(
  engine: BrainEngine,
  reservedSession: BrainReservedSessionService,
  migration: BrainMigrationPlanStep,
  sql: string,
): Effect.Effect<void, unknown | BrainEngineError> {
  return migration.transaction === false && engine.kind === 'postgres'
    ? executeReservedSql(engine, sql)
    : executeTransactionalSql(engine, migration, sql);
}

function executeSqlWithRetry(
  engine: BrainEngine,
  reservedSession: BrainReservedSessionService,
  migration: BrainMigrationPlanStep,
  sql: string,
  attempt = 1,
): Effect.Effect<void, BrainEngineError> {
  return executeSql(engine, reservedSession, migration, sql).pipe(
    Effect.catch((error) => {
      if (errorCode(error) === '57014' && attempt < 3) {
        return Effect.sleep('1 hour').pipe(
          Effect.andThen(executeSqlWithRetry(engine, reservedSession, migration, sql, attempt + 1)),
        );
      }
      return Effect.fail(migrationFailure(error, 'runPending'));
    }),
  );
}

function runPending(
  engine: BrainEngine,
  reservedSession: BrainReservedSessionService,
  plan: BrainMigrationPlan,
): Effect.Effect<BrainMigrationRunResult, BrainEngineError, unknown> {
  const sortedPlan = [...plan].sort((left, right) => left.version - right.version);

  return Effect.gen(function*() {
    const current = yield* currentVersion(engine, 'runPending');
    const pending = sortedPlan.filter((migration) => migration.version > current);

    for (const migration of pending) {
      const sql = migration.sqlFor?.[engine.kind] ?? migration.sql;
      if (sql.length > 0) {
        yield* executeSqlWithRetry(engine, reservedSession, migration, sql);
      }

      yield* hookEffect(
        migration.handler,
        engine,
        migrationError('migration_failed', 'runPending'),
      );

      const verified = yield* hookEffect(
        migration.verify,
        engine,
        migrationError('migration_verification_failed', 'runPending'),
      );
      if (migration.verify !== undefined && verified !== true) {
        return yield* Effect.fail(
          migrationError('migration_verification_failed', 'runPending'),
        );
      }

      yield* legacyEffect((signal) => {
        if (signal.aborted) return Promise.reject(signal.reason);
        return engine.setConfig('version', String(migration.version));
      }).pipe(
        Effect.catch((error) => Effect.fail(migrationFailure(error, 'runPending'))),
      );
    }

    return {
      applied: pending.length,
      current: pending.length === 0 ? current : pending[pending.length - 1]!.version,
    };
  });
}

function hasPending(
  engine: BrainEngine,
  plan: BrainMigrationPlan,
): Effect.Effect<boolean, BrainEngineError> {
  const latest = plan.reduce((version, migration) => Math.max(version, migration.version), 0);
  return currentVersion(engine, 'hasPending').pipe(Effect.map((current) => current < latest));
}

function migrationCompletedByAnotherRunner(
  engine: BrainEngine,
  plan: BrainMigrationPlan,
): Effect.Effect<boolean, BrainEngineError> {
  const latest = plan.reduce((version, migration) => Math.max(version, migration.version), 0);
  return Effect.gen(function*() {
    // Two checks per retry window tolerate a concurrent config/version write
    // becoming visible just after the first read without relying on wall time.
    const first = yield* currentVersion(engine, 'tryRunPending');
    if (first >= latest) return true;
    const second = yield* currentVersion(engine, 'tryRunPending');
    return second >= latest;
  });
}

function tryRunPending(
  engine: BrainEngine,
  reservedSession: BrainReservedSessionService,
  plan: BrainMigrationPlan,
  attempt = 1,
): Effect.Effect<BrainMigrationTryResult, BrainEngineError, unknown> {
  return legacyEffect((signal) => {
    if (signal.aborted) return Promise.reject(signal.reason);
    return engine.initSchema();
  }).pipe(
    Effect.andThen(() => runPending(engine, reservedSession, plan)),
    Effect.map((result) => ({
      ...result,
      status: result.applied === 0 ? 'up_to_date' as const : 'applied' as const,
    })),
    Effect.catch((error) => {
      if (error instanceof BrainEngineError) {
        return Effect.fail(error);
      }
      if (errorCode(error) !== '40P01') {
        return Effect.fail(migrationFailure(error, 'tryRunPending'));
      }

      return Effect.sleep('1 hour').pipe(
        Effect.andThen(migrationCompletedByAnotherRunner(engine, plan)),
        Effect.flatMap((completed) => {
          if (completed) return Effect.succeed({ status: 'race_resolved' as const });
          if (attempt === 2) {
            return Effect.fail(migrationError('migration_deadlock_persistent', 'tryRunPending', true));
          }
          return tryRunPending(engine, reservedSession, plan, attempt + 1);
        }),
      );
    }),
  );
}

/** Constructs the migration service over an already-owned engine and session boundary. */
export function makeBrainMigrations(
  options: BrainMigrationPlanOptions,
  engine: BrainEngine,
  reservedSession: BrainReservedSessionService,
): BrainMigrationsService {
  const plan = options.plan;
  return BrainMigrations.of({
    hasPending: () => hasPending(engine, plan),
    runPending: () => runPending(engine, reservedSession, plan),
    tryRunPending: () => tryRunPending(engine, reservedSession, plan),
  });
}

/**
 * Builds the migration service over the already-composed storage graph. No
 * engine resource is allocated here: all engine access comes from
 * BrainEngineResource, while non-transactional Postgres DDL uses the existing
 * reserved-session capability.
 */
export function makeBrainMigrationsLayer(
  options: BrainMigrationPlanOptions,
) {
  const plan = options.plan;

  return Layer.effect(
    BrainMigrations,
    Effect.gen(function*() {
      const { engine } = yield* BrainEngineResource;
      // These requirements deliberately make the complete storage graph the
      // prerequisite for migrations, even though only the reserved-session
      // branch is selected for transaction:false Postgres DDL.
      yield* BrainSql;
      yield* BrainTransactor;
      const reservedSession = yield* BrainReservedSession;

      return makeBrainMigrations({ plan }, engine, reservedSession);
    }),
  );
}
