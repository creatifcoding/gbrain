import { Effect, Layer } from 'effect';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';


import type { BrainEngine } from '../engine.ts';
import { createEngineEffect } from '../engine-factory.ts'
import type { EngineConfig } from '../types.ts';
import { BrainEngineError } from './errors.ts';
import { BrainEngineResource } from './services.ts';

export { BrainEngineResource } from './services.ts';

export type BrainEngineFactory = (
  config: EngineConfig,
) => Effect.Effect<BrainEngine, unknown>;

type BrainEngineOperation = 'createEngine' | 'connect' | 'disconnect';

function isPgliteLockContention(config: EngineConfig, error: unknown): boolean {
  if (config.engine !== 'pglite') return false;

  const message = error instanceof Error ? error.message : String(error);
  return /could not acquire pglite lock|timed out waiting for pglite lock|another gbrain process is using the database/i.test(
    message,
  );
}

function hasLivePgliteLock(config: EngineConfig): boolean {
  if (config.engine !== 'pglite' || !config.database_path) return false;

  try {
    const lock: unknown = JSON.parse(
      readFileSync(join(config.database_path, '.gbrain-lock', 'lock'), 'utf8'),
    );
    if (
      typeof lock !== 'object' ||
      lock === null ||
      !('pid' in lock) ||
      typeof lock.pid !== 'number'
    ) {
      return false;
    }
    try {
      process.kill(lock.pid, 0);
      return true;
    } catch (error) {
      return (
        error instanceof Error &&
        'code' in error &&
        error.code === 'EPERM'
      );
    }
  } catch {
    return false;
  }
}


function acquisitionError(
  config: EngineConfig,
  operation: BrainEngineOperation,
  error: unknown,
): BrainEngineError {
  const locked = isPgliteLockContention(config, error);
  return new BrainEngineError({
    reason: locked ? 'storage_lock_unavailable' : 'storage_acquire_failed',
    operation,
    retryable: locked,
  });
}

function releaseError(): BrainEngineError {
  return new BrainEngineError({
    reason: 'storage_release_failed',
    operation: 'disconnect',
    retryable: false,
  });
}

function disconnect(engine: BrainEngine) {
  return Effect.tryPromise({
    try: () => engine.disconnect(),
    catch: () => releaseError(),
  });
}

function acquireEngine(
  config: EngineConfig,
  factory: BrainEngineFactory,
) {
  return Effect.gen(function*() {
    if (hasLivePgliteLock(config)) {
      return yield* Effect.fail(
        new BrainEngineError({
          reason: 'storage_lock_unavailable',
          operation: 'connect',
          retryable: true,
        }),
      );
    }

    const engine = yield* factory(config).pipe(
      Effect.mapError((error) => acquisitionError(config, 'createEngine', error)),
    );

    yield* Effect.tryPromise({
      try: () => engine.connect(config),
      catch: (error) => acquisitionError(config, 'connect', error),
    }).pipe(
      Effect.catch((error) =>
        disconnect(engine).pipe(Effect.andThen(Effect.fail(error))),
      ),
    );

    return engine;
  });
}

export function makeBrainEngineResourceLayer(
  config: EngineConfig,
  factory: BrainEngineFactory = createEngineEffect,
) {
  return Layer.effect(
    BrainEngineResource,
    Effect.acquireRelease(
      acquireEngine(config, factory),
      (engine) =>
        disconnect(engine).pipe(
          Effect.catch((error) => Effect.die(error)),
        ),
    ).pipe(Effect.map((engine) => ({ engine }))),
  );
}
