import { describe, expect, test } from 'bun:test';
import { Cause, Clock, Effect, Fiber, Layer } from 'effect';
import type { Effect as EffectType, Exit as EffectExit } from 'effect';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { makeBrainMigrationsLayer as makeBrainMigrationsLayerTypecheck } from '../src/core/effect/migrations.ts';
import { expectExitFailure } from './helpers/effect.ts';

/**
 * G3b intentionally starts red. The runtime-selected module path lets this
 * test file compile and register while the Effect migration adapter is absent.
 */
const MIGRATIONS_EFFECT_MODULE_PATH = '../src/core/effect/migrations.ts';
const SQL_EFFECT_MODULE_PATH = '../src/core/effect/sql.ts';
const SERVICES_MODULE_PATH = '../src/core/effect/services.ts';
const EFFECT_INDEX_MODULE_PATH = '../src/core/effect/index.ts';

interface MigrationAdapterModules {
  readonly migrations: {
    readonly makeBrainMigrationsLayer: (
      options?: unknown,
    ) => Layer.Layer<never, never, never>;
  };
  readonly sql: {
    readonly makeBrainStorageSqlLayer: () => Layer.Layer<never, never, never>;
  };
  readonly services: {
    readonly BrainEngineResource: never;
  };
}

async function loadMigrationModules() {
  const [migrations, sql, services, foundation] = await Promise.all([
    import(MIGRATIONS_EFFECT_MODULE_PATH),
    import(SQL_EFFECT_MODULE_PATH),
    import(SERVICES_MODULE_PATH),
    import(EFFECT_INDEX_MODULE_PATH),
  ]);


  return { migrations, sql, services, foundation };
}

// The public layer must make an empty migration registry unrepresentable.
// These declarations are never invoked; TypeScript must reject both calls.
const typecheckMissingMigrationPlan = () => {
  // @ts-expect-error makeBrainMigrationsLayer requires an explicit plan
  return makeBrainMigrationsLayerTypecheck();
};
const typecheckEmptyMigrationPlan = () => {
  // @ts-expect-error a migration plan contains at least one step
  return makeBrainMigrationsLayerTypecheck({ plan: [] });
};
void typecheckMissingMigrationPlan;
void typecheckEmptyMigrationPlan;

function expectMigrationFailure(
  exit: EffectExit.Exit<unknown, unknown>,
  reason:
    | 'migration_failed'
    | 'migration_lock_failed'
    | 'migration_verification_failed'
    | 'migration_statement_timeout'
    | 'migration_deadlock_persistent',
  operation: 'runPending' | 'tryRunPending',
  rawMessage: string,
): void {
  const cause = expectExitFailure(exit);
  const failure = cause.reasons.find(Cause.isFailReason);

  expect(failure).toBeDefined();
  if (!failure || !Cause.isFailReason(failure)) {
    throw new Error('Expected a typed BrainEngineError migration failure');
  }

  const error = failure.error as Record<string, unknown>;
  expect(error).toMatchObject({
    _tag: 'BrainEngineError',
    reason,
    operation,
  });
  expect(JSON.stringify(error)).not.toContain(rawMessage);
  expect(String(error)).not.toContain(rawMessage);
  expect(error).not.toHaveProperty('cause');
  expect(cause.reasons.some(Cause.isDieReason)).toBe(false);
}

function makeMigrationEngine(options: {
  readonly kind?: 'postgres' | 'pglite';
  readonly version?: string;
  readonly runMigration?: (version: number, sql: string) => Promise<void>;
  readonly runReserved?: (
    statement: string,
    options?: { readonly signal?: AbortSignal },
  ) => Promise<void>;
  readonly initSchema?: () => Promise<void>;
} = {}) {
  const config = new Map<string, string>();
  if (options.version !== undefined) {
    config.set('version', options.version);
  }
  const state = {
    migrationEvents: [] as string[],
    configWrites: [] as string[],
    transactionEntries: 0,
    transactionCommits: 0,
    transactionRollbacks: 0,
    reservedEntries: 0,
    reservedReleases: 0,
    reservedStatements: [] as string[],
    initCalls: 0,
  };
  const runMigration = options.runMigration ?? (async (version: number, sql: string) => {
    state.migrationEvents.push(`sql:${version}:${sql}`);
  });
  const transactionEngine = {
    kind: options.kind ?? 'postgres',
    async runMigration(version: number, sql: string) {
      await runMigration(version, sql);
    },
    async executeRaw(sql: string) {
      state.migrationEvents.push(`raw:${sql}`);
      return [];
    },
    async executeRawDirect(sql: string) {
      state.migrationEvents.push(`direct:${sql}`);
      return [];
    },
  };
  const reservedConnection = {
    async executeRaw(
      sql: string,
      _parameters?: unknown[],
      reservedOptions?: { readonly signal?: AbortSignal },
    ) {
      state.reservedStatements.push(sql);
      await options.runReserved?.(sql, reservedOptions);
      return [];
    },
  };
  const engine = {
    kind: options.kind ?? 'postgres',
    async getConfig(key: string) {
      return config.get(key) ?? null;
    },
    async setConfig(key: string, value: string) {
      config.set(key, value);
      state.configWrites.push(`${key}:${value}`);
    },
    async initSchema() {
      state.initCalls += 1;
      await options.initSchema?.();
    },
    async executeRaw(sql: string) {
      state.migrationEvents.push(`outer:${sql}`);
      return [];
    },
    async executeRawDirect(sql: string) {
      state.migrationEvents.push(`outer-direct:${sql}`);
      return [];
    },
    async runMigration(version: number, sql: string) {
      await runMigration(version, sql);
    },
    async transaction(
      callback: (scopedEngine: typeof transactionEngine) => Promise<unknown>,
      options?: { readonly signal?: AbortSignal },
    ) {
      state.transactionEntries += 1;
      try {
        const value = await callback(transactionEngine);
        state.transactionCommits += 1;
        return value;
      } catch (error) {
        state.transactionRollbacks += 1;
        throw error;
      } finally {
        void options;
      }
    },
    async withReservedConnection(
      callback: (connection: typeof reservedConnection) => Promise<unknown>,
    ) {
      state.reservedEntries += 1;
      try {
        return await callback(reservedConnection);
      } finally {
        state.reservedReleases += 1;
      }
    },
  };

  return { config, engine, state };
}

function makeMigrationLayer(modules: unknown, engine: unknown, options: unknown) {
  // The adapter is intentionally absent during red TDD. Keep the dynamic-module
  // boundary explicit and named rather than leaking unchecked imports through tests.
  const adapterModules = modules as unknown as MigrationAdapterModules;
  const resourceLayer = Layer.succeed(adapterModules.services.BrainEngineResource)({ engine });
  const storageLayer = adapterModules.sql.makeBrainStorageSqlLayer().pipe(
    Layer.provide(resourceLayer),
  );

  return adapterModules.migrations.makeBrainMigrationsLayer(options).pipe(
    Layer.provide(Layer.mergeAll(resourceLayer, storageLayer)),
  );
}

describe('Effect migrations — G3b storage boundary', () => {
  test('requires the EngineResource, SQL, Transactor, and ReservedSession graph before exposing BrainMigrations', async () => {
    const modules = await loadMigrationModules();
    const exit = await Effect.runPromiseExit(
      Effect.gen(function*() {
        const migrations = yield* modules.services.BrainMigrations;
        return yield* migrations.hasPending();
      }).pipe(
        Effect.provide(modules.migrations.makeBrainMigrationsLayer({
          plan: [{ version: 1, name: 'storage-graph', sql: 'SELECT 1' }],
        })),
      ) as EffectType.Effect<unknown, unknown, never>,
    );

    const cause = expectExitFailure(exit);
    const rendered = Cause.pretty(cause);
    expect(rendered).toMatch(
      /BrainEngineResource|BrainSql|BrainTransactor|BrainReservedSession/,
    );
  });

  test('rejects an omitted migration plan rather than constructing an empty no-op service', async () => {
    const modules = await loadMigrationModules();

    expect(() => modules.migrations.makeBrainMigrationsLayer()).toThrow(/plan/i);
  });

  test('re-exports BrainMigrations and its layer factory through the Effect entry module', async () => {
    const modules = await loadMigrationModules();

    expect(modules.foundation.BrainMigrations).toBe(modules.services.BrainMigrations);
    expect(modules.foundation.makeBrainMigrationsLayer).toBe(
      modules.migrations.makeBrainMigrationsLayer,
    );
  });

  test('runs an injected out-of-order plan ascending and bumps each version only after SQL, handler, and verification', async () => {
    const modules = await loadMigrationModules();
    const { config, engine, state } = makeMigrationEngine({ version: '0' });
    const plan = [
      {
        version: 3,
        name: 'third',
        sql: 'THIRD_SQL',
        handler: () => Effect.sync(() => {
          state.migrationEvents.push('handler:3');
        }),
        verify: () => Effect.sync(() => {
          state.migrationEvents.push('verify:3');
          return true;
        }),
      },
      {
        version: 1,
        name: 'first',
        sql: 'FIRST_SQL',
        handler: () => Effect.sync(() => {
          state.migrationEvents.push('handler:1');
        }),
        verify: () => Effect.sync(() => {
          state.migrationEvents.push('verify:1');
          return true;
        }),
      },
      {
        version: 2,
        name: 'second',
        sql: 'SECOND_SQL',
        handler: () => Effect.sync(() => {
          state.migrationEvents.push('handler:2');
        }),
        verify: () => Effect.sync(() => {
          state.migrationEvents.push('verify:2');
          return true;
        }),
      },
    ];
    const layer = makeMigrationLayer(modules, engine, { plan });

    const result = await Effect.runPromise(
      Effect.gen(function*() {
        const migrations = yield* modules.services.BrainMigrations;
        return yield* migrations.runPending();
      }).pipe(
        Effect.provide(layer),
      ) as EffectType.Effect<unknown, unknown, never>,
    );

    expect(result).toEqual({ applied: 3, current: 3 });
    expect(state.migrationEvents).toEqual([
      'sql:1:FIRST_SQL',
      'handler:1',
      'verify:1',
      'sql:2:SECOND_SQL',
      'handler:2',
      'verify:2',
      'sql:3:THIRD_SQL',
      'handler:3',
      'verify:3',
    ]);
    expect(state.configWrites).toEqual(['version:1', 'version:2', 'version:3']);
    expect(config.get('version')).toBe('3');
  });

  test('makes a successful second migration run a no-op without additional SQL, handlers, verification, or version writes', async () => {
    const modules = await loadMigrationModules();
    const { engine, state } = makeMigrationEngine({ version: '0' });
    const plan = [{
      version: 1,
      name: 'only-once',
      sql: 'ONCE_SQL',
      handler: () => Effect.sync(() => {
        state.migrationEvents.push('handler');
      }),
      verify: () => Effect.sync(() => {
        state.migrationEvents.push('verify');
        return true;
      }),
    }];
    const layer = makeMigrationLayer(modules, engine, { plan });

    const results = await Effect.runPromise(
      Effect.gen(function*() {
        const migrations = yield* modules.services.BrainMigrations;
        const first = yield* migrations.runPending();
        const eventsAfterFirst = [...state.migrationEvents];
        const writesAfterFirst = [...state.configWrites];
        const second = yield* migrations.runPending();

        return { first, second, eventsAfterFirst, writesAfterFirst };
      }).pipe(
        Effect.provide(layer),
      ) as EffectType.Effect<unknown, unknown, never>,
    );

    expect(results).toEqual({
      first: { applied: 1, current: 1 },
      second: { applied: 0, current: 1 },
      eventsAfterFirst: ['sql:1:ONCE_SQL', 'handler', 'verify'],
      writesAfterFirst: ['version:1'],
    });
    expect(state.migrationEvents).toEqual(['sql:1:ONCE_SQL', 'handler', 'verify']);
    expect(state.configWrites).toEqual(['version:1']);
  });

  test('keeps PGLite transaction-scoped even for a transaction:false migration', async () => {
    const modules = await loadMigrationModules();
    const { engine, state } = makeMigrationEngine({ kind: 'pglite', version: '0' });
    const layer = makeMigrationLayer(modules, engine, {
      plan: [{
        version: 1,
        name: 'pglite-transactional-ddl',
        sql: 'PGLITE_DDL',
        transaction: false,
      }],
    });

    const result = await Effect.runPromise(
      Effect.gen(function*() {
        const migrations = yield* modules.services.BrainMigrations;
        return yield* migrations.runPending();
      }).pipe(
        Effect.provide(layer),
      ) as EffectType.Effect<unknown, unknown, never>,
    );

    expect(result).toEqual({ applied: 1, current: 1 });
    expect(state.transactionEntries).toBe(1);
    expect(state.transactionCommits).toBe(1);
    expect(state.reservedEntries).toBe(0);
    expect(state.configWrites).toEqual(['version:1']);
  });

  test('uses one reserved Postgres session for transaction:false SQL without opening a transaction', async () => {
    const modules = await loadMigrationModules();
    const { engine, state } = makeMigrationEngine({ kind: 'postgres', version: '0' });
    const layer = makeMigrationLayer(modules, engine, {
      plan: [{
        version: 1,
        name: 'postgres-concurrent-index',
        sql: 'CREATE INDEX CONCURRENTLY idx_test ON test_table (value)',
        transaction: false,
      }],
    });

    const result = await Effect.runPromise(
      Effect.gen(function*() {
        const migrations = yield* modules.services.BrainMigrations;
        return yield* migrations.runPending();
      }).pipe(
        Effect.provide(layer),
      ) as EffectType.Effect<unknown, unknown, never>,
    );

    expect(result).toEqual({ applied: 1, current: 1 });
    expect(state.transactionEntries).toBe(0);
    expect(state.reservedEntries).toBe(1);
    expect(state.reservedReleases).toBe(1);
    expect(state.reservedStatements).toEqual([
      "SET statement_timeout = '600000'",
      'CREATE INDEX CONCURRENTLY idx_test ON test_table (value)',
    ]);
    expect(state.configWrites).toEqual(['version:1']);
  });

  test('tryRunPending preserves closed lock and verification failure reasons from runPending', async () => {
    const modules = await loadMigrationModules();

    for (const fixture of [
      {
        name: 'migration lock',
        reason: 'migration_lock_failed' as const,
        secret: 'postgres lock owner pid=9911',
        plan: [{ version: 1, name: 'locked', sql: 'LOCKED_SQL' }],
        runMigration: async () => {
          throw Object.assign(new Error('postgres lock owner pid=9911'), { code: '55P03' });
        },
      },
      {
        name: 'migration verification',
        reason: 'migration_verification_failed' as const,
        secret: 'verification query revealed private_schema',
        plan: [{
          version: 1,
          name: 'verify',
          sql: 'VERIFY_SQL',
          verify: () => Effect.succeed(false),
        }],
        runMigration: async () => undefined,
      },
    ]) {
      const { engine } = makeMigrationEngine({
        version: '0',
        runMigration: fixture.runMigration,
      });
      const layer = makeMigrationLayer(modules, engine, { plan: fixture.plan });
      const exit = await Effect.runPromiseExit(
        Effect.gen(function*() {
          const migrations = yield* modules.services.BrainMigrations;
          return yield* migrations.tryRunPending();
        }).pipe(
          Effect.provide(layer),
        ) as EffectType.Effect<unknown, unknown, never>,
      );

      expectMigrationFailure(exit, fixture.reason, 'runPending', fixture.secret);
    }
  });

  test('tryRunPending uses TestClock to retry statement timeouts and preserves the closed upstream timeout reason', async () => {
    const modules = await loadMigrationModules();
    const timeout = Object.assign(
      new Error('server statement timeout exposed connection string'),
      { code: '57014' },
    );
    let attempts = 0;
    let notifyAttemptOne!: () => void;
    let notifyAttemptTwo!: () => void;
    let notifyAttemptThree!: () => void;
    const attemptOne = new Promise<void>((resolve) => {
      notifyAttemptOne = resolve;
    });
    const attemptTwo = new Promise<void>((resolve) => {
      notifyAttemptTwo = resolve;
    });
    const attemptThree = new Promise<void>((resolve) => {
      notifyAttemptThree = resolve;
    });
    const { engine } = makeMigrationEngine({
      version: '0',
      runMigration: async () => {
        attempts += 1;
        if (attempts === 1) notifyAttemptOne();
        if (attempts === 2) notifyAttemptTwo();
        if (attempts === 3) notifyAttemptThree();
        throw timeout;
      },
    });
    const layer = makeMigrationLayer(modules, engine, {
      plan: [{ version: 1, name: 'timeout', sql: 'TIMEOUT_SQL' }],
    });
    const { TestClock } = await import('effect/testing');

    const exit = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function*() {
          const testClock = yield* TestClock.make();
          const fiber = yield* Effect.forkChild(
            Effect.gen(function*() {
              const migrations = yield* modules.services.BrainMigrations;
              return yield* migrations.tryRunPending();
            }).pipe(
              Effect.provide(layer),
              Effect.provideService(Clock.Clock, testClock),
            ),
          );

          yield* Effect.promise(() => attemptOne);
          yield* testClock.adjust('1 hour');
          yield* Effect.promise(() => attemptTwo);
          yield* testClock.adjust('1 hour');
          yield* Effect.promise(() => attemptThree);
          return yield* Fiber.await(fiber);
        }),
      ) as EffectType.Effect<EffectExit.Exit<unknown, unknown>, never, never>,
    );

    expect(attempts).toBe(3);
    expectMigrationFailure(
      exit,
      'migration_statement_timeout',
      'runPending',
      'server statement timeout exposed connection string',
    );
  });

  test('retries transaction:false Postgres reserved SQLSTATE 57014 through TestClock before surfacing a closed statement-timeout error', async () => {
    const modules = await loadMigrationModules();
    const timeout = Object.assign(
      new Error('reserved statement timeout exposed private database details'),
      { code: '57014' },
    );
    let sqlAttempts = 0;
    let notifyAttemptOne!: () => void;
    let notifyAttemptTwo!: () => void;
    let notifyAttemptThree!: () => void;
    const attemptOne = new Promise<void>((resolve) => {
      notifyAttemptOne = resolve;
    });
    const attemptTwo = new Promise<void>((resolve) => {
      notifyAttemptTwo = resolve;
    });
    const attemptThree = new Promise<void>((resolve) => {
      notifyAttemptThree = resolve;
    });
    const { engine, state } = makeMigrationEngine({
      kind: 'postgres',
      version: '0',
      runReserved: async (statement) => {
        if (statement.startsWith('SET statement_timeout')) return;

        sqlAttempts += 1;
        if (sqlAttempts === 1) notifyAttemptOne();
        if (sqlAttempts === 2) notifyAttemptTwo();
        if (sqlAttempts === 3) notifyAttemptThree();
        throw timeout;
      },
    });
    const layer = makeMigrationLayer(modules, engine, {
      plan: [{
        version: 1,
        name: 'reserved-timeout',
        sql: 'CREATE INDEX CONCURRENTLY timeout_idx ON test_table (value)',
        transaction: false,
      }],
    });
    const { TestClock } = await import('effect/testing');

    const exit = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function*() {
          const testClock = yield* TestClock.make();
          const fiber = yield* Effect.forkChild(
            Effect.gen(function*() {
              const migrations = yield* modules.services.BrainMigrations;
              return yield* migrations.runPending();
            }).pipe(
              Effect.provide(layer),
              Effect.provideService(Clock.Clock, testClock),
            ),
          );

          yield* Effect.promise(() => attemptOne);
          yield* testClock.adjust('1 hour');
          const afterFirstRetry = yield* Effect.raceFirst(
            Effect.promise(() => attemptTwo).pipe(Effect.as('retry' as const)),
            Fiber.await(fiber).pipe(
              Effect.map((fiberExit) => ({ _tag: 'completed' as const, fiberExit })),
            ),
          );
          if (afterFirstRetry !== 'retry') return afterFirstRetry.fiberExit;

          yield* testClock.adjust('1 hour');
          const afterSecondRetry = yield* Effect.raceFirst(
            Effect.promise(() => attemptThree).pipe(Effect.as('retry' as const)),
            Fiber.await(fiber).pipe(
              Effect.map((fiberExit) => ({ _tag: 'completed' as const, fiberExit })),
            ),
          );
          if (afterSecondRetry !== 'retry') return afterSecondRetry.fiberExit;

          return yield* Fiber.await(fiber);
        }),
      ) as EffectType.Effect<EffectExit.Exit<unknown, unknown>, never, never>,
    );

    expect(sqlAttempts).toBe(3);
    expect(state.transactionEntries).toBe(0);
    expect(state.reservedEntries).toBe(3);
    expect(state.reservedReleases).toBe(3);
    expect(state.reservedStatements).toEqual([
      "SET statement_timeout = '600000'",
      'CREATE INDEX CONCURRENTLY timeout_idx ON test_table (value)',
      "SET statement_timeout = '600000'",
      'CREATE INDEX CONCURRENTLY timeout_idx ON test_table (value)',
      "SET statement_timeout = '600000'",
      'CREATE INDEX CONCURRENTLY timeout_idx ON test_table (value)',
    ]);
    expectMigrationFailure(
      exit,
      'migration_statement_timeout',
      'runPending',
      'reserved statement timeout exposed private database details',
    );
  });

  test('returns race_resolved when a deadlocked tryRunPending observes another runner finish, and maps a persistent deadlock closed', async () => {
    const modules = await loadMigrationModules();
    const deadlock = Object.assign(new Error('deadlock held by private backend'), { code: '40P01' });

    for (const fixture of [
      { name: 'race resolved', resolveAfterChecks: 4, persistent: false },
      { name: 'persistent', resolveAfterChecks: Number.POSITIVE_INFINITY, persistent: true },
    ]) {
      let checks = 0;
      let attempts = 0;
      let notifyFirstAttempt!: () => void;
      let notifySecondAttempt!: () => void;
      const firstAttempt = new Promise<void>((resolve) => {
        notifyFirstAttempt = resolve;
      });
      const secondAttempt = new Promise<void>((resolve) => {
        notifySecondAttempt = resolve;
      });
      const { engine } = makeMigrationEngine({
        version: '0',
        initSchema: async () => {
          attempts += 1;
          if (attempts === 1) notifyFirstAttempt();
          if (attempts === 2) notifySecondAttempt();
          throw deadlock;
        },
      });
      engine.getConfig = async () => {
        checks += 1;
        return checks >= fixture.resolveAfterChecks ? '1' : '0';
      };
      const layer = makeMigrationLayer(modules, engine, {
        plan: [{ version: 1, name: 'race-plan', sql: 'RACE_SQL' }],
      });
      const { TestClock } = await import('effect/testing');

      const exit = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function*() {
            const testClock = yield* TestClock.make();
            const fiber = yield* Effect.forkChild(
              Effect.gen(function*() {
                const migrations = yield* modules.services.BrainMigrations;
                return yield* migrations.tryRunPending();
              }).pipe(
                Effect.provide(layer),
                Effect.provideService(Clock.Clock, testClock),
              ),
            );

            yield* Effect.promise(() => firstAttempt);
            yield* testClock.adjust('1 hour');
            yield* Effect.promise(() => secondAttempt);
            yield* testClock.adjust('1 hour');
            return yield* Fiber.await(fiber);
          }),
        ) as EffectType.Effect<EffectExit.Exit<unknown, unknown>, never, never>,
      );

      expect(attempts).toBe(2);
      if (fixture.persistent) {
        expectMigrationFailure(exit, 'migration_deadlock_persistent', 'tryRunPending', 'deadlock held by private backend');
      } else {
        expect(exit).toMatchObject({
          _tag: 'Success',
          value: { status: 'race_resolved' },
        });
      }
    }
  });

  test('interrupting an Effect-native migration handler runs its finalizer, settles its boundary, and never writes its version', async () => {
    const modules = await loadMigrationModules();
    let notifyHandlerStarted!: () => void;
    const handlerStarted = new Promise<void>((resolve) => {
      notifyHandlerStarted = resolve;
    });
    let handlerFinalizers = 0;
    const { engine, state } = makeMigrationEngine({ version: '0' });
    const layer = makeMigrationLayer(modules, engine, {
      plan: [{
        version: 1,
        name: 'blocked-effect-handler',
        sql: 'BLOCKED_SQL',
        handler: () => Effect.onInterrupt(
          Effect.gen(function*() {
            yield* Effect.sync(() => {
              notifyHandlerStarted();
            });
            yield* Effect.never;
          }),
          () => Effect.sync(() => {
            handlerFinalizers += 1;
          }),
        ),
      }],
    });

    const interruptedExit = await Effect.runPromise(
      Effect.gen(function*() {
        const fiber = yield* Effect.forkChild(
          Effect.gen(function*() {
            const migrations = yield* modules.services.BrainMigrations;
            return yield* migrations.runPending();
          }).pipe(
            Effect.provide(layer),
          ),
        );

        yield* Effect.promise(() => handlerStarted);
        yield* Fiber.interrupt(fiber);
        return yield* Fiber.await(fiber);
      }) as EffectType.Effect<EffectExit.Exit<unknown, unknown>, never, never>,
    );

    expect(interruptedExit._tag).toBe('Failure');
    if (interruptedExit._tag === 'Failure') {
      expect(Cause.hasInterruptsOnly(interruptedExit.cause)).toBe(true);
    }
    expect(handlerFinalizers).toBe(1);
    expect(state.transactionEntries).toBe(1);
    expect(state.transactionCommits + state.transactionRollbacks).toBe(1);
    expect(state.configWrites).toEqual([]);
  });

  test('runs the hasPending contract against a real in-memory PGLite engine through the Effect migration service', async () => {
    const modules = await loadMigrationModules();
    const engine = new PGLiteEngine();
    await engine.connect({});

    try {
      await engine.initSchema();
      const plan = [{ version: 2, name: 'pglite-smoke', sql: 'SELECT 1' }];
      const layer = makeMigrationLayer(modules, engine, { plan });
      await engine.setConfig('version', '1');
      const pending = await Effect.runPromise(
        Effect.gen(function*() {
          const migrations = yield* modules.services.BrainMigrations;
          return yield* migrations.hasPending();
        }).pipe(
          Effect.provide(layer),
        ) as EffectType.Effect<unknown, unknown, never>,
      );
      await engine.setConfig('version', '2');
      const current = await Effect.runPromise(
        Effect.gen(function*() {
          const migrations = yield* modules.services.BrainMigrations;
          return yield* migrations.hasPending();
        }).pipe(
          Effect.provide(layer),
        ) as EffectType.Effect<unknown, unknown, never>,
      );

      expect(pending).toBe(true);
      expect(current).toBe(false);
    } finally {
      await engine.disconnect();
    }
  }, 60_000);
});
