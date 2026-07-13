import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Cause, Context, Deferred, Effect, Exit, Fiber, Layer, Scope } from 'effect';
import type { Exit as EffectExit } from 'effect';
import { expectExitFailure } from './helpers/effect.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { PostgresEngine } from '../src/core/postgres-engine.ts';
import { ConnectionManager } from '../src/core/connection-manager.ts';

/**
 * G2 owns the existing Promise-based BrainEngine exactly once per Scope. The
 * resource Layer intentionally exposes the connected engine for the later G3
 * SQL adapter and G4 transaction adapter; neither later adapter may create or
 * finalise a second engine client.
 *
 * The module import is dynamic deliberately: this is the red TDD boundary for
 * G2. Bun must register every behavior test and then report a missing G2 module
 * as a contract failure rather than rejecting this test file as malformed.
 */
async function loadEngineLayers() {
  return import('../src/core/effect/engine-layers.ts');
}


function expectBrainEngineFailure(
  exit: EffectExit.Exit<unknown, unknown>,
  reason: 'storage_lock_unavailable' | 'storage_acquire_failed' | 'storage_release_failed',
  operation?: 'disconnect',
): void {
  const cause = expectExitFailure(exit);
  const failure = cause.reasons.find(Cause.isFailReason);

  expect(failure).toBeDefined();
  if (!failure || !Cause.isFailReason(failure)) {
    throw new Error('Expected a typed BrainEngineError failure');
  }

  expect(failure.error).toMatchObject({
    _tag: 'BrainEngineError',
    reason,
    ...(operation === undefined ? {} : { operation }),
  });
}

describe('Effect engine resource layers — G2 scoped ownership', () => {
  test('gives one PGLite scope its connected engine, rejects a concurrent owner with a typed lock error, and permits reacquisition after close', async () => {
    const layers = await loadEngineLayers();
    const dataDir = mkdtempSync(join(tmpdir(), 'gbrain-effect-engine-layer-'));
    const config = { engine: 'pglite' as const, database_path: dataDir };

    try {
      const firstOwner = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function*() {
            const resource = yield* layers.BrainEngineResource;
            const rows = yield* Effect.tryPromise(() =>
              resource.engine.executeRaw<{ ok: number }>('SELECT 1 AS ok'),
            );

            const contenderExit = yield* Effect.exit(
              Effect.scoped(
                Effect.gen(function*() {
                  const contender = yield* layers.BrainEngineResource;
                  return yield* Effect.tryPromise(() =>
                    contender.engine.executeRaw<{ ok: number }>('SELECT 1 AS ok'),
                  );
                }).pipe(
                  Effect.provide(layers.makeBrainEngineResourceLayer(config)),
                ),
              ),
            );

            return { rows, contenderExit };
          }).pipe(
            Effect.provide(layers.makeBrainEngineResourceLayer(config)),
          ),
        ),
      );

      expect(firstOwner.rows).toEqual([{ ok: 1 }]);
      expectBrainEngineFailure(firstOwner.contenderExit, 'storage_lock_unavailable');

      const reacquiredRows = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function*() {
            const resource = yield* layers.BrainEngineResource;
            return yield* Effect.tryPromise(() =>
              resource.engine.executeRaw<{ ok: number }>('SELECT 1 AS ok'),
            );
          }).pipe(
            Effect.provide(layers.makeBrainEngineResourceLayer(config)),
          ),
        ),
      );

      expect(reacquiredRows).toEqual([{ ok: 1 }]);
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  }, 60_000);

  test('unwinds a partially acquired PGLite client exactly once and maps the connect failure to BrainEngineError', async () => {
    const layers = await loadEngineLayers();
    let acquiredClients = 0;
    let releasedClients = 0;
    const partialPglite = new PGLiteEngine();
    partialPglite.connect = async () => {
      acquiredClients += 1;
      throw new Error('synthetic PGLite client failed after acquisition');
    };
    partialPglite.disconnect = async () => {
      releasedClients += 1;
    };

    const exit = await Effect.runPromise(
      Effect.exit(
        Effect.scoped(
          Effect.gen(function*() {
            yield* layers.BrainEngineResource;
          }).pipe(
            Effect.provide(
              layers.makeBrainEngineResourceLayer(
                { engine: 'pglite' as const, database_path: '/tmp/gbrain-effect-partial-pglite' },
                () => Effect.succeed(partialPglite),
              ),
            ),
          ),
        ),
      ),
    );

    expectBrainEngineFailure(exit, 'storage_acquire_failed');
    expect(acquiredClients).toBe(1);
    expect(releasedClients).toBe(1);
  });

  test('surfaces a partial PGLite cleanup failure as BrainEngineError instead of swallowing the release cause', async () => {
    const layers = await loadEngineLayers();
    let acquiredClients = 0;
    let releaseAttempts = 0;
    const partialPglite = new PGLiteEngine();
    partialPglite.connect = async () => {
      acquiredClients += 1;
      throw new Error('synthetic PGLite client failed after acquisition');
    };
    partialPglite.disconnect = async () => {
      releaseAttempts += 1;
      throw new Error('synthetic PGLite cleanup failed');
    };

    const exit = await Effect.runPromise(
      Effect.exit(
        Effect.scoped(
          Effect.gen(function*() {
            yield* layers.BrainEngineResource;
          }).pipe(
            Effect.provide(
              layers.makeBrainEngineResourceLayer(
                { engine: 'pglite' as const, database_path: '/tmp/gbrain-effect-partial-release' },
                () => Effect.succeed(partialPglite),
              ),
            ),
          ),
        ),
      ),
    );

    expectBrainEngineFailure(exit, 'storage_release_failed', 'disconnect');
    expect(acquiredClients).toBe(1);
    expect(releaseAttempts).toBe(1);
  });

  test('closes a successfully acquired PGLite resource exactly once when its Scope is closed repeatedly', async () => {
    const layers = await loadEngineLayers();
    let connects = 0;
    let disconnects = 0;
    const pglite = new PGLiteEngine();
    pglite.connect = async () => {
      connects += 1;
    };
    pglite.disconnect = async () => {
      disconnects += 1;
    };
    const scope = await Effect.runPromise(Scope.make());

    try {
      const context = await Effect.runPromise(
        Layer.buildWithScope(
          layers.makeBrainEngineResourceLayer(
            { engine: 'pglite' as const, database_path: '/tmp/gbrain-effect-owned-pglite' },
            () => Effect.succeed(pglite),
          ),
          scope,
        ),
      );

      expect(Context.get(context, layers.BrainEngineResource).engine).toBe(pglite);
      expect(connects).toBe(1);

      await Effect.runPromise(Scope.close(scope, Exit.void));
      await Effect.runPromise(Scope.close(scope, Exit.void));

      expect(disconnects).toBe(1);
    } finally {
      await Effect.runPromise(Scope.close(scope, Exit.void));
    }
  });

  test('runs the real Postgres borrower ownership path without closing the scoped owner manager or pool', async () => {
    const layers = await loadEngineLayers();
    const config = {
      engine: 'postgres' as const,
      database_url: 'postgres://not-used.example/gbrain',
    };
    let ownerManagerCloses = 0;
    let borrowerManagerCloses = 0;
    let poolCloses = 0;
    const sharedPool = {
      async end(_options?: { timeout?: number }): Promise<void> {
        poolCloses += 1;
      },
    };
    const ownerManager = new ConnectionManager({
      url: config.database_url,
      readPoolOwnedExternally: true,
    });
    const borrowerManager = new ConnectionManager({
      url: config.database_url,
      readPoolOwnedExternally: true,
    });
    Reflect.set(ownerManager, '_readPool', sharedPool);
    Reflect.set(borrowerManager, '_readPool', sharedPool);

    const disconnectOwnerManager = ownerManager.disconnect.bind(ownerManager);
    ownerManager.disconnect = async () => {
      ownerManagerCloses += 1;
      await disconnectOwnerManager();
    };
    const disconnectBorrowerManager = borrowerManager.disconnect.bind(borrowerManager);
    borrowerManager.disconnect = async () => {
      borrowerManagerCloses += 1;
      await disconnectBorrowerManager();
    };

    const owner = new PostgresEngine();
    owner.connect = async () => {
      Reflect.set(owner, '_connectionStyle', 'instance');
      Reflect.set(owner, '_sql', sharedPool);
      owner.connectionManager = ownerManager;
    };
    const borrower = new PostgresEngine();
    borrower.connect = async () => {
      Reflect.set(borrower, '_connectionStyle', 'module');
      Reflect.set(borrower, '_ownsModuleSingleton', false);
      borrower.connectionManager = borrowerManager;
    };
    const ownerScope = await Effect.runPromise(Scope.make());
    const borrowerScope = await Effect.runPromise(Scope.make());

    try {
      const ownerContext = await Effect.runPromise(
        Layer.buildWithScope(
          layers.makeBrainEngineResourceLayer(config, () => Effect.succeed(owner)),
          ownerScope,
        ),
      );
      const borrowerContext = await Effect.runPromise(
        Layer.buildWithScope(
          layers.makeBrainEngineResourceLayer(config, () => Effect.succeed(borrower)),
          borrowerScope,
        ),
      );

      expect(Context.get(ownerContext, layers.BrainEngineResource).engine).toBe(owner);
      expect(Context.get(borrowerContext, layers.BrainEngineResource).engine).toBe(borrower);

      await Effect.runPromise(Scope.close(borrowerScope, Exit.void));

      expect(borrowerManagerCloses).toBe(1);
      expect(ownerManagerCloses).toBe(0);
      expect(poolCloses).toBe(0);

      await Effect.runPromise(Scope.close(ownerScope, Exit.void));
      await Effect.runPromise(Scope.close(ownerScope, Exit.void));

      expect(ownerManagerCloses).toBe(1);
      expect(poolCloses).toBe(1);
    } finally {
      await Effect.runPromise(Scope.close(borrowerScope, Exit.void));
      await Effect.runPromise(Scope.close(ownerScope, Exit.void));
    }
  });

  test('interrupting a scoped resource user releases the acquired engine without a timer race', async () => {
    const layers = await loadEngineLayers();
    let connects = 0;
    let disconnects = 0;
    const engine = new PGLiteEngine();
    engine.connect = async () => {
      connects += 1;
    };
    engine.disconnect = async () => {
      disconnects += 1;
    };

    await Effect.runPromise(
      Effect.gen(function*() {
        const enteredUse = yield* Deferred.make<void>();
        const keepUsingResource = yield* Deferred.make<void>();
        const fiber = yield* Effect.forkChild(
          Effect.scoped(
            Effect.gen(function*() {
              yield* layers.BrainEngineResource;
              yield* Deferred.succeed(enteredUse, undefined);
              yield* Deferred.await(keepUsingResource);
            }).pipe(
              Effect.provide(
                layers.makeBrainEngineResourceLayer(
                  { engine: 'pglite' as const, database_path: '/tmp/gbrain-effect-interrupt' },
                  () => Effect.succeed(engine),
                ),
              ),
            ),
          ),
        );

        yield* Deferred.await(enteredUse);
        yield* Fiber.interrupt(fiber);
      }),
    );

    expect(connects).toBe(1);
    expect(disconnects).toBe(1);
  });
});
