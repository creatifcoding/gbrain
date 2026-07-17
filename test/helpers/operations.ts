import { Effect } from 'effect';
import type { BrainEngine } from '../../src/core/engine.ts';
import {
  operationsByName,
  type Operation,
  type OperationContext,
} from '../../src/core/operations.ts';
import { operationServicesLayerFor, runHandler } from '../../src/core/effect/operation-runtime.ts';

/**
 * Runs an operation through the temporary G4.2 Effect boundary while retaining
 * the caller's exact rejection object for existing transport assertions.
 */
export async function runOp(
  engine: BrainEngine,
  operation: Operation | string,
  context: OperationContext,
  params: Record<string, unknown> = {},
): Promise<unknown> {
  const resolved = typeof operation === 'string'
    ? operationsByName[operation]
    : operation;
  if (resolved === undefined) {
    throw new Error(`Unknown operation: ${operation}`);
  }

  return Effect.runPromise(
    runHandler(resolved, context, params).pipe(
      Effect.provide(operationServicesLayerFor(engine)),
    ),
  );
}
