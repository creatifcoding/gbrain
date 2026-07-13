import { Effect, Layer, ManagedRuntime } from 'effect';

import type { BrainEngine } from '../engine.ts';
import { BrainEngineResource } from './services.ts';

export interface ManagedServeRuntime {
  readonly engine: Effect.Effect<BrainEngine, never, BrainEngineResource>;
  readonly close: Effect.Effect<void>;
  readonly runPromise: <A, E>(effect: Effect.Effect<A, E, BrainEngineResource>) => Promise<A>;
}

/**
 * One scoped owner for a stdio serve engine. The CLI creates this once after
 * connecting, and commands/serve invokes `close` from every termination path.
 * The only Promise bridge is the foreign BrainEngine disconnect finalizer.
 */
export function makeManagedServeRuntime(engine: BrainEngine): ManagedServeRuntime {
  const layer = Layer.effect(
    BrainEngineResource,
    Effect.acquireRelease(
      Effect.succeed({ engine }),
      () => Effect.tryPromise({
        try: () => engine.disconnect(),
        catch: () => undefined,
      }).pipe(Effect.catch(() => Effect.void)),
    ),
  );
  const runtime = ManagedRuntime.make(layer);

  return {
    engine: Effect.map(BrainEngineResource, ({ engine: acquired }) => acquired),
    close: runtime.disposeEffect,
    runPromise: runtime.runPromise,
  };
}
