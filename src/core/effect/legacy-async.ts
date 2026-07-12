import { Effect } from 'effect';

import type { OperationError } from '../operations.ts';

function isOperationError(error: unknown): error is OperationError {
  return error instanceof Error
    && error.name === 'OperationError'
    && 'code' in error
    && typeof error.code === 'string';
}

/**
 * Temporary bridge for Promise-only dependencies while handlers migrate to
 * Effect. It deliberately exposes only verified OperationError rejections in
 * the typed failure channel; all other legacy failures remain original defects.
 */
export function legacyPromise<A>(thunk: () => Promise<A>): Effect.Effect<A, OperationError> {
  return Effect.suspend(() =>
    Effect.tryPromise({
      try: thunk,
      catch: (error) => error,
    }).pipe(
      Effect.catch((error) =>
        isOperationError(error) ? Effect.fail(error) : Effect.die(error),
      ),
    ));
}
