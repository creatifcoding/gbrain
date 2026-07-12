import { Effect, Layer } from 'effect';

import type { BrainEngine } from '../engine.ts';
import type { LiveQueryEngine, LiveQuerySubscription } from '../types.ts';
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
        let driver: LiveQueryEngine | undefined;
        try {
          driver = engine.getLiveQueryEngine?.();
        } catch {
          return Effect.fail(liveQueryFailure('live_query_failed', 'subscribe'));
        }
        if (driver === undefined) {
          return Effect.fail(liveQueryFailure('live_query_unsupported', 'subscribe'));
        }

        return Effect.acquireRelease(
          Effect.tryPromise({
            try: () => driver.query<Row>(statement, parameters, onUpdate),
            catch: () => liveQueryFailure('live_query_failed', 'subscribe'),
          }),
          (subscription) =>
            Effect.promise(() =>
              Promise.resolve()
                .then(() => subscription.unsubscribe())
                .then(() => undefined, () => undefined),
            ),
        ).pipe(
          Effect.map((subscription) => ({
            initialRows: subscription.initialResults,
            refresh: Effect.tryPromise({
              try: () => subscription.refresh(),
              catch: () => liveQueryFailure('live_query_failed', 'refresh'),
            }),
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
