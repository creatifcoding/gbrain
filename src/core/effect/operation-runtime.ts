import { Effect, Layer } from 'effect';

import { makeBudgetTrackerLayer } from '../budget/budget-tracker.ts';
import { buildGatewayConfig } from '../ai/build-gateway-config.ts';
import { makeAiGatewayLiveLayer } from '../ai/provider-adapter-live.ts';
import type { BrainEngine } from '../engine.ts';
import { makeGbrainImportLayerFromEngine } from '../import-file.ts';
import { makeMinionQueueLayer } from '../minions/effect-services.ts';
import type {
  Operation,
  OperationContext,
  OperationServices,
} from '../operations.ts';
import { makeBrainProductionMigrationsLayer } from './production-migrations.ts';
import { BrainEngineResource } from './services.ts';
import {
  makeBrainReservedSessionLayer,
  makeBrainSqlLayer,
  makeBrainTransactorLayer,
} from './sql.ts';
import { makeBrainStoreLayer } from './store.ts';

/**
 * Builds the stable Effect capability graph shared by operation handlers.
 * The caller retains engine lifecycle ownership; every domain capability is
 * still supplied through Layer rather than a hand-built Context.
 */
export function makeOperationServicesLayer(
  engine: BrainEngine,
): Layer.Layer<OperationServices> {
  const engineResource = Layer.succeed(BrainEngineResource, { engine });
  const storage = Layer.mergeAll(
    makeBrainStoreLayer(),
    makeBrainSqlLayer(),
    makeBrainTransactorLayer(),
    makeBrainReservedSessionLayer(),
  ).pipe(Layer.provide(engineResource));
  const migrations = makeBrainProductionMigrationsLayer().pipe(
    Layer.provide(Layer.mergeAll(engineResource, storage)),
  );

  return Layer.mergeAll(
    engineResource,
    storage,
    makeGbrainImportLayerFromEngine(engine),
    makeMinionQueueLayer(engine),
    migrations,
  );
}

const layersByEngine = new WeakMap<
  BrainEngine,
  Layer.Layer<OperationServices>
>();

/** Returns the stable operation capability layer associated with an engine. */
export function operationServicesLayerFor(
  engine: BrainEngine,
): Layer.Layer<OperationServices> {
  const existing = layersByEngine.get(engine);
  if (existing !== undefined) return existing;

  const layer = makeOperationServicesLayer(engine);
  layersByEngine.set(engine, layer);
  return layer;
}

/**
 * Invokes one Effect-native operation handler exactly once, supplying the
 * context-configured AI layer only to operations that declare it.
 *
 * The operation remains inside the caller's Effect runtime so interruption and
 * failure cause propagate through every transport. Executables decide when to
 * translate the returned Effect to a Promise.
 */
export const runHandler = Effect.fn('OperationRuntime.runHandler')(
  (
    operation: Operation,
    originalContext: OperationContext,
    params: Record<string, unknown>,
  ) => {
    const result = operation.handler(originalContext, params);
    return result.pipe(
      Effect.provide(
        makeAiGatewayLiveLayer(buildGatewayConfig(originalContext.config)).pipe(
          Layer.provideMerge(
            makeBudgetTrackerLayer({
              label: `operation.${operation.name}`,
              maxCostUsd: typeof params.max_usd === 'number' ? params.max_usd : undefined,
            }),
          ),
        ),
      ),
    );
  },
);
