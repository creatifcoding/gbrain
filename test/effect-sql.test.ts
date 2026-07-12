import { describe, expect, test } from 'bun:test';
import { Cause, Context, Effect, Fiber, Layer } from 'effect';
import type { Effect as EffectType, Exit as EffectExit } from 'effect';
import { expectExitFailure } from './helpers/effect.ts';

/**
 * These dynamic paths deliberately make G3a red without making this test file
 * ill-typed while `sql.ts` is absent. Once the adapter exists, all assertions
 * exercise it through the public Effect services rather than implementation
 * details.
 */
const SQL_MODULE_PATH = '../src/core/effect/sql.ts';
const SERVICES_MODULE_PATH = '../src/core/effect/services.ts';
const ERRORS_MODULE_PATH = '../src/core/effect/errors.ts';

const STORE_MODULE_PATH = '../src/core/effect/store.ts';
const CallerContext = Context.Service<{ readonly requestId: string }>(
  '@gbrain/test/effect-sql/CallerContext',
);

async function loadSqlModules() {
  const [sql, services, errors] = await Promise.all([
    import(SQL_MODULE_PATH),
    import(SERVICES_MODULE_PATH),
    import(ERRORS_MODULE_PATH),
  ]);

  return { sql, services, errors };
}

function expectClosedSqlFailure(
  exit: EffectExit.Exit<unknown, unknown>,
  operation: 'query' | 'queryDirect',
  rawMessage: string,
): void {
  const cause = expectExitFailure(exit);
  const failure = cause.reasons.find(Cause.isFailReason);

  expect(failure).toBeDefined();
  if (!failure || !Cause.isFailReason(failure)) {
    throw new Error('Expected a typed BrainEngineError failure');
  }

  const error = failure.error as Record<string, unknown>;
  expect(error).toMatchObject({
    _tag: 'BrainEngineError',
    reason: 'sql_execution_failed',
    operation,
  });
  expect(JSON.stringify(error)).not.toContain(rawMessage);
  expect(String(error)).not.toContain(rawMessage);
  expect(error).not.toHaveProperty('cause');
  expect(cause.reasons.some(Cause.isDieReason)).toBe(false);
}

function expectOriginalTypedFailure(
  exit: EffectExit.Exit<unknown, unknown>,
  expected: unknown,
): void {
  const cause = expectExitFailure(exit);
  const failures = cause.reasons.filter(Cause.isFailReason);

  expect(failures).toHaveLength(1);
  expect(failures[0]?.error).toBe(expected);
  expect(cause.reasons.some(Cause.isDieReason)).toBe(false);
}

describe('Effect SQL adapters — G3a storage boundary', () => {
  test('requires BrainEngineResource before exposing BrainSql', async () => {
    const modules = await loadSqlModules();
    const exit = await Effect.runPromiseExit(
      Effect.gen(function*() {
        const sql = yield* modules.services.BrainSql;
        return yield* sql.query('SELECT 1');
      }).pipe(
        Effect.provide(modules.sql.makeBrainSqlLayer()),
      ) as EffectType.Effect<unknown, unknown, never>,
    );

    const cause = expectExitFailure(exit);
    expect(Cause.pretty(cause)).toContain(modules.services.BrainEngineResource.key);
  });

  test('routes shared and direct SQL to their exact engine methods while forwarding rows, parameters, and AbortSignals', async () => {
    const modules = await loadSqlModules();
    const sharedRows = [{ connection: 'shared', answer: 1 }] as const;
    const directRows = [{ connection: 'direct', answer: 2 }] as const;
    const calls: Array<{
      readonly target: 'query' | 'queryDirect';
      readonly statement: string;
      readonly parameters: unknown[] | undefined;
      readonly signal: AbortSignal | undefined;
    }> = [];
    const engine = {
      kind: 'postgres' as const,
      async executeRaw(
        statement: string,
        parameters?: unknown[],
        options?: { readonly signal?: AbortSignal },
      ) {
        calls.push({
          target: 'query',
          statement,
          parameters,
          signal: options?.signal,
        });
        return sharedRows;
      },
      async executeRawDirect(
        statement: string,
        parameters?: unknown[],
        options?: { readonly signal?: AbortSignal },
      ) {
        calls.push({
          target: 'queryDirect',
          statement,
          parameters,
          signal: options?.signal,
        });
        return directRows;
      },
    };
    const sharedSignal = new AbortController().signal;
    const directSignal = new AbortController().signal;
    const layer = modules.sql.makeBrainSqlLayer().pipe(
      Layer.provide(Layer.succeed(modules.services.BrainEngineResource)({ engine })),
    );

    const result = await Effect.runPromise(
      Effect.gen(function*() {
        const sql = yield* modules.services.BrainSql;
        const shared = yield* sql.query(
          'SELECT $1 AS answer',
          ['shared-parameter'],
          { signal: sharedSignal },
        );
        const direct = yield* sql.queryDirect(
          'SELECT $1 AS answer',
          ['direct-parameter'],
          { signal: directSignal },
        );

        return { shared, direct };
      }).pipe(
        Effect.provide(layer),
      ) as EffectType.Effect<unknown, unknown, never>,
    );

    expect(result).toEqual({ shared: sharedRows, direct: directRows });
    expect(calls).toEqual([
      {
        target: 'query',
        statement: 'SELECT $1 AS answer',
        parameters: ['shared-parameter'],
        signal: sharedSignal,
      },
      {
        target: 'queryDirect',
        statement: 'SELECT $1 AS answer',
        parameters: ['direct-parameter'],
        signal: directSignal,
      },
    ]);
  });

  test('maps rejected shared and direct database calls to closed sql_execution_failed errors without raw messages', async () => {
    const modules = await loadSqlModules();

    for (const [method, operation] of [
      ['query', 'query'],
      ['queryDirect', 'queryDirect'],
    ] as const) {
      const rawMessage = `database credential leaked through ${method}`;
      const engine = {
        kind: 'postgres' as const,
        async executeRaw() {
          throw new Error(rawMessage);
        },
        async executeRawDirect() {
          throw new Error(rawMessage);
        },
      };
      const layer = modules.sql.makeBrainSqlLayer().pipe(
        Layer.provide(Layer.succeed(modules.services.BrainEngineResource)({ engine })),
      );
      const exit = await Effect.runPromiseExit(
        Effect.gen(function*() {
          const sql = yield* modules.services.BrainSql;
          return yield* sql[method]('SELECT confidential_value');
        }).pipe(
          Effect.provide(layer),
        ) as EffectType.Effect<unknown, unknown, never>,
      );

      expectClosedSqlFailure(exit, operation, rawMessage);
    }
  });

  test('commits a successful transaction with caller context, requested isolation options, and only its transaction-scoped SQL engine', async () => {
    const modules = await loadSqlModules();
    const transactionSignal = new AbortController().signal;
    const querySignal = new AbortController().signal;
    const transactionOptions: unknown[] = [];
    const outerQueries: string[] = [];
    const transactionQueries: Array<{
      readonly statement: string;
      readonly parameters: unknown[] | undefined;
      readonly signal: AbortSignal | undefined;
    }> = [];
    let commits = 0;
    let rollbacks = 0;
    const transactionEngine = {
      kind: 'postgres' as const,
      async executeRaw(
        statement: string,
        parameters?: unknown[],
        options?: { readonly signal?: AbortSignal },
      ) {
        transactionQueries.push({ statement, parameters, signal: options?.signal });
        return [{ connection: 'transaction', requestId: 'request-41' }];
      },
      async executeRawDirect() {
        throw new Error('queryDirect was not part of this transaction contract');
      },
    };
    const engine = {
      kind: 'postgres' as const,
      async executeRaw(statement: string) {
        outerQueries.push(statement);
        return [{ connection: 'outer' }];
      },
      async executeRawDirect(statement: string) {
        outerQueries.push(statement);
        return [{ connection: 'outer-direct' }];
      },
      async transaction(
        callback: (scopedEngine: typeof transactionEngine) => Promise<unknown>,
        options?: unknown,
      ) {
        transactionOptions.push(options);
        try {
          const value = await callback(transactionEngine);
          commits += 1;
          return value;
        } catch (error) {
          rollbacks += 1;
          throw error;
        }
      },
    };
    const layer = modules.sql.makeBrainStorageSqlLayer().pipe(
      Layer.provide(Layer.succeed(modules.services.BrainEngineResource)({ engine })),
    );
    const body = Effect.gen(function*() {
      const caller = yield* CallerContext;
      const sql = yield* modules.services.BrainSql;
      const rows = yield* sql.query(
        'SELECT current_request()',
        ['request-41'],
        { signal: querySignal },
      );

      return { requestId: caller.requestId, rows };
    });

    const result = await Effect.runPromise(
      Effect.provideService(
        Effect.gen(function*() {
          const transactor = yield* modules.services.BrainTransactor;
          return yield* transactor.withTransaction(body, {
            isolation: 'repeatable_read',
            readOnly: true,
            signal: transactionSignal,
          });
        }).pipe(
          Effect.provide(layer),
        ),
        CallerContext,
        { requestId: 'request-41' },
      ) as EffectType.Effect<unknown, unknown, never>,
    );

    expect(result).toEqual({
      requestId: 'request-41',
      rows: [{ connection: 'transaction', requestId: 'request-41' }],
    });
    expect(transactionOptions).toHaveLength(1);
    expect(transactionOptions[0]).toMatchObject({
      isolation: 'repeatable_read',
      readOnly: true,
    });
    expect(transactionQueries).toEqual([
      {
        statement: 'SELECT current_request()',
        parameters: ['request-41'],
        signal: expect.any(AbortSignal),
      },
    ]);
    expect(outerQueries).toEqual([]);
    expect(commits).toBe(1);
    expect(rollbacks).toBe(0);
  });

  test('rolls back and preserves a typed interruption from a transaction body', async () => {
    const modules = await loadSqlModules();
    const interruption = new modules.errors.GbrainInterrupted({
      reason: 'interrupted',
      operation: 'effect-sql-transaction',
      retryable: false,
    });
    let commits = 0;
    let rollbacks = 0;
    const transactionEngine = {
      kind: 'postgres' as const,
      async executeRaw() {
        return [];
      },
      async executeRawDirect() {
        return [];
      },
    };
    const engine = {
      kind: 'postgres' as const,
      async executeRaw() {
        return [];
      },
      async executeRawDirect() {
        return [];
      },
      async transaction(callback: (scopedEngine: typeof transactionEngine) => Promise<unknown>) {
        try {
          const value = await callback(transactionEngine);
          commits += 1;
          return value;
        } catch (error) {
          rollbacks += 1;
          throw error;
        }
      },
    };
    const layer = Layer.mergeAll(
      modules.sql.makeBrainSqlLayer(),
      modules.sql.makeBrainTransactorLayer(),
    ).pipe(
      Layer.provide(Layer.succeed(modules.services.BrainEngineResource)({ engine })),
    );
    const exit = await Effect.runPromiseExit(
      Effect.gen(function*() {
        const transactor = yield* modules.services.BrainTransactor;
        return yield* transactor.withTransaction(Effect.fail(interruption));
      }).pipe(
        Effect.provide(layer),
      ) as EffectType.Effect<unknown, unknown, never>,
    );

    expectOriginalTypedFailure(exit, interruption);
    expect(commits).toBe(0);
    expect(rollbacks).toBe(1);
  });

  test('rolls back a transaction defect without translating it into BrainEngineError', async () => {
    const modules = await loadSqlModules();
    const defect = new Error('transaction body defect');
    let commits = 0;
    let rollbacks = 0;
    const transactionEngine = {
      kind: 'postgres' as const,
      async executeRaw() {
        return [];
      },
      async executeRawDirect() {
        return [];
      },
    };
    const engine = {
      kind: 'postgres' as const,
      async executeRaw() {
        return [];
      },
      async executeRawDirect() {
        return [];
      },
      async transaction(callback: (scopedEngine: typeof transactionEngine) => Promise<unknown>) {
        try {
          const value = await callback(transactionEngine);
          commits += 1;
          return value;
        } catch (error) {
          rollbacks += 1;
          throw error;
        }
      },
    };
    const layer = Layer.mergeAll(
      modules.sql.makeBrainSqlLayer(),
      modules.sql.makeBrainTransactorLayer(),
    ).pipe(
      Layer.provide(Layer.succeed(modules.services.BrainEngineResource)({ engine })),
    );
    const exit = await Effect.runPromiseExit(
      Effect.gen(function*() {
        const transactor = yield* modules.services.BrainTransactor;
        return yield* transactor.withTransaction(Effect.die(defect));
      }).pipe(
        Effect.provide(layer),
      ) as EffectType.Effect<unknown, unknown, never>,
    );

    const cause = expectExitFailure(exit);
    const die = cause.reasons.find(Cause.isDieReason);
    expect(die).toBeDefined();
    if (!die || !Cause.isDieReason(die)) {
      throw new Error('Expected the original transaction defect');
    }
    expect(die.defect).toBe(defect);
    expect(cause.reasons.some(Cause.isFailReason)).toBe(false);
    expect(commits).toBe(0);
    expect(rollbacks).toBe(1);
  });

  test('composes an explicit caller signal with fiber interruption so blocked transaction SQL aborts without mutating the caller signal', async () => {
    const modules = await loadSqlModules();
    const callerController = new AbortController();
    let notifyQueryStarted!: () => void;
    const queryStarted = new Promise<void>((resolve) => {
      notifyQueryStarted = resolve;
    });
    let transactionReleases = 0;
    let transactionCancellations = 0;
    let queryCancellations = 0;
    let transactionSignal: AbortSignal | undefined;
    let querySignal: AbortSignal | undefined;
    const transactionEngine = {
      kind: 'postgres' as const,
      async executeRaw(
        _statement: string,
        _parameters?: unknown[],
        options?: { readonly signal?: AbortSignal },
      ) {
        querySignal = options?.signal;
        notifyQueryStarted();
        return await new Promise<never>((_resolve, reject) => {
          options?.signal?.addEventListener('abort', () => {
            queryCancellations += 1;
            reject(options.signal?.reason);
          }, { once: true });
        });
      },
      async executeRawDirect() {
        return [];
      },
    };
    const engine = {
      kind: 'postgres' as const,
      async executeRaw() {
        return [];
      },
      async executeRawDirect() {
        return [];
      },
      async transaction(
        callback: (scopedEngine: typeof transactionEngine) => Promise<unknown>,
        options?: { readonly signal?: AbortSignal },
      ) {
        transactionSignal = options?.signal;
        try {
          return await callback(transactionEngine);
        } catch (error) {
          if (options?.signal?.aborted) {
            transactionCancellations += 1;
          }
          throw error;
        } finally {
          transactionReleases += 1;
        }
      },
    };
    const layer = Layer.mergeAll(
      modules.sql.makeBrainSqlLayer(),
      modules.sql.makeBrainTransactorLayer(),
    ).pipe(
      Layer.provide(Layer.succeed(modules.services.BrainEngineResource)({ engine })),
    );

    const interruptedExit = await Effect.runPromise(
      Effect.gen(function*() {
        const fiber = yield* Effect.forkChild(
          Effect.gen(function*() {
            const transactor = yield* modules.services.BrainTransactor;
            return yield* transactor.withTransaction(
              Effect.gen(function*() {
                const sql = yield* modules.services.BrainSql;
                return yield* sql.query('SELECT blocks_until_cancelled');
              }),
              { signal: callerController.signal },
            );
          }).pipe(
            Effect.provide(layer),
          ),
        );

        yield* Effect.promise(() => queryStarted);
        const interruptingFiber = yield* Effect.forkChild(Fiber.interrupt(fiber));
        yield* Fiber.join(interruptingFiber);
        return yield* Fiber.await(fiber);
      }) as EffectType.Effect<EffectExit.Exit<unknown, unknown>, never, never>,
    );

    expect(interruptedExit._tag).toBe('Failure');
    if (interruptedExit._tag === 'Failure') {
      expect(Cause.hasInterruptsOnly(interruptedExit.cause)).toBe(true);
    }
    expect(callerController.signal.aborted).toBe(false);
    expect(transactionSignal).not.toBe(callerController.signal);
    expect(transactionSignal?.aborted).toBe(true);
    expect(querySignal?.aborted).toBe(true);
    expect(transactionCancellations).toBe(1);
    expect(queryCancellations).toBe(1);
    expect(transactionReleases).toBe(1);
  });

  test('binds every reserved query to one boundary while preserving caller context and the same API for PostgreSQL and PGLite pass-through sessions', async () => {
    const modules = await loadSqlModules();

    for (const fixture of [
      { kind: 'postgres' as const, passThrough: false },
      { kind: 'pglite' as const, passThrough: true },
    ]) {
      const firstSignal = new AbortController().signal;
      const secondSignal = new AbortController().signal;
      const reservedCalls: Array<{
        readonly statement: string;
        readonly parameters: unknown[] | undefined;
        readonly signal: AbortSignal | undefined;
      }> = [];
      let outerExecuteCalls = 0;
      let reservedBoundaryEntries = 0;
      let reservedReleases = 0;
      const reservedConnection = {
        async executeRaw(
          statement: string,
          parameters?: unknown[],
          options?: { readonly signal?: AbortSignal },
        ) {
          reservedCalls.push({ statement, parameters, signal: options?.signal });
          return [{ kind: fixture.kind, statement }];
        },
      };
      const engine = {
        kind: fixture.kind,
        async executeRaw(
          statement: string,
          parameters?: unknown[],
          options?: { readonly signal?: AbortSignal },
        ) {
          outerExecuteCalls += 1;
          return reservedConnection.executeRaw(statement, parameters, options);
        },
        async executeRawDirect() {
          return [];
        },
        async withReservedConnection(
          callback: (connection: typeof reservedConnection) => Promise<unknown>,
        ) {
          reservedBoundaryEntries += 1;
          try {
            return await callback(fixture.passThrough ? engine : reservedConnection);
          } finally {
            reservedReleases += 1;
          }
        },
      };
      const layer = modules.sql.makeBrainReservedSessionLayer().pipe(
        Layer.provide(Layer.succeed(modules.services.BrainEngineResource)({ engine })),
      );
      const body = Effect.gen(function*() {
        const caller = yield* CallerContext;
        const reservedSql = yield* modules.services.BrainReservedSql;
        const first = yield* reservedSql.executeRaw(
          'SELECT $1 AS first_value',
          ['first'],
          { signal: firstSignal },
        );
        const second = yield* reservedSql.executeRaw(
          'SELECT $1 AS second_value',
          ['second'],
          { signal: secondSignal },
        );

        return { requestId: caller.requestId, first, second };
      });

      const result = await Effect.runPromise(
        Effect.provideService(
          Effect.gen(function*() {
            const reservedSession = yield* modules.services.BrainReservedSession;
            return yield* reservedSession.withReserved(body);
          }).pipe(
            Effect.provide(layer),
          ),
          CallerContext,
          { requestId: `${fixture.kind}-request` },
        ) as EffectType.Effect<unknown, unknown, never>,
      );

      expect(result).toEqual({
        requestId: `${fixture.kind}-request`,
        first: [{ kind: fixture.kind, statement: 'SELECT $1 AS first_value' }],
        second: [{ kind: fixture.kind, statement: 'SELECT $1 AS second_value' }],
      });
      expect(reservedCalls).toEqual([
        {
          statement: 'SELECT $1 AS first_value',
          parameters: ['first'],
          signal: firstSignal,
        },
        {
          statement: 'SELECT $1 AS second_value',
          parameters: ['second'],
          signal: secondSignal,
        },
      ]);
      expect(reservedBoundaryEntries).toBe(1);
      expect(reservedReleases).toBe(1);
      expect(outerExecuteCalls).toBe(fixture.passThrough ? 2 : 0);
    }
  });

  test('releases a reserved boundary exactly once when a typed body failure is preserved', async () => {
    const modules = await loadSqlModules();
    const typedFailure = new modules.errors.GbrainInterrupted({
      reason: 'interrupted',
      operation: 'effect-sql-reserved',
      retryable: false,
    });
    let reservedBoundaryEntries = 0;
    let reservedReleases = 0;
    const reservedConnection = {
      async executeRaw() {
        return [];
      },
    };
    const engine = {
      kind: 'postgres' as const,
      async executeRaw() {
        return [];
      },
      async executeRawDirect() {
        return [];
      },
      async withReservedConnection(
        callback: (connection: typeof reservedConnection) => Promise<unknown>,
      ) {
        reservedBoundaryEntries += 1;
        try {
          return await callback(reservedConnection);
        } finally {
          reservedReleases += 1;
        }
      },
    };
    const layer = modules.sql.makeBrainReservedSessionLayer().pipe(
      Layer.provide(Layer.succeed(modules.services.BrainEngineResource)({ engine })),
    );
    const exit = await Effect.runPromiseExit(
      Effect.gen(function*() {
        const reservedSession = yield* modules.services.BrainReservedSession;
        return yield* reservedSession.withReserved(Effect.fail(typedFailure));
      }).pipe(
        Effect.provide(layer),
      ) as EffectType.Effect<unknown, unknown, never>,
    );

    expectOriginalTypedFailure(exit, typedFailure);
    expect(reservedBoundaryEntries).toBe(1);
    expect(reservedReleases).toBe(1);
  });

  test('interrupting a blocked reserved query aborts it, releases once, and remains an interruption cause', async () => {
    const modules = await loadSqlModules();
    let notifyQueryStarted!: () => void;
    const queryStarted = new Promise<void>((resolve) => {
      notifyQueryStarted = resolve;
    });
    let reservedBoundaryEntries = 0;
    let reservedReleases = 0;
    let queryCancellations = 0;
    let querySignal: AbortSignal | undefined;
    const reservedConnection = {
      async executeRaw(
        _statement: string,
        _parameters?: unknown[],
        options?: { readonly signal?: AbortSignal },
      ) {
        querySignal = options?.signal;
        notifyQueryStarted();
        return await new Promise<never>((_resolve, reject) => {
          options?.signal?.addEventListener('abort', () => {
            queryCancellations += 1;
            reject(options.signal?.reason);
          }, { once: true });
        });
      },
    };
    const engine = {
      kind: 'postgres' as const,
      async executeRaw() {
        return [];
      },
      async executeRawDirect() {
        return [];
      },
      async withReservedConnection(
        callback: (connection: typeof reservedConnection) => Promise<unknown>,
      ) {
        reservedBoundaryEntries += 1;
        try {
          return await callback(reservedConnection);
        } finally {
          reservedReleases += 1;
        }
      },
    };
    const layer = modules.sql.makeBrainReservedSessionLayer().pipe(
      Layer.provide(Layer.succeed(modules.services.BrainEngineResource)({ engine })),
    );

    const interruptedExit = await Effect.runPromise(
      Effect.gen(function*() {
        const fiber = yield* Effect.forkChild(
          Effect.gen(function*() {
            const reservedSession = yield* modules.services.BrainReservedSession;
            return yield* reservedSession.withReserved(
              Effect.gen(function*() {
                const reservedSql = yield* modules.services.BrainReservedSql;
                return yield* reservedSql.executeRaw('SELECT blocks_until_cancelled');
              }),
            );
          }).pipe(
            Effect.provide(layer),
          ),
        );

        yield* Effect.promise(() => queryStarted);
        yield* Fiber.interrupt(fiber);
        return yield* Fiber.await(fiber);
      }) as EffectType.Effect<EffectExit.Exit<unknown, unknown>, never, never>,
    );

    expect(interruptedExit._tag).toBe('Failure');
    if (interruptedExit._tag === 'Failure') {
      expect(Cause.hasInterruptsOnly(interruptedExit.cause)).toBe(true);
    }
    expect(querySignal?.aborted).toBe(true);
    expect(queryCancellations).toBe(1);
    expect(reservedBoundaryEntries).toBe(1);
    expect(reservedReleases).toBe(1);
  });
  test('preserves a caller AbortSignal reason at the database query boundary', async () => {
    const modules = await loadSqlModules();
    const controller = new AbortController();
    const reason = new Error('caller cancelled this query');
    let notifyQueryStarted!: () => void;
    const queryStarted = new Promise<void>((resolve) => {
      notifyQueryStarted = resolve;
    });
    let databaseSignal: AbortSignal | undefined;
    const engine = {
      kind: 'postgres' as const,
      async executeRaw(
        _statement: string,
        _parameters?: unknown[],
        options?: { readonly signal?: AbortSignal },
      ) {
        databaseSignal = options?.signal;
        notifyQueryStarted();
        return await new Promise<never>((_resolve, reject) => {
          options?.signal?.addEventListener('abort', () => {
            reject(options.signal?.reason);
          }, { once: true });
        });
      },
      async executeRawDirect() {
        return [];
      },
    };
    const layer = modules.sql.makeBrainSqlLayer().pipe(
      Layer.provide(Layer.succeed(modules.services.BrainEngineResource)({ engine })),
    );

    const exit = await Effect.runPromise(
      Effect.gen(function*() {
        const fiber = yield* Effect.forkChild(
          Effect.gen(function*() {
            const sql = yield* modules.services.BrainSql;
            return yield* sql.query('SELECT waits_for_caller_abort', [], {
              signal: controller.signal,
            });
          }).pipe(
            Effect.provide(layer),
          ),
        );

        yield* Effect.promise(() => queryStarted);
        controller.abort(reason);
        return yield* Fiber.await(fiber);
      }) as EffectType.Effect<EffectExit.Exit<unknown, unknown>, never, never>,
    );

    expect(exit._tag).toBe('Failure');
    if (exit._tag === 'Failure') {
      expect(Cause.hasInterruptsOnly(exit.cause)).toBe(true);
    }
    expect(databaseSignal?.aborted).toBe(true);
    expect(databaseSignal?.reason).toBe(reason);
  });

  test('preserves caller Runtime Context.Reference values across captured transaction and reserved-session bodies', async () => {
    const modules = await loadSqlModules();
    const RuntimeReference = Context.Reference<string>(
      '@gbrain/test/effect-sql/RuntimeReference',
      { defaultValue: () => 'not-provided' },
    );
    const transactionEngine = {
      kind: 'postgres' as const,
      async executeRaw() {
        return [];
      },
      async executeRawDirect() {
        return [];
      },
    };
    const reservedConnection = {
      async executeRaw() {
        return [];
      },
    };
    const engine = {
      kind: 'postgres' as const,
      async executeRaw() {
        return [];
      },
      async executeRawDirect() {
        return [];
      },
      async transaction(callback: (scopedEngine: typeof transactionEngine) => Promise<unknown>) {
        return callback(transactionEngine);
      },
      async withReservedConnection(
        callback: (connection: typeof reservedConnection) => Promise<unknown>,
      ) {
        return callback(reservedConnection);
      },
    };
    const layer = modules.sql.makeBrainStorageSqlLayer().pipe(
      Layer.provide(Layer.succeed(modules.services.BrainEngineResource)({ engine })),
    );

    const result = await Effect.runPromise(
      Effect.provideService(
        Effect.gen(function*() {
          const transactor = yield* modules.services.BrainTransactor;
          const reservedSession = yield* modules.services.BrainReservedSession;
          const transactionValue = yield* transactor.withTransaction(
            Effect.gen(function*() {
              return yield* RuntimeReference;
            }),
          );
          const reservedValue = yield* reservedSession.withReserved(
            Effect.gen(function*() {
              return yield* RuntimeReference;
            }),
          );

          return { transactionValue, reservedValue };
        }).pipe(
          Effect.provide(layer),
        ),
        RuntimeReference,
        'caller-runtime-value',
      ) as EffectType.Effect<unknown, unknown, never>,
    );

    expect(result).toEqual({
      transactionValue: 'caller-runtime-value',
      reservedValue: 'caller-runtime-value',
    });
  });

  test('rejects every nested transaction or reserved boundary before opening a second database boundary', async () => {
    const modules = await loadSqlModules();

    for (const fixture of [
      { parent: 'transaction', child: 'transaction' },
      { parent: 'transaction', child: 'reserved' },
      { parent: 'reserved', child: 'transaction' },
      { parent: 'reserved', child: 'reserved' },
    ] as const) {
      let transactionEntries = 0;
      let reservedEntries = 0;
      const transactionEngine = {
        kind: 'postgres' as const,
        async executeRaw() {
          return [];
        },
        async executeRawDirect() {
          return [];
        },
      };
      const reservedConnection = {
        async executeRaw() {
          return [];
        },
      };
      const engine = {
        kind: 'postgres' as const,
        async executeRaw() {
          return [];
        },
        async executeRawDirect() {
          return [];
        },
        async transaction(
          callback: (scopedEngine: typeof transactionEngine) => Promise<unknown>,
        ) {
          transactionEntries += 1;
          return callback(transactionEngine);
        },
        async withReservedConnection(
          callback: (connection: typeof reservedConnection) => Promise<unknown>,
        ) {
          reservedEntries += 1;
          return callback(reservedConnection);
        },
      };
      const layer = modules.sql.makeBrainStorageSqlLayer().pipe(
        Layer.provide(Layer.succeed(modules.services.BrainEngineResource)({ engine })),
      );
      const nestedBody = fixture.child === 'transaction'
        ? Effect.gen(function*() {
            const transactor = yield* modules.services.BrainTransactor;
            return yield* transactor.withTransaction(Effect.succeed('nested-boundary'));
          })
        : Effect.gen(function*() {
            const reservedSession = yield* modules.services.BrainReservedSession;
            return yield* reservedSession.withReserved(Effect.succeed('nested-boundary'));
          });
      const effect = fixture.parent === 'transaction'
        ? Effect.gen(function*() {
            const transactor = yield* modules.services.BrainTransactor;
            return yield* transactor.withTransaction(nestedBody);
          })
        : Effect.gen(function*() {
            const reservedSession = yield* modules.services.BrainReservedSession;
            return yield* reservedSession.withReserved(nestedBody);
          });
      const exit = await Effect.runPromiseExit(
        effect.pipe(
          Effect.provide(layer),
        ) as EffectType.Effect<unknown, unknown, never>,
      );
      const cause = expectExitFailure(exit);
      const failure = cause.reasons.find(Cause.isFailReason);

      expect(failure).toBeDefined();
      if (!failure || !Cause.isFailReason(failure)) {
        throw new Error('Expected a closed nested-boundary failure');
      }
      expect(failure.error).toMatchObject({
        _tag: 'BrainEngineError',
        reason: fixture.child === 'transaction'
          ? 'transaction_failed'
          : 'reserved_connection_failed',
        operation: fixture.child === 'transaction'
          ? 'withTransaction'
          : 'withReserved',
      });
      expect(transactionEntries).toBe(fixture.parent === 'transaction' ? 1 : 0);
      expect(reservedEntries).toBe(fixture.parent === 'reserved' ? 1 : 0);
    }
  });
  test('keeps a genuine SQL rejection typed after its failure has resumed before a later fiber interruption', async () => {
    const modules = await loadSqlModules();
    const rawError = new Error('database rejected the statement');
    let notifyQueryStarted!: () => void;
    const queryStarted = new Promise<void>((resolve) => {
      notifyQueryStarted = resolve;
    });
    let rejectPending!: (error: unknown) => void;
    const pending = new Promise<never>((_resolve, reject) => {
      rejectPending = reject;
    });
    const engine = {
      kind: 'postgres' as const,
      executeRaw() {
        notifyQueryStarted();
        return pending;
      },
      async executeRawDirect() {
        return [];
      },
    };
    const layer = modules.sql.makeBrainSqlLayer().pipe(
      Layer.provide(Layer.succeed(modules.services.BrainEngineResource)({ engine })),
    );

    const exit = await Effect.runPromise(
      Effect.gen(function*() {
        const fiber = yield* Effect.forkChild(
          Effect.gen(function*() {
            const sql = yield* modules.services.BrainSql;
            return yield* sql.query('SELECT rejected_before_interrupt');
          }).pipe(
            Effect.provide(layer),
          ),
        );

        yield* Effect.promise(() => queryStarted);
        yield* Effect.sync(() => {
          rejectPending(rawError);
        });
        const rawExit = yield* Fiber.await(fiber);
        yield* Fiber.interrupt(fiber);
        return rawExit;
      }) as EffectType.Effect<EffectExit.Exit<unknown, unknown>, never, never>,
    );
    const cause = expectExitFailure(exit);
    const failure = cause.reasons.find(Cause.isFailReason);

    expect(failure).toBeDefined();
    if (!failure || !Cause.isFailReason(failure)) {
      throw new Error('Expected the original SQL rejection to remain typed');
    }
    expect(failure.error).toMatchObject({
      _tag: 'BrainEngineError',
      reason: 'sql_execution_failed',
      operation: 'query',
    });
    expect(Cause.hasInterruptsOnly(cause)).toBe(false);
  });
});

describe('BrainStore transaction rebinding — G4.1', () => {
  test('rebinds domain calls to the transaction engine and commits or rolls back the same boundary', async () => {
    const modules = await loadSqlModules();
    const storeModule = await import(STORE_MODULE_PATH);

    for (const fixture of [
      { name: 'successful body', failure: undefined },
      {
        name: 'typed body failure',
        failure: new modules.errors.GbrainInterrupted({
          reason: 'interrupted',
          operation: 'brain-store-transaction',
          retryable: false,
        }),
      },
    ]) {
      const outerCalls: string[] = [];
      const transactionCalls: string[] = [];
      let commits = 0;
      let rollbacks = 0;
      const transactionPage = { slug: 'meetings/transaction-store', source: 'transaction' };
      const transactionEngine = {
        kind: 'pglite' as const,
        async getPage(slug: string) {
          transactionCalls.push(slug);
          return transactionPage;
        },
        async executeRaw() {
          return [];
        },
        async executeRawDirect() {
          return [];
        },
      };
      const engine = {
        kind: 'pglite' as const,
        async getPage(slug: string) {
          outerCalls.push(slug);
          return { slug, source: 'outer' };
        },
        async executeRaw() {
          return [];
        },
        async executeRawDirect() {
          return [];
        },
        async transaction(callback: (scopedEngine: typeof transactionEngine) => Promise<unknown>) {
          try {
            const value = await callback(transactionEngine);
            commits += 1;
            return value;
          } catch (error) {
            rollbacks += 1;
            throw error;
          }
        },
      };
      const layer = Layer.mergeAll(
        modules.sql.makeBrainStorageSqlLayer(),
        storeModule.makeBrainStoreLayer(),
      ).pipe(
        Layer.provide(Layer.succeed(modules.services.BrainEngineResource)({ engine })),
      );

      const program = Effect.gen(function*() {
        const transactor = yield* modules.services.BrainTransactor;
        return yield* transactor.withTransaction(
          Effect.gen(function*() {
            const store = yield* modules.services.BrainStore;
            const page = yield* store.getPage('meetings/transaction-store');
            if (fixture.failure !== undefined) {
              return yield* Effect.fail(fixture.failure);
            }
            return page;
          }),
        );
      }).pipe(
        Effect.provide(layer),
      ) as EffectType.Effect<unknown, unknown, never>;

      if (fixture.failure === undefined) {
        const result = await Effect.runPromise(program);
        expect(result).toEqual(transactionPage);
        expect(commits).toBe(1);
        expect(rollbacks).toBe(0);
      } else {
        const exit = await Effect.runPromiseExit(program);
        expectOriginalTypedFailure(exit, fixture.failure);
        expect(commits).toBe(0);
        expect(rollbacks).toBe(1);
      }
      expect(transactionCalls).toEqual(['meetings/transaction-store']);
      expect(outerCalls).toEqual([]);
    }
  });
});
