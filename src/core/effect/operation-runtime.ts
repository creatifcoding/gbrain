import { Cause, Context, Effect, Exit } from 'effect';

import type { BrainEngine } from '../engine.ts';
import type {
  Operation,
  OperationContext,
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
 * Creates the complete capability context required by operation handlers.
 * This is the sole transport boundary that adapts the legacy Promise handler
 * shape to the Effect runtime during G4's staged handler migration.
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
 * Invokes one operation handler exactly once. Promise handlers retain their
 * legacy behavior; Effect handlers run in the supplied service context.
 */
export async function runHandler(
  services: Context.Context<OperationServices>,
  operation: Operation,
  originalContext: OperationContext,
  params: Record<string, unknown>,
): Promise<unknown> {
  const result = operation.handler(originalContext, params);
  if (!Effect.isEffect(result)) return result;

  const exit = await Effect.runPromiseExitWith(services)(result);
  if (Exit.isFailure(exit)) throw Cause.squash(exit.cause);
  return exit.value;
}
