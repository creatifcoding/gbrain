import { Effect, Layer } from 'effect';

import type { BrainEngine, EngineLiveQuery } from '../engine.ts';
import { BrainEngineError } from './errors.ts';
import {
  BrainEngineResource,
  BrainLiveQuery,
  type BrainLiveQueryService,
  type BrainSqlRow,
} from './services.ts';

const liveQueryFailure = (
  reason: 'live_query_unsupported' | 'live_query_failed',
  operation: string,
): BrainEngineError => new BrainEngineError({ reason, operation, retryable: false });



export function makeBrainLiveQuery(engine: BrainEngine): BrainLiveQueryService {
  return {
    supported: Effect.sync(() => {
      try {
        return engine.getLiveQueryEngine?.() !== undefined;
      } catch {
        return false;
      }
    }),
    subscribe: <Row extends BrainSqlRow = BrainSqlRow>(
      statement: string,
      parameters?: ReadonlyArray<unknown>,
      onUpdate?: (rows: ReadonlyArray<Row>) => void,
    ) =>
      Effect.suspend(() => {
        let driver: EngineLiveQuery | undefined;
        try {
          driver = engine.getLiveQueryEngine?.();
        } catch {
          return Effect.fail(liveQueryFailure('live_query_failed', 'subscribe'));
        }
        if (driver === undefined) {
          return Effect.fail(liveQueryFailure('live_query_unsupported', 'subscribe'));
        }

        return driver.query<Row>(statement, parameters, onUpdate).pipe(
          Effect.mapError(() => liveQueryFailure('live_query_failed', 'subscribe')),
          Effect.map((subscription) => ({
            initialRows: subscription.initialResults,
            refresh: subscription.refresh.pipe(
              Effect.mapError(() => liveQueryFailure('live_query_failed', 'refresh')),
            ),
          })),
        );
      }),
  };
}

export function makeBrainLiveQueryLayer() {
  return Layer.effect(
    BrainLiveQuery,
    Effect.map(BrainEngineResource, ({ engine }) => makeBrainLiveQuery(engine)),
  );
}
