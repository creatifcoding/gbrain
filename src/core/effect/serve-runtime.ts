import { Effect, Layer, ManagedRuntime } from 'effect';

import { makeAiGatewayLiveLayer } from '../ai/provider-adapter-live.ts';
import type { AIGatewayConfig } from '../ai/types.ts';
import { makeBudgetTrackerLayer } from '../budget/budget-tracker.ts';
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
export function makeManagedServeRuntime(
  engine: BrainEngine,
  gatewayConfig: AIGatewayConfig,
): ManagedServeRuntime {
  const engineLayer = Layer.effect(
    BrainEngineResource,
    Effect.acquireRelease(
      Effect.succeed({ engine }),
      () => Effect.tryPromise({
        try: () => engine.disconnect(),
        catch: () => undefined,
      }).pipe(Effect.catch(() => Effect.void)),
    ),
  );
  // The serve process has one gateway lifetime. MCP tool invocations still
  // cross the SDK callback adapter, but no module-global gateway is configured
  // or reconfigured between requests.
  const budgetLayer = makeBudgetTrackerLayer({ label: 'serve' });
  const gatewayLayer = makeAiGatewayLiveLayer(gatewayConfig).pipe(
    Layer.provide(budgetLayer),
  );
  const runtime = ManagedRuntime.make(
    Layer.merge(engineLayer, gatewayLayer),
  );

  return {
    engine: Effect.map(BrainEngineResource, ({ engine: acquired }) => acquired),
    close: runtime.disposeEffect,
    runPromise: runtime.runPromise,
  };
}
