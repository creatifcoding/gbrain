import type { BrainEngine } from '../../src/core/engine.ts';
import {
  operationsByName,
  type Operation,
  type OperationContext,
} from '../../src/core/operations.ts';

const OPERATION_RUNTIME_MODULE_PATH = '../../src/core/effect/operation-runtime.ts';

interface OperationRuntime {
  readonly operationServicesFor: (engine: BrainEngine) => unknown;
  readonly runHandler: (
    services: unknown,
    operation: Operation,
    context: OperationContext,
    params: Record<string, unknown>,
  ) => Promise<unknown>;
}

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

  const runtime = await import(OPERATION_RUNTIME_MODULE_PATH) as unknown as OperationRuntime;
  return runtime.runHandler(
    runtime.operationServicesFor(engine),
    resolved,
    context,
    params,
  );
}
