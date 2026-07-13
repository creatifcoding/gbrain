import { Effect } from 'effect';

import {
  computeNextDelay,
  isRetryableConnError,
  type JitterMode,
} from './retry.ts';

/** Retry options whose operational hooks are Effects, never Promises. */
export interface EffectRetryOpts<E, R> {
  readonly maxRetries?: number;
  readonly delayMs?: number;
  readonly delayMaxMs?: number;
  readonly jitter?: JitterMode;
  readonly shouldRetry?: (error: E) => boolean;
  readonly onRetry?: (attempt: number, error: E) => Effect.Effect<void, E, R>;
  readonly reconnect?: (context: { readonly error: E }) => Effect.Effect<void, E, R>;
  readonly random?: () => number;
}

/**
 * Retry an Effect with the established gbrain delay calculation. The sleep is
 * fiber-interruptible, so scope shutdown stops retry waits without an
 * AbortController or a timer listener.
 */
export const withRetryEffect = <A, E, R>(
  operation: Effect.Effect<A, E, R>,
  opts: EffectRetryOpts<E, R> = {},
): Effect.Effect<A, E, R> => {
  const maxRetries = opts.maxRetries ?? 1;
  const baseDelay = opts.delayMs ?? 500;
  const maxDelay = opts.delayMaxMs ?? 8_000;
  const jitter = opts.jitter ?? 'none';
  const shouldRetry = opts.shouldRetry ?? ((error: E) => isRetryableConnError(error));
  const random = opts.random ?? Math.random;

  const attempt = (number: number, previousDelay: number): Effect.Effect<A, E, R> =>
    operation.pipe(
      Effect.catch((error) => {
        if (!shouldRetry(error) || number >= maxRetries) return Effect.fail(error);
        const delay = computeNextDelay(number, previousDelay, baseDelay, maxDelay, jitter, random);
        const beforeRetry = opts.onRetry === undefined
          ? Effect.void
          : opts.onRetry(number + 1, error);
        const reconnect = opts.reconnect === undefined
          ? Effect.void
          : opts.reconnect({ error });
        return beforeRetry.pipe(
          Effect.andThen(reconnect),
          Effect.andThen(Effect.sleep(delay)),
          Effect.andThen(attempt(number + 1, delay)),
        );
      }),
    );

  return attempt(0, 0);
};
