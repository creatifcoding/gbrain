import { describe, test, expect } from 'bun:test';
import { Effect } from 'effect';
import {

  createEngineEffect,
  EngineFactoryFailure,
} from '../src/core/engine-factory.ts';
import type { EngineConfig } from '../src/core/types.ts';

describe('createEngineEffect', () => {
  test('returns PGLiteEngine for pglite', async () => {
    const engine = await Effect.runPromise(createEngineEffect({ engine: 'pglite' }));
    expect(engine.constructor.name).toBe('PGLiteEngine');
  });

  test('returns PostgresEngine for postgres', async () => {
    const engine = await Effect.runPromise(createEngineEffect({ engine: 'postgres' }));
    expect(engine.constructor.name).toBe('PostgresEngine');
  });

  test('defaults to PostgresEngine when engine is undefined', async () => {
    const engine = await Effect.runPromise(createEngineEffect({}));
    expect(engine.constructor.name).toBe('PostgresEngine');
  });

  test('fails with a typed error for unsupported engine names', async () => {
    // The factory is the untrusted-config boundary; this models an older
    // persisted config without weakening the production EngineConfig union.
    const unsupportedConfig = { engine: 'mysql' } as unknown as EngineConfig;
    await expect(
      Effect.runPromise(createEngineEffect(unsupportedConfig)),
    ).rejects.toBeInstanceOf(EngineFactoryFailure);
  });

  test('exposes unsupported engine selection as a typed Effect failure', async () => {
    // The factory is the untrusted-config boundary; this models an older
    // persisted config without weakening the production EngineConfig union.
    const unsupportedConfig = { engine: 'mysql' } as unknown as EngineConfig;
    await expect(
      Effect.runPromise(createEngineEffect(unsupportedConfig)),
    ).rejects.toBeInstanceOf(EngineFactoryFailure);
  });
});
