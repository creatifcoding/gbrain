import { Cause, Context, Effect, Exit, Layer } from 'effect';

import { makeBudgetTrackerLayer } from '../budget/budget-tracker.ts';
import { buildGatewayConfig } from '../ai/build-gateway-config.ts';
import { makeAiGatewayLiveLayer } from '../ai/provider-adapter-live.ts';
import type { BrainEngine } from '../engine.ts';
import type {
  Operation,
  OperationContext,
  OperationFailure,
  OperationServices,
} from '../operations.ts';
import { makeBrainStore } from './store.ts';
import {
  BrainEngineResource,
  BrainReservedSession,
  BrainSql,
  BrainStore,
  BrainTransactor,
  type BrainReservedSessionService,
  type BrainTransactorService,
} from './services.ts';
import { makeBrainSql, withReserved, withTransaction } from './sql.ts';

/**
 * Creates the stable storage capabilities shared by every operation handler.
 * Per-invocation capabilities whose configuration comes from OperationContext
 * (such as AiGateway) are supplied in runHandler below.
 */
export function makeOperationServices(engine: BrainEngine): Context.Context<OperationServices> {
  const transactor: BrainTransactorService = {
    withTransaction: (body, options) => withTransaction(engine, body, options),
  };
  const reservedSession: BrainReservedSessionService = {
    withReserved: (body) => withReserved(engine, body),
  };

  return Context.add(
    Context.add(
      Context.add(
        Context.add(
          Context.add(Context.empty(), BrainEngineResource, { engine }),
          BrainStore,
          makeBrainStore(engine),
        ),
        BrainSql,
        makeBrainSql(engine),
      ),
      BrainTransactor,
      transactor,
    ),
    BrainReservedSession,
    reservedSession,
  );
}

const contextsByEngine = new WeakMap<BrainEngine, Context.Context<OperationServices>>();

/** Returns the stable operation capability context associated with an engine. */
export function operationServicesFor(engine: BrainEngine): Context.Context<OperationServices> {
  const existing = contextsByEngine.get(engine);
  if (existing !== undefined) return existing;

  const services = makeOperationServices(engine);
  contextsByEngine.set(engine, services);
  return services;
}

/**
 * Invokes one Effect-native operation handler exactly once, supplying the
 * context-configured AI layer only to operations that declare it.
 */
export async function runHandler(
  services: Context.Context<OperationServices>,
  operation: Operation,
  originalContext: OperationContext,
  params: Record<string, unknown>,
): Promise<unknown> {
  const result = operation.handler(originalContext, params);
  const program = operation.requiresAiGateway
    ? result.pipe(
      Effect.provide(services),
      Effect.provide(
        makeAiGatewayLiveLayer(buildGatewayConfig(originalContext.config)).pipe(
          Layer.provideMerge(
            makeBudgetTrackerLayer({
              label: `operation.${operation.name}`,
              maxCostUsd: typeof params.max_usd === 'number' ? params.max_usd : undefined,
            }),
          ),
        ),
      ),
    )
    : (result as Effect.Effect<unknown, OperationFailure, OperationServices>).pipe(Effect.provide(services));
  const exit = await Effect.runPromiseExit(program);
  if (Exit.isFailure(exit)) throw Cause.squash(exit.cause);
  return exit.value;
}
