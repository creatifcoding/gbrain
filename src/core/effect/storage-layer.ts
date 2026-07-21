import { Layer } from 'effect';

import type { BrainEngine } from '../engine.ts';
import type { EngineConfig } from '../types.ts';
import { makeBrainEngineResourceLayer } from './engine-layers.ts';
import { BrainEngineResource } from './services.ts';
import { makeBrainStorageSqlLayer } from './sql.ts';
import { makeBrainStoreLayer } from './store.ts';
import { makeBrainLiveQueryLayer } from './live-query.ts';

/**
 * Adapts one already-owned database driver to the Effect storage contract.
 *
 * This function is for foreign adapter packages that already own driver
 * lifecycle. Domain packages should use {@link makeBrainStorageLayer} so the
 * layer owns acquisition and release as well as every exposed operation.
 */
export function makeBrainStorageLayerFromEngine(engine: BrainEngine) {
  const resource = Layer.succeed(BrainEngineResource, { engine });

  return Layer.mergeAll(
    makeBrainStoreLayer(),
    makeBrainLiveQueryLayer(),
    makeBrainStorageSqlLayer(),
  ).pipe(Layer.provide(resource));
}


/**
 * Canonical storage layer for reusable package code.
 *
 * The internal Promise-shaped database driver is acquired and released inside
 * the layer. Consumers receive only Effect-native domain, SQL, transaction,
 * and reserved-session services.
 */
export function makeBrainStorageLayer(config: EngineConfig) {
  const resource = makeBrainEngineResourceLayer(config);

  return Layer.mergeAll(
    makeBrainStoreLayer(),
    makeBrainLiveQueryLayer(),
    makeBrainStorageSqlLayer(),
  ).pipe(Layer.provide(resource));
}
