import { Effect, Layer } from 'effect';

import type { BrainEngine } from '../engine.ts';
import { BrainEngineError } from './errors.ts';
import {
  BrainEngineResource,
  BrainStore,
  storageAuthorityMethods,
  type BrainStoreMethodKey,
  type BrainStoreService,
} from './services.ts';

const storageAuthorities = new Set<string>(storageAuthorityMethods);

const domainEffect = <A>(
  operation: BrainStoreMethodKey,
  execute: () => Promise<A>,
): Effect.Effect<A, BrainEngineError> =>
  Effect.tryPromise({
    try: execute,
    catch: () =>
      new BrainEngineError({
        reason: 'domain_method_failed',
        operation,
        retryable: false,
      }),
  });

/**
 * Adapts the internal database driver to the canonical Effect domain service.
 * The driver Promise is confined to this storage boundary; consumers receive
 * only lazy Effects and cannot start work by calling a domain method.
 */
export function makeBrainStore(engine: BrainEngine): BrainStoreService {
  const cache = new Map<BrainStoreMethodKey, unknown>();
  const target = { kind: engine.kind } as BrainStoreService;

  return new Proxy(target, {
    get(service, property, receiver) {
      if (
        property === 'kind'
        || typeof property !== 'string'
        || storageAuthorities.has(property)
      ) {
        return Reflect.get(service, property, receiver);
      }

      const operation = property as BrainStoreMethodKey;
      const cached = cache.get(operation);
      if (cached !== undefined) return cached;

      const adapterMethod = Reflect.get(engine, operation);
      if (typeof adapterMethod !== 'function') return undefined;

      const effectMethod = (...arguments_: ReadonlyArray<unknown>) =>
        domainEffect(operation, () =>
          Reflect.apply(adapterMethod, engine, arguments_) as Promise<unknown>);

      cache.set(operation, effectMethod);
      return effectMethod;
    },
  });
}

export function makeBrainStoreLayer() {
  return Layer.effect(
    BrainStore,
    Effect.map(BrainEngineResource, ({ engine }) => makeBrainStore(engine)),
  );
}
