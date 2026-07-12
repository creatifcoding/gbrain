import { describe, expect, test } from 'bun:test';
import { Cause, Effect, Layer } from 'effect';
import type { Effect as EffectType, Exit as EffectExit } from 'effect';

import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import {
  LATEST_VERSION,
  MIGRATIONS,
} from '../src/core/migrate.ts';
import { expectExitFailure } from './helpers/effect.ts';

/**
 * This runtime-selected module contract keeps the production-registry test
 * compilable while the Effect-facing production registry is intentionally
 * absent during red TDD.
 */
const PRODUCTION_MIGRATIONS_EFFECT_MODULE_PATH = '../src/core/effect/production-migrations.ts';
const SQL_EFFECT_MODULE_PATH = '../src/core/effect/sql.ts';
const SERVICES_MODULE_PATH = '../src/core/effect/services.ts';
const EFFECT_INDEX_MODULE_PATH = '../src/core/effect/index.ts';

interface ProductionMigrationStep {
  readonly version: number;
  readonly name: string;
  readonly sql: string;
  readonly sqlFor?: {
    readonly postgres?: string;
    readonly pglite?: string;
  };
  readonly transaction?: boolean;
  readonly idempotent?: boolean;
  readonly handler?: (engine: unknown) => EffectType.Effect<void, unknown, unknown>;
  readonly verify?: (engine: unknown) => EffectType.Effect<boolean, unknown, unknown>;
}

interface ProductionBrainMigrations {
  readonly hasPending: () => EffectType.Effect<boolean, unknown, unknown>;
  readonly runPending: () => EffectType.Effect<unknown, unknown, unknown>;
}

interface ProductionMigrationModules {
  readonly migrations: {
    readonly brainProductionMigrationPlan: ReadonlyArray<ProductionMigrationStep>;
    readonly makeBrainProductionMigrationsLayer: () => Layer.Layer<never, never, never>;
  };
  readonly sql: {
    readonly makeBrainStorageSqlLayer: () => Layer.Layer<never, never, never>;
  };
  readonly services: {
    readonly BrainEngineResource: never;
    readonly BrainMigrations: EffectType.Effect<ProductionBrainMigrations, never, never>;
  };
  readonly foundation: {
    readonly brainProductionMigrationPlan: unknown;
    readonly makeBrainProductionMigrationsLayer: unknown;
  };
}

async function loadProductionMigrationModules(): Promise<ProductionMigrationModules> {
  const [migrations, sql, services, foundation] = await Promise.all([
    import(PRODUCTION_MIGRATIONS_EFFECT_MODULE_PATH),
    import(SQL_EFFECT_MODULE_PATH),
    import(SERVICES_MODULE_PATH),
    import(EFFECT_INDEX_MODULE_PATH),
  ]);

  return { migrations, sql, services, foundation } as unknown as ProductionMigrationModules;
}

function expectMigrationFailure(
  exit: EffectExit.Exit<unknown, unknown>,
  reason: 'migration_failed',
  rawMessage: string,
): void {
  const cause = expectExitFailure(exit);
  const failure = cause.reasons.find(Cause.isFailReason);

  expect(failure).toBeDefined();
  if (!failure || !Cause.isFailReason(failure)) {
    throw new Error('Expected a typed BrainEngineError migration failure');
  }

  const error = failure.error as Record<string, unknown>;
  expect(error).toMatchObject({
    _tag: 'BrainEngineError',
    reason,
    operation: 'runPending',
  });
  expect(JSON.stringify(error)).not.toContain(rawMessage);
  expect(String(error)).not.toContain(rawMessage);
  expect(error).not.toHaveProperty('cause');
  expect(cause.reasons.some(Cause.isDieReason)).toBe(false);
}

function makeFakeMigrationEngine(options: {
  readonly version: string;
  readonly runMigration?: (version: number, sql: string) => Promise<void>;
}): {
  readonly engine: {
    readonly kind: 'pglite';
    readonly getConfig: (key: string) => Promise<string | null>;
    readonly setConfig: (key: string, value: string) => Promise<void>;
    readonly executeRaw: () => Promise<ReadonlyArray<Record<string, unknown>>>;
    readonly executeRawDirect: () => Promise<ReadonlyArray<Record<string, unknown>>>;
    readonly runMigration: (version: number, sql: string) => Promise<void>;
    readonly transaction: (
      callback: (scopedEngine: unknown) => Promise<unknown>,
      options?: { readonly signal?: AbortSignal },
    ) => Promise<unknown>;
    readonly withReservedConnection: (
      callback: (connection: unknown) => Promise<unknown>,
    ) => Promise<unknown>;
    listPages: () => Promise<ReadonlyArray<unknown>>;
  };
  readonly configWrites: ReadonlyArray<string>;
} {
  const config = new Map<string, string>([['version', options.version]]);
  const writes: string[] = [];
  const runMigration = options.runMigration ?? (async () => undefined);
  const transactionEngine = {
    kind: 'pglite' as const,
    async runMigration(version: number, sql: string) {
      await runMigration(version, sql);
    },
    async executeRaw() {
      return [] as ReadonlyArray<Record<string, unknown>>;
    },
    async executeRawDirect() {
      return [] as ReadonlyArray<Record<string, unknown>>;
    },
  };
  const reservedConnection = {
    async executeRaw() {
      return [] as ReadonlyArray<Record<string, unknown>>;
    },
  };
  const engine = {
    kind: 'pglite' as const,
    async getConfig(key: string) {
      return config.get(key) ?? null;
    },
    async setConfig(key: string, value: string) {
      config.set(key, value);
      writes.push(`${key}:${value}`);
    },
    async executeRaw() {
      return [] as ReadonlyArray<Record<string, unknown>>;
    },
    async executeRawDirect() {
      return [] as ReadonlyArray<Record<string, unknown>>;
    },
    async runMigration(version: number, sql: string) {
      await runMigration(version, sql);
    },
    async transaction(
      callback: (scopedEngine: unknown) => Promise<unknown>,
      transactionOptions?: { readonly signal?: AbortSignal },
    ) {
      void transactionOptions;
      return callback(transactionEngine);
    },
    async withReservedConnection(callback: (connection: unknown) => Promise<unknown>) {
      return callback(reservedConnection);
    },
    async listPages() {
      return [] as ReadonlyArray<unknown>;
    },
  };

  return { engine, configWrites: writes };
}

function makeProductionLayer(
  modules: ProductionMigrationModules,
  engine: unknown,
): Layer.Layer<never, never, never> {
  const resourceLayer = Layer.succeed(modules.services.BrainEngineResource)({ engine });
  const storageLayer = modules.sql.makeBrainStorageSqlLayer().pipe(
    Layer.provide(resourceLayer),
  );

  return modules.migrations.makeBrainProductionMigrationsLayer().pipe(
    Layer.provide(Layer.mergeAll(resourceLayer, storageLayer)),
  );
}

function productionProgram(
  modules: ProductionMigrationModules,
  layer: Layer.Layer<never, never, never>,
  method: 'hasPending' | 'runPending',
): Promise<unknown> {
  return Effect.runPromise(
    Effect.gen(function*() {
      const migrations = yield* modules.services.BrainMigrations;
      return yield* migrations[method]();
    }).pipe(
      Effect.provide(layer),
    ) as EffectType.Effect<unknown, unknown, never>,
  );
}

describe('Effect production migrations — registry parity', () => {
  test('derives a nonempty, ordered Effect-native production plan from every legacy migration and re-exports it', async () => {
    const modules = await loadProductionMigrationModules();
    const legacy = [...MIGRATIONS].sort((left, right) => left.version - right.version);
    const plan = [...modules.migrations.brainProductionMigrationPlan]
      .sort((left, right) => left.version - right.version);

    expect(modules.foundation.brainProductionMigrationPlan).toBe(
      modules.migrations.brainProductionMigrationPlan,
    );
    expect(modules.foundation.makeBrainProductionMigrationsLayer).toBe(
      modules.migrations.makeBrainProductionMigrationsLayer,
    );
    expect(plan.length).toBeGreaterThan(0);
    expect(plan.length).toBe(legacy.length);

    let effectHookCount = 0;
    for (const [index, legacyMigration] of legacy.entries()) {
      const step = plan[index];
      if (step === undefined) throw new Error('Missing production migration step');

      expect(step.version).toBe(legacyMigration.version);
      expect(step.name).toBe(legacyMigration.name);
      expect(step.sql).toBe(legacyMigration.sql);
      expect(step.sqlFor ?? {}).toEqual(legacyMigration.sqlFor ?? {});
      expect(step.transaction).toBe(legacyMigration.transaction);
      expect(step.idempotent).toBe(legacyMigration.idempotent);
      expect(step.handler === undefined).toBe(legacyMigration.handler === undefined);
      expect(step.verify === undefined).toBe(legacyMigration.verify === undefined);

      if (step.handler !== undefined) {
        expect(step.handler).not.toBe(legacyMigration.handler);
        expect(Effect.isEffect(step.handler({ kind: 'pglite' }))).toBe(true);
        effectHookCount += 1;
      }
      if (step.verify !== undefined) {
        expect(step.verify).not.toBe(legacyMigration.verify);
        expect(Effect.isEffect(step.verify({ kind: 'pglite' }))).toBe(true);
        effectHookCount += 1;
      }
    }

    const latest = plan.reduce((maximum, step) => Math.max(maximum, step.version), 0);
    expect(latest).toBe(LATEST_VERSION);
    expect(effectHookCount).toBeGreaterThan(0);
  });

  test('runs only the final production migration after a real initialized PGLite is rolled back one version, then no-ops', async () => {
    const modules = await loadProductionMigrationModules();
    const engine = new PGLiteEngine();
    await engine.connect({});

    try {
      await engine.initSchema();
      await engine.setConfig('version', String(LATEST_VERSION - 1));
      const layer = makeProductionLayer(modules, engine);

      expect(await productionProgram(modules, layer, 'hasPending')).toBe(true);
      expect(await productionProgram(modules, layer, 'runPending')).toEqual({
        applied: 1,
        current: LATEST_VERSION,
      });
      expect(await engine.getConfig('version')).toBe(String(LATEST_VERSION));
      expect(await productionProgram(modules, layer, 'runPending')).toEqual({
        applied: 0,
        current: LATEST_VERSION,
      });
      expect(await productionProgram(modules, layer, 'hasPending')).toBe(false);
    } finally {
      await engine.disconnect();
    }
  }, 60_000);

  test('closes a failing production handler to migration_failed without raw handler details', async () => {
    const modules = await loadProductionMigrationModules();
    const secret = 'production handler secret stack trace';
    const fixture = makeFakeMigrationEngine({ version: '1' });
    fixture.engine.listPages = async () => {
      throw new Error(secret);
    };
    const layer = makeProductionLayer(modules, fixture.engine);
    const exit = await Effect.runPromiseExit(
      Effect.gen(function*() {
        const migrations = yield* modules.services.BrainMigrations;
        return yield* migrations.runPending();
      }).pipe(
        Effect.provide(layer),
      ) as EffectType.Effect<unknown, unknown, never>,
    );

    expectMigrationFailure(exit, 'migration_failed', secret);
    expect(fixture.configWrites).toEqual([]);
  });

  test('closes a failing final production DDL migration to migration_failed without raw database details', async () => {
    const modules = await loadProductionMigrationModules();
    const secret = 'production ddl private constraint details';
    const fixture = makeFakeMigrationEngine({
      version: String(LATEST_VERSION - 1),
      runMigration: async () => {
        throw Object.assign(new Error(secret), { code: 'XX000' });
      },
    });
    const layer = makeProductionLayer(modules, fixture.engine);
    const exit = await Effect.runPromiseExit(
      Effect.gen(function*() {
        const migrations = yield* modules.services.BrainMigrations;
        return yield* migrations.runPending();
      }).pipe(
        Effect.provide(layer),
      ) as EffectType.Effect<unknown, unknown, never>,
    );

    expectMigrationFailure(exit, 'migration_failed', secret);
    expect(fixture.configWrites).toEqual([]);
  });
});
