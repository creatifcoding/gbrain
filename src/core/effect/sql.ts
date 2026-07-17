import { Context, Effect, Exit, Layer } from 'effect';
import type { BrainEngine, ReservedConnection, TransactionOptions } from '../engine.ts';
import { BrainEngineError } from './errors.ts';
import {
  BrainEngineResource,
  BrainReservedSession,
  BrainReservedSql,
  BrainStore,
  BrainSql,
  BrainTransactor,
  type BrainReservedSessionService,
  type BrainReservedSqlService,
  type BrainSqlOptions,
  type BrainSqlRow,
  type BrainSqlService,
  type BrainTransactorService,
} from './services.ts';
import { makeBrainStore } from './store.ts';

class BoundaryExit<A, E> {
  constructor(readonly exit: Exit.Exit<A, E>) {}
}

function isBoundaryExit<A, E>(error: unknown): error is BoundaryExit<A, E> {
  return error instanceof BoundaryExit;
}

function restoreExit<A, E>(exit: Exit.Exit<A, E>): Effect.Effect<A, E> {
  return Exit.match(exit, {
    onSuccess: Effect.succeed,
    onFailure: Effect.failCause,
  });
}

function sqlFailure(operation: 'query' | 'queryDirect' | 'executeRaw'): BrainEngineError {
  return new BrainEngineError({
    reason: 'sql_execution_failed',
    operation,
    retryable: false,
  });
}

function boundaryFailure(
  reason: 'transaction_failed' | 'reserved_connection_failed',
  operation: 'withTransaction' | 'withReserved',
): BrainEngineError {
  return new BrainEngineError({
    reason,
    operation,
    retryable: false,
  });
}

function mutableParameters(parameters: ReadonlyArray<unknown> | undefined): unknown[] | undefined {
  return parameters === undefined ? undefined : Array.from(parameters);
}

interface AbortBridge {
  readonly signal: AbortSignal;
  readonly dispose: () => void;
}

function composeAbortSignals(...signals: ReadonlyArray<AbortSignal | undefined>): AbortBridge {
  const sources = signals.filter((signal): signal is AbortSignal => signal !== undefined);
  const controller = new AbortController();
  const listeners: Array<readonly [AbortSignal, () => void]> = [];
  let disposed = false;

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    for (const [source, listener] of listeners) {
      source.removeEventListener('abort', listener);
    }
  };
  const abortFrom = (source: AbortSignal) => {
    if (controller.signal.aborted) return;
    controller.abort(source.reason);
    dispose();
  };

  for (const source of sources) {
    if (source.aborted) {
      abortFrom(source);
      break;
    }
  }
  if (!controller.signal.aborted) {
    for (const source of sources) {
      const listener = () => abortFrom(source);
      listeners.push([source, listener]);
      source.addEventListener('abort', listener, { once: true });
    }
  }

  return { signal: controller.signal, dispose };
}

function awaitSettlement(promise: Promise<unknown>): Effect.Effect<void> {
  return Effect.promise(() => promise.then(() => undefined, () => undefined));
}

function executeSql<Row = BrainSqlRow>(
  operation: 'query' | 'queryDirect' | 'executeRaw',
  execute: (
    statement: string,
    parameters?: unknown[],
    options?: { readonly signal?: AbortSignal },
  ) => Promise<ReadonlyArray<Row>>,
  statement: string,
  parameters: ReadonlyArray<unknown> | undefined,
  options: BrainSqlOptions | undefined,
  boundarySignal?: AbortSignal,
): Effect.Effect<ReadonlyArray<Row>, BrainEngineError> {
  return Effect.callback((resume, fiberSignal) => {
    const abortBridge = composeAbortSignals(options?.signal, boundarySignal, fiberSignal);
    const signal = abortBridge.signal;

    if (signal.aborted) {
      abortBridge.dispose();
      resume(Effect.interrupt);
      return;
    }

    let pending: Promise<ReadonlyArray<Row>>;
    try {
      pending = execute(statement, mutableParameters(parameters), { signal });
    } catch {
      abortBridge.dispose();
      resume(Effect.fail(sqlFailure(operation)));
      return;
    }
    const onAbort = () => resume(Effect.interrupt);
    signal.addEventListener('abort', onAbort, { once: true });
    void pending.then(
      (rows) => {
        signal.removeEventListener('abort', onAbort);
        abortBridge.dispose();
        resume(Effect.succeed(rows));
      },
      () => {
        signal.removeEventListener('abort', onAbort);
        abortBridge.dispose();
        resume(signal.aborted
          ? Effect.interrupt
          : Effect.uninterruptible(Effect.fail(sqlFailure(operation))));
      },
    );

    return awaitSettlement(pending);
  });
}

export function makeBrainSql(engine: BrainEngine, boundarySignal?: AbortSignal): BrainSqlService {
  return {
    query: <Row = BrainSqlRow>(
      statement: string,
      parameters?: ReadonlyArray<unknown>,
      options?: BrainSqlOptions,
    ) =>
      executeSql<Row>(
        'query',
        (sql, values, executeOptions) => engine.executeRaw<Row>(sql, values, executeOptions),
        statement,
        parameters,
        options,
        boundarySignal,
      ),
    queryDirect: <Row = BrainSqlRow>(
      statement: string,
      parameters?: ReadonlyArray<unknown>,
      options?: BrainSqlOptions,
    ) =>
      executeSql<Row>(
        'queryDirect',
        (sql, values, executeOptions) => engine.executeRawDirect<Row>(sql, values, executeOptions),
        statement,
        parameters,
        options,
        boundarySignal,
      ),
  };
}

function makeReservedBrainSql(
  connection: ReservedConnection,
  boundarySignal?: AbortSignal,
): BrainSqlService {
  return {
    query: <Row = BrainSqlRow>(
      statement: string,
      parameters?: ReadonlyArray<unknown>,
      options?: BrainSqlOptions,
    ) =>
      executeSql<Row>(
        'query',
        (sql, values, executeOptions) => connection.executeRaw<Row>(sql, values, executeOptions),
        statement,
        parameters,
        options,
        boundarySignal,
      ),
    queryDirect: <Row = BrainSqlRow>(
      statement: string,
      parameters?: ReadonlyArray<unknown>,
      options?: BrainSqlOptions,
    ) =>
      executeSql<Row>(
        'queryDirect',
        (sql, values, executeOptions) => connection.executeRaw<Row>(sql, values, executeOptions),
        statement,
        parameters,
        options,
        boundarySignal,
      ),
  };
}


function makeBrainReservedSql(
  connection: ReservedConnection,
  boundarySignal?: AbortSignal,
): BrainReservedSqlService {
  return {
    executeRaw: <Row = BrainSqlRow>(
      statement: string,
      parameters?: ReadonlyArray<unknown>,
      options?: BrainSqlOptions,
    ) =>
      executeSql<Row>(
        'executeRaw',
        (sql, values, executeOptions) => connection.executeRaw<Row>(sql, values, executeOptions),
        statement,
        parameters,
        options,
        boundarySignal,
      ),
  };
}

const nestedTransactor: BrainTransactorService = {
  withTransaction: <A, E, R>(
    _body: Effect.Effect<A, E, BrainSql | R>,
    _options?: TransactionOptions,
  ): Effect.Effect<A, E | BrainEngineError, R> =>
    Effect.fail(boundaryFailure('transaction_failed', 'withTransaction')),
};

const nestedReservedSession: BrainReservedSessionService = {
  withReserved: <A, E, R>(
    _body: Effect.Effect<A, E, BrainReservedSql | R>,
  ): Effect.Effect<A, E | BrainEngineError, R> =>
    Effect.fail(boundaryFailure('reserved_connection_failed', 'withReserved')),
};

function runCapturedBody<A, E, R>(
  context: Context.Context<R>,
  body: Effect.Effect<A, E, R>,
  signal: AbortSignal,
): Promise<Exit.Exit<A, E>> {
  return Effect.runPromiseExitWith(context)(body, { signal });
}

export function withTransaction<A, E, R>(
  engine: BrainEngine,
  body: Effect.Effect<A, E, BrainSql | R>,
  options: TransactionOptions | undefined,
): Effect.Effect<A, E | BrainEngineError, R> {
  return Effect.flatMap(Effect.context<R>(), (context) =>
    Effect.callback((resume, fiberSignal) => {
      const abortBridge = composeAbortSignals(options?.signal, fiberSignal);
      const signal = abortBridge.signal;
      const transactionOptions: TransactionOptions = {
        ...(options?.isolation === undefined ? {} : { isolation: options.isolation }),
        ...(options?.readOnly === undefined ? {} : { readOnly: options.readOnly }),
        signal,
      };

      let pending: Promise<A>;
      try {
        pending = engine.transaction(async (transactionEngine) => {
          const scopedContext = Context.add(
            Context.add(
              Context.add(
                Context.add(context, BrainSql, makeBrainSql(transactionEngine, signal)),
                BrainStore,
                makeBrainStore(transactionEngine),
              ),
              BrainTransactor,
              nestedTransactor,
            ),
            BrainReservedSession,
            nestedReservedSession,
          );
          const exit = await runCapturedBody(scopedContext, body, signal);

          if (Exit.isFailure(exit)) {
            throw new BoundaryExit(exit);
          }

          return exit.value;
        }, transactionOptions);
      } catch {
        abortBridge.dispose();
        resume(Effect.fail(boundaryFailure('transaction_failed', 'withTransaction')));
        return;
      }

      void pending.then(
        (value) => {
          abortBridge.dispose();
          resume(Effect.succeed(value));
        },
        (error) => {
          abortBridge.dispose();
          if (isBoundaryExit<A, E>(error)) {
            resume(restoreExit(error.exit));
          } else {
            resume(signal.aborted
              ? Effect.interrupt
              : Effect.fail(boundaryFailure('transaction_failed', 'withTransaction')));
          }
        },
      );

      return awaitSettlement(pending);
    }),
  );
}

export function withReserved<A, E, R>(
  engine: BrainEngine,
  body: Effect.Effect<A, E, BrainReservedSql | R>,
): Effect.Effect<A, E | BrainEngineError, R> {
  return Effect.flatMap(Effect.context<R>(), (context) =>
    Effect.callback((resume, fiberSignal) => {
      const abortBridge = composeAbortSignals(undefined, fiberSignal);
      const signal = abortBridge.signal;
      let pending: Promise<A>;
      try {
        pending = engine.withReservedConnection(async (connection) => {
          const scopedContext = Context.add(
            Context.add(
              Context.add(
                Context.add(context, BrainSql, makeReservedBrainSql(connection, signal)),
                BrainReservedSql,
                makeBrainReservedSql(connection, signal),
              ),
              BrainTransactor,
              nestedTransactor,
            ),
            BrainReservedSession,
            nestedReservedSession,
          );
          const exit = await runCapturedBody(scopedContext, body, signal);

          if (Exit.isFailure(exit)) {
            throw new BoundaryExit(exit);
          }

          return exit.value;
        });
      } catch {
        abortBridge.dispose();
        resume(Effect.fail(boundaryFailure('reserved_connection_failed', 'withReserved')));
        return;
      }

      void pending.then(
        (value) => {
          abortBridge.dispose();
          resume(Effect.succeed(value));
        },
        (error) => {
          abortBridge.dispose();
          if (isBoundaryExit<A, E>(error)) {
            resume(restoreExit(error.exit));
          } else {
            resume(signal.aborted
              ? Effect.interrupt
              : Effect.fail(boundaryFailure('reserved_connection_failed', 'withReserved')));
          }
        },
      );

      return awaitSettlement(pending);
    }),
  );
}

export function makeBrainSqlLayer() {
  return Layer.effect(
    BrainSql,
    Effect.map(BrainEngineResource, ({ engine }) => makeBrainSql(engine)),
  );
}

export function makeBrainTransactorLayer() {
  return Layer.effect(
    BrainTransactor,
    Effect.map(BrainEngineResource, ({ engine }) => ({
      withTransaction: <A, E, R>(
        body: Effect.Effect<A, E, BrainSql | R>,
        options?: TransactionOptions,
      ) => withTransaction(engine, body, options),
    })),
  );
}

export function makeBrainReservedSessionLayer() {
  return Layer.effect(
    BrainReservedSession,
    Effect.map(BrainEngineResource, ({ engine }) => ({
      withReserved: <A, E, R>(body: Effect.Effect<A, E, BrainReservedSql | R>) =>
        withReserved(engine, body),
    })),
  );
}

export function makeBrainStorageSqlLayer() {
  return Layer.mergeAll(
    makeBrainSqlLayer(),
    makeBrainTransactorLayer(),
    makeBrainReservedSessionLayer(),
  );
}
