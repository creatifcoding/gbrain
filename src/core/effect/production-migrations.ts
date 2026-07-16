import { Effect } from 'effect';

import type { BrainEngine } from '../engine.ts';
import { MIGRATIONS } from '../migrate.ts';

import { BrainEngineError } from './errors.ts';
import {
  makeBrainMigrations,
  makeBrainMigrationsLayer,
  type BrainMigrationPlan,
  type BrainMigrationPlanStep,
} from './migrations.ts';
import type { BrainReservedSessionService } from './services.ts';

type LegacyMigration = (typeof MIGRATIONS)[number];
type LegacyHandler = NonNullable<LegacyMigration['handler']>;
type LegacyVerifier = NonNullable<LegacyMigration['verify']>;

const legacyHookFailure = (): BrainEngineError => new BrainEngineError({
  reason: 'migration_failed',
  operation: 'runPending',
  retryable: false,
});

/**
 * The legacy registry is Promise-shaped. Keep that compatibility boundary
 * isolated here: invocation stays lazy and any rejected value is converted to
 * the content-free migration error that the Effect migration service exposes.
 */
function adaptHandler(handler: LegacyHandler) {
  return (engine: BrainEngine) => Effect.tryPromise({
    try: () => handler(engine),
    catch: legacyHookFailure,
  });
}

function adaptVerifier(verify: LegacyVerifier) {
  return (engine: BrainEngine) => Effect.tryPromise({
    try: () => verify(engine),
    catch: legacyHookFailure,
  });
}

function adaptMigration(migration: LegacyMigration): BrainMigrationPlanStep {
  return {
    version: migration.version,
    name: migration.name,
    sql: migration.sql,
    sqlFor: migration.sqlFor,
    transaction: migration.transaction,
    idempotent: migration.idempotent,
    handler: migration.handler === undefined ? undefined : adaptHandler(migration.handler),
    verify: migration.verify === undefined ? undefined : adaptVerifier(migration.verify),
  };
}

function nonEmptyPlan(steps: ReadonlyArray<BrainMigrationPlanStep>): BrainMigrationPlan {
  const [first, ...rest] = steps;
  if (first === undefined) {
    throw new Error('The legacy migration registry must not be empty');
  }
  return [first, ...rest];
}

/**
 * Production migration plan derived one-for-one from the legacy registry.
 * Sorting here makes the source registry's append-order an implementation
 * detail while preserving every migration's execution metadata and hook
 * presence.
 */
export const brainProductionMigrationPlan = nonEmptyPlan(
  MIGRATIONS
    .map(adaptMigration)
    .sort((left, right) => left.version - right.version),
);

/** Constructs the production migration service for an already-owned engine. */
export function makeBrainProductionMigrations(
  engine: BrainEngine,
  reservedSession: BrainReservedSessionService,
) {
  return makeBrainMigrations(
    { plan: brainProductionMigrationPlan },
    engine,
    reservedSession,
  );
}

/** Builds the concrete production migration service from the full registry. */
export function makeBrainProductionMigrationsLayer() {
  return makeBrainMigrationsLayer({ plan: brainProductionMigrationPlan });
}
