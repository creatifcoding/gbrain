import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Cause, Effect, Layer } from 'effect';
import type { Effect as EffectType, Exit as EffectExit } from 'effect';

import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { expectExitFailure } from './helpers/effect.ts';

/**
 * Runtime imports keep G4.1 tests compilable while the Effect live-query
 * adapter does not yet exist.
 */
const LIVE_QUERY_MODULE_PATH = '../src/core/effect/live-query.ts';
const SERVICES_MODULE_PATH = '../src/core/effect/services.ts';

interface LiveQuerySubscription {
  readonly initialRows: ReadonlyArray<Record<string, unknown>>;
  readonly refresh: EffectType.Effect<ReadonlyArray<Record<string, unknown>>, unknown, never>;
}

interface LiveQueryModules {
  readonly liveQuery: {
    readonly makeBrainLiveQueryLayer: () => Layer.Layer<never, never, never>;
  };
  readonly services: {
    readonly BrainEngineResource: never;
    readonly BrainLiveQuery: EffectType.Effect<{
      readonly supported: EffectType.Effect<boolean, never, never>;
      readonly subscribe: (
        statement: string,
        parameters?: ReadonlyArray<unknown>,
        onUpdate?: (rows: ReadonlyArray<Record<string, unknown>>) => void,
      ) => EffectType.Effect<LiveQuerySubscription, unknown, unknown>;
    }, never, never>;
  };
}

async function loadLiveQueryModules(): Promise<LiveQueryModules> {
  const [liveQuery, services] = await Promise.all([
    import(LIVE_QUERY_MODULE_PATH),
    import(SERVICES_MODULE_PATH),
  ]);

  return { liveQuery, services } as unknown as LiveQueryModules;
}

function expectLiveQueryFailure(
  exit: EffectExit.Exit<unknown, unknown>,
  reason: 'live_query_unsupported' | 'live_query_failed',
  operation: 'subscribe',
  rawMessage?: string,
): void {
  const cause = expectExitFailure(exit);
  const failure = cause.reasons.find(Cause.isFailReason);

  expect(failure).toBeDefined();
  if (!failure || !Cause.isFailReason(failure)) {
    throw new Error('Expected a typed BrainEngineError live-query failure');
  }

  const error = failure.error as Record<string, unknown>;
  expect(error).toMatchObject({
    _tag: 'BrainEngineError',
    reason,
    operation,
  });
  if (rawMessage !== undefined) {
    expect(JSON.stringify(error)).not.toContain(rawMessage);
    expect(String(error)).not.toContain(rawMessage);
  }
  expect(error).not.toHaveProperty('cause');
  expect(cause.reasons.some(Cause.isDieReason)).toBe(false);
}

function makeLiveLayer(modules: LiveQueryModules, engine: unknown) {
  return modules.liveQuery.makeBrainLiveQueryLayer().pipe(
    Layer.provide(Layer.succeed(modules.services.BrainEngineResource)({ engine })),
  );
}

function makePgliteLiveDriver(options: {
  readonly initialRows?: ReadonlyArray<Record<string, unknown>>;
  readonly rejection?: Error;
} = {}) {
  let unsubscribeCalls = 0;
  const driver = {
    query(
      _statement: string,
      _parameters?: ReadonlyArray<unknown>,
      _onUpdate?: (rows: ReadonlyArray<Record<string, unknown>>) => void,
    ) {
      if (options.rejection !== undefined) return Effect.fail(options.rejection);

      const initialResults = options.initialRows ?? [];
      return Effect.acquireRelease(
        Effect.succeed({
          initialResults,
          refresh: Effect.succeed(initialResults),
        }),
        () => Effect.sync(() => {
          unsubscribeCalls += 1;
        }),
      );
    },
  };
  return { driver, getUnsubscribeCalls: () => unsubscribeCalls };
}

describe('BrainLiveQuery scoped PGLite service — G4.1', () => {
  test('subscribes lazily across a real PGLite reconnect and exposes initialRows, callback updates, and refresh', async () => {
    const modules = await loadLiveQueryModules();
    const databasePath = mkdtempSync(join(tmpdir(), 'gbrain-effect-live-query-'));
    const engine = new PGLiteEngine();

    try {
      await engine.connect({ database_path: databasePath, liveQueries: true });
      await engine.initSchema();
      const layer = makeLiveLayer(modules, engine);
      const beforeReconnectDriver = engine.getLiveQueryEngine();
      if (beforeReconnectDriver === undefined) {
        throw new Error('Expected PGLite to install its live-query driver');
      }

      const slug = 'meetings/effect-live-query';
      let observed: ReadonlyArray<Record<string, unknown>> = [];
      let notifyUpdate!: () => void;
      const updateReceived = new Promise<void>((resolve) => {
        notifyUpdate = resolve;
      });
      const first = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function*() {
            const liveQuery = yield* modules.services.BrainLiveQuery;
            expect(yield* liveQuery.supported).toBe(true);
            const subscription = yield* liveQuery.subscribe(
              'SELECT slug FROM pages ORDER BY slug',
              [],
              (rows) => {
                observed = rows;
                if (rows.some((row) => row.slug === slug)) notifyUpdate();
              },
            );
            expect(subscription.initialRows).toEqual([]);
            yield* Effect.promise(() => engine.putPage(slug, {
              type: 'meeting',
              title: 'Effect live query',
              compiled_truth: 'The Effect adapter observes committed PGLite rows.',
              timeline: '',
            }, { sourceId: 'default' }));
            yield* Effect.promise(() => updateReceived);
            return yield* subscription.refresh;
          }).pipe(
            Effect.provide(layer),
          ),
        ) as EffectType.Effect<ReadonlyArray<Record<string, unknown>>, unknown, never>,
      );

      expect(observed.map((row) => row.slug)).toContain(slug);
      expect(first.map((row) => row.slug)).toContain(slug);

      await engine.reconnect();
      const afterReconnectDriver = engine.getLiveQueryEngine();
      expect(afterReconnectDriver).toBeDefined();
      expect(afterReconnectDriver).not.toBe(beforeReconnectDriver);

      const afterReconnect = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function*() {
            const liveQuery = yield* modules.services.BrainLiveQuery;
            expect(yield* liveQuery.supported).toBe(true);
            const subscription = yield* liveQuery.subscribe(
              'SELECT slug FROM pages WHERE slug = $1',
              [slug],
            );
            return subscription.initialRows;
          }).pipe(
            Effect.provide(layer),
          ),
        ) as EffectType.Effect<ReadonlyArray<Record<string, unknown>>, unknown, never>,
      );
      expect(afterReconnect.map((row) => row.slug)).toEqual([slug]);
    } finally {
      await engine.disconnect();
      rmSync(databasePath, { recursive: true, force: true });
    }
  }, 60_000);

  test('unsubscribes exactly once when a scoped PGLite subscription is finalized', async () => {
    const modules = await loadLiveQueryModules();
    const fake = makePgliteLiveDriver({ initialRows: [{ slug: 'initial' }] });
    const engine = {
      kind: 'pglite' as const,
      getLiveQueryEngine: () => fake.driver,
    };
    const layer = makeLiveLayer(modules, engine);

    const initialRows = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function*() {
          const liveQuery = yield* modules.services.BrainLiveQuery;
          const subscription = yield* liveQuery.subscribe('SELECT slug FROM pages');
          return subscription.initialRows;
        }).pipe(
          Effect.provide(layer),
        ),
      ) as EffectType.Effect<ReadonlyArray<Record<string, unknown>>, unknown, never>,
    );

    expect(initialRows).toEqual([{ slug: 'initial' }]);
    expect(fake.getUnsubscribeCalls()).toBe(1);
  });

  test('reports an engine without a PGLite live-query driver as unsupported without faking Postgres', async () => {
    const modules = await loadLiveQueryModules();
    const engine = new PGLiteEngine();
    const layer = makeLiveLayer(modules, engine);

    const exit = await Effect.runPromiseExit(
      Effect.scoped(
        Effect.gen(function*() {
          const liveQuery = yield* modules.services.BrainLiveQuery;
          expect(yield* liveQuery.supported).toBe(false);
          return yield* liveQuery.subscribe('SELECT 1');
        }).pipe(
          Effect.provide(layer),
        ),
      ) as EffectType.Effect<unknown, unknown, never>,
    );

    expectLiveQueryFailure(exit, 'live_query_unsupported', 'subscribe');
  });

  test('closes a PGLite driver rejection to live_query_failed without raw error details', async () => {
    const modules = await loadLiveQueryModules();
    const rawMessage = 'live query driver exposed a private database address';
    const fake = makePgliteLiveDriver({ rejection: new Error(rawMessage) });
    const engine = {
      kind: 'pglite' as const,
      getLiveQueryEngine: () => fake.driver,
    };
    const layer = makeLiveLayer(modules, engine);

    const exit = await Effect.runPromiseExit(
      Effect.scoped(
        Effect.gen(function*() {
          const liveQuery = yield* modules.services.BrainLiveQuery;
          return yield* liveQuery.subscribe('SELECT confidential_value');
        }).pipe(
          Effect.provide(layer),
        ),
      ) as EffectType.Effect<unknown, unknown, never>,
    );

    expectLiveQueryFailure(exit, 'live_query_failed', 'subscribe', rawMessage);
  });
});
