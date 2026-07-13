import { Effect, Schema } from 'effect';

import type { EngineConfig } from './types.ts';

export class EngineFactoryFailure extends Schema.TaggedErrorClass<EngineFactoryFailure>(
  'gbrain/core/EngineFactoryFailure',
)('EngineFactoryFailure', {
  engine: Schema.String,
  reason: Schema.Literals(['dynamic_import_failed', 'unsupported_engine']),
}) {}


/**
 * Effect-native dynamic-import boundary. The constructors remain lazy so a
 * Postgres deployment never loads PGLite WASM, while callers inside an Effect
 * runtime receive a typed failure rather than a rejected Promise.
 */
export const createEngineEffect = Effect.fn('EngineFactory.create')(
  function*(config: EngineConfig) {
    const engineType = config.engine || 'postgres';

    switch (engineType) {
      case 'pglite': {
        const module = yield* Effect.tryPromise({
          try: () => import('./pglite-engine.ts'),
          catch: () => new EngineFactoryFailure({ engine: engineType, reason: 'dynamic_import_failed' }),
        });
        return new module.PGLiteEngine();
      }
      case 'postgres': {
        const module = yield* Effect.tryPromise({
          try: () => import('./postgres-engine.ts'),
          catch: () => new EngineFactoryFailure({ engine: engineType, reason: 'dynamic_import_failed' }),
        });
        return new module.PostgresEngine();
      }
      default:
        return yield* Effect.fail(new EngineFactoryFailure({ engine: engineType, reason: 'unsupported_engine' }));
    }
  },
);
