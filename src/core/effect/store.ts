import { Effect, Layer } from 'effect';

import type { BrainEngine } from '../engine.ts';
import { BrainEngineError } from './errors.ts';
import {
  BrainEngineResource,
  BrainStore,
  type BrainStoreService,
} from './services.ts';

const excludedEngineKeys: Readonly<Record<string, true>> = {
  connect: true,
  disconnect: true,
  reconnect: true,
  initSchema: true,
  runMigration: true,
  transaction: true,
  withReservedConnection: true,
  executeRaw: true,
  executeRawDirect: true,
  getLiveQueryEngine: true,
  findDuplicatePage: true,
};

/**
 * Adapts the engine's Promise-shaped domain methods to typed Effects. Wrappers
 * are created only for callable, non-capability keys and then held stable per
 * store so repeated property reads do not allocate or change identity.
 */
export function makeBrainStore(engine: BrainEngine): BrainStoreService {
  const methods = new Map<
    string,
    (...args: ReadonlyArray<unknown>) => Effect.Effect<unknown, BrainEngineError>
  >();

  return new Proxy(Object.create(null), {
    get(_target, property) {
      if (property === 'kind') return engine.kind;
      if (
        typeof property !== 'string' ||
        excludedEngineKeys[property] === true ||
        property in Object.prototype
      ) {
        return undefined;
      }

      const existing = methods.get(property);
      if (existing !== undefined) return existing;

      const candidate = Reflect.get(engine, property);
      if (typeof candidate !== 'function') return undefined;

      const method = (...args: ReadonlyArray<unknown>) =>
        Effect.tryPromise({
          try: () => {
            const current = Reflect.get(engine, property);
            return typeof current === 'function'
              ? Promise.resolve(Reflect.apply(current, engine, args))
              : Promise.reject();
          },
          catch: () =>
            new BrainEngineError({
              reason: 'domain_method_failed',
              operation: property,
              retryable: false,
            }),
        });
      methods.set(property, method);
      return method;
    },
  }) as BrainStoreService;
}

export function makeBrainStoreLayer() {
  return Layer.effect(
    BrainStore,
    Effect.map(BrainEngineResource, ({ engine }) => makeBrainStore(engine)),
  );
}
