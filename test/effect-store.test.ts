import { describe, expect, test } from 'bun:test';
import { Cause, Effect, Layer } from 'effect';
import type { Effect as EffectType, Exit as EffectExit } from 'effect';
import type { BrainStoreService } from '../src/core/effect/services.ts';

import { expectExitFailure } from './helpers/effect.ts';

const typecheckStoreExcludesRunMigration = (store: BrainStoreService) => {
  // @ts-expect-error BrainStore must not expose the BrainMigrations authority.
  return store.runMigration;
};
void typecheckStoreExcludesRunMigration;

/**
 * Runtime imports keep this test well-typed while the G4.1 adapter is absent.
 * The tests exercise only the public Effect service/layer behavior.
 */
const STORE_MODULE_PATH = '../src/core/effect/store.ts';
const SERVICES_MODULE_PATH = '../src/core/effect/services.ts';

interface StoreModules {
  readonly store: {
    readonly makeBrainStore: (engine: unknown) => {
      readonly kind: 'pglite' | 'postgres';
      readonly getPage: (slug: string, options?: unknown) => EffectType.Effect<unknown, unknown, never>;
      readonly putPage: (slug: string, page: unknown, options?: unknown) => EffectType.Effect<unknown, unknown, never>;
      readonly deletePages: (
        slugs: ReadonlyArray<string>,
        options: { readonly sourceId: string },
      ) => EffectType.Effect<ReadonlyArray<string>, unknown, never>;
    };
    readonly makeBrainStoreLayer: () => Layer.Layer<never, never, never>;
  };
  readonly services: {
    readonly BrainEngineResource: never;
    readonly BrainStore: EffectType.Effect<{
      readonly kind: 'pglite' | 'postgres';
      readonly getPage: (slug: string, options?: unknown) => EffectType.Effect<unknown, unknown, never>;
      readonly putPage: (slug: string, page: unknown, options?: unknown) => EffectType.Effect<unknown, unknown, never>;
    }, never, never>;
  };
}

async function loadStoreModules(): Promise<StoreModules> {
  const [store, services] = await Promise.all([
    import(STORE_MODULE_PATH),
    import(SERVICES_MODULE_PATH),
  ]);

  return { store, services } as unknown as StoreModules;
}

function expectDomainMethodFailure(
  exit: EffectExit.Exit<unknown, unknown>,
  operation: string,
  rawMessage: string,
): void {
  const cause = expectExitFailure(exit);
  const failure = cause.reasons.find(Cause.isFailReason);

  expect(failure).toBeDefined();
  if (!failure || !Cause.isFailReason(failure)) {
    throw new Error('Expected a typed BrainEngineError failure');
  }

  const error = failure.error as Record<string, unknown>;
  expect(error).toMatchObject({
    _tag: 'BrainEngineError',
    reason: 'domain_method_failed',
    operation,
  });
  expect(JSON.stringify(error)).not.toContain(rawMessage);
  expect(String(error)).not.toContain(rawMessage);
  expect(error).not.toHaveProperty('cause');
  expect(cause.reasons.some(Cause.isDieReason)).toBe(false);
}

describe('BrainStore mapped domain service — G4.1', () => {
  test('preserves kind parity and forwards selected domain calls with stable memoized wrappers', async () => {
    const modules = await loadStoreModules();

    for (const kind of ['pglite', 'postgres'] as const) {
      const calls: Array<{
        readonly method: string;
        readonly args: ReadonlyArray<unknown>;
      }> = [];
      const page = { slug: `pages/${kind}`, title: `${kind} page` };
      const engine = {
        kind,
        async getPage(slug: string, options?: unknown) {
          calls.push({ method: 'getPage', args: [slug, options] });
          return page;
        },
        async putPage(slug: string, input: unknown, options?: unknown) {
          calls.push({ method: 'putPage', args: [slug, input, options] });
          return page;
        },
      };

      const direct = modules.store.makeBrainStore(engine);
      expect(direct.kind).toBe(kind);
      expect(direct.getPage).toBe(direct.getPage);
      expect(direct.putPage).toBe(direct.putPage);

      const layer = modules.store.makeBrainStoreLayer().pipe(
        Layer.provide(Layer.succeed(modules.services.BrainEngineResource)({ engine })),
      );
      const result = await Effect.runPromise(
        Effect.gen(function*() {
          const first = yield* modules.services.BrainStore;
          const second = yield* modules.services.BrainStore;
          const found = yield* first.getPage(`pages/${kind}`, { sourceId: 'default' });
          const written = yield* second.putPage(
            `pages/${kind}`,
            { title: `${kind} page` },
            { sourceId: 'default' },
          );
          return {
            kind: first.kind,
            sameService: first === second,
            sameGetPage: first.getPage === second.getPage,
            found,
            written,
          };
        }).pipe(
          Effect.provide(layer),
        ) as EffectType.Effect<unknown, unknown, never>,
      );

      expect(result).toEqual({
        kind,
        sameService: true,
        sameGetPage: true,
        found: page,
        written: page,
      });
      expect(calls).toEqual([
        {
          method: 'getPage',
          args: [`pages/${kind}`, { sourceId: 'default' }],
        },
        {
          method: 'putPage',
          args: [`pages/${kind}`, { title: `${kind} page` }, { sourceId: 'default' }],
        },
      ]);
    }
  });

  test('exposes domain methods added to BrainEngine without a second hand-maintained allow-list', async () => {
    const modules = await loadStoreModules();
    const calls: Array<ReadonlyArray<unknown>> = [];
    const engine = {
      kind: 'pglite' as const,
      async deletePages(slugs: ReadonlyArray<string>, options: { readonly sourceId: string }) {
        calls.push([slugs, options]);
        return [...slugs];
      },
    };

    const store = modules.store.makeBrainStore(engine);
    const deleted = await Effect.runPromise(
      store.deletePages(['pages/one', 'pages/two'], { sourceId: 'default' }),
    );

    expect(deleted).toEqual(['pages/one', 'pages/two']);
    expect(calls).toEqual([
      [['pages/one', 'pages/two'], { sourceId: 'default' }],
    ]);
  });

  test('closes a rejected domain call to domain_method_failed without raw error details', async () => {
    const modules = await loadStoreModules();
    const rawMessage = 'database credential leaked through the domain adapter';
    const engine = {
      kind: 'pglite' as const,
      async getPage() {
        throw new Error(rawMessage);
      },
    };
    const layer = modules.store.makeBrainStoreLayer().pipe(
      Layer.provide(Layer.succeed(modules.services.BrainEngineResource)({ engine })),
    );

    const exit = await Effect.runPromiseExit(
      Effect.gen(function*() {
        const store = yield* modules.services.BrainStore;
        return yield* store.getPage('private/page');
      }).pipe(
        Effect.provide(layer),
      ) as EffectType.Effect<unknown, unknown, never>,
    );

    expectDomainMethodFailure(exit, 'getPage', rawMessage);
  });

  test('excludes lifecycle, raw SQL, transaction, reserved-session, and live-query capabilities from the domain service', async () => {
    const modules = await loadStoreModules();
    const engine = {
      kind: 'pglite' as const,
      async getPage() {
        return null;
      },
      async connect() {},
      async disconnect() {},
      async reconnect() {},
      async initSchema() {},
      async executeRaw() {
        return [];
      },
      async executeRawDirect() {
        return [];
      },
      async transaction(callback: (scopedEngine: unknown) => Promise<unknown>) {
        return callback(engine);
      },
      async withReservedConnection(callback: (connection: unknown) => Promise<unknown>) {
        return callback({});
      },
      getLiveQueryEngine() {
        return undefined;
      },
    };
    const store = modules.store.makeBrainStore(engine) as Record<string, unknown>;

    for (const excluded of [
      'connect',
      'disconnect',
      'reconnect',
      'initSchema',
      'executeRaw',
      'executeRawDirect',
      'transaction',
      'withReservedConnection',
      'getLiveQueryEngine',
    ]) {
      expect(store).not.toHaveProperty(excluded);
    }
  });

  test('does not synthesize runMigration or invoke the migration driver through the domain service', async () => {
    const modules = await loadStoreModules();
    let migrationCalls = 0;
    const engine = {
      kind: 'pglite' as const,
      async getPage() {
        return null;
      },
      async runMigration() {
        migrationCalls += 1;
      },
    };
    const store = modules.store.makeBrainStore(engine) as Record<string, unknown>;

    expect(store).not.toHaveProperty('runMigration');
    expect(store.runMigration).toBeUndefined();
    expect(migrationCalls).toBe(0);
  });
});
