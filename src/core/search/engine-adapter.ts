import type { BrainEngine } from '../engine.ts';
import { makeBrainSql } from '../effect/sql.ts';
import { makeBrainStore } from '../effect/store.ts';
import type { HybridSearchServices } from './hybrid.ts';
import { recordSearchTelemetry } from './telemetry.ts';

/**
 * Explicit adapter for legacy engine-owned consumers at CLI, eval, and test
 * boundaries. Package search logic consumes Effect-native capabilities only.
 */
export function makeHybridSearchServices(
  engine: BrainEngine,
): HybridSearchServices {
  return {
    sql: makeBrainSql(engine),
    store: makeBrainStore(engine),
    recordTelemetry: (meta, opts) => recordSearchTelemetry(engine, meta, opts),
  };
}
