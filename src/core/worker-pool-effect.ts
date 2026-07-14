import { Effect, Semaphore } from 'effect';

import {
  isMustAbortError,
  type SettledItem,
  type SlidingPoolResult,
} from './worker-pool.ts';

/**
 * Effect-native bounded work options. Work is represented as an Effect rather
 * than a Promise so interruption propagates to every in-flight worker.
 */
export interface EffectSlidingPoolOpts<T, E, R> {
  readonly items: ReadonlyArray<T>;
  readonly workers: number;
  readonly onItem: (item: T, idx: number, workerIdx: number) => Effect.Effect<void, E, R>;
  readonly onProgress?: (done: number, total: number) => void;
  readonly onError?: 'continue' | 'abort' | ((error: E, item: T, idx: number) => 'continue' | 'abort');
  readonly failureLabel?: (item: T) => string;
}


/**
 * Runs bounded work in structured concurrency. `Effect.forEach` owns child
 * fibers: a must-abort failure interrupts outstanding work instead of leaving
 * detached Promise rejections behind.
 */
export const runSlidingPoolEffect = Effect.fn('WorkerPool.runSliding')(<T, E, R>(
  opts: EffectSlidingPoolOpts<T, E, R>,
): Effect.Effect<SlidingPoolResult, E, R> =>
  Effect.suspend(() => {
    const total = opts.items.length;
    const result: SlidingPoolResult = {
      processed: 0,
      errored: 0,
      aborted: false,
      failures: [],
    };
    if (total === 0) return Effect.succeed(result);

    const workerCount = Math.max(1, Math.min(opts.workers, total));
    const label = opts.failureLabel ?? ((item: T) => String(item));
    const policy = opts.onError ?? 'continue';
    const decision = (error: E, item: T, idx: number): 'continue' | 'abort' =>
      typeof policy === 'function' ? policy(error, item, idx) : policy;
    let stop = false;

    return Semaphore.make(workerCount).pipe(
      Effect.flatMap((semaphore) => Effect.forEach(
        opts.items,
        (item, idx) => semaphore.withPermit(
          Effect.suspend(() => {
            if (stop) return Effect.void;
            return opts.onItem(item, idx, idx % workerCount).pipe(
              Effect.tap(() => Effect.sync(() => {
                result.processed += 1;
                opts.onProgress?.(result.processed, total);
              })),
              Effect.catch((error: E) => {
                result.errored += 1;
                result.failures.push({ idx, label: label(item), error });
                if (isMustAbortError(error)) {
                  result.aborted = true;
                  return Effect.fail(error);
                }
                if (decision(error, item, idx) === 'abort') {
                  result.aborted = true;
                  stop = true;
                }
                return Effect.void;
              }),
            );
          }),
        ),
        { concurrency: 'unbounded', discard: true },
      )),
      Effect.as(result),
    );
  }),
);

export interface EffectRunWithLimitOpts<TIn, TOut, E, R> {
  readonly items: ReadonlyArray<TIn>;
  readonly limit: number;
  readonly fn: (item: TIn, idx: number) => Effect.Effect<TOut, E, R>;
}

/**
 * Effect-native counterpart of `runWithLimit`. The result retains input order
 * while the concurrency limiter is owned by structured child fibers.
 */
export const runWithLimitEffect = <TIn, TOut, E, R>(
  opts: EffectRunWithLimitOpts<TIn, TOut, E, R>,
): Effect.Effect<Array<SettledItem<TOut>>, never, R> =>
  Effect.suspend(() => {
    const total = opts.items.length;
    const out: Array<SettledItem<TOut>> = new Array(total);
    if (total === 0) return Effect.succeed(out);
    const concurrency = Math.max(1, Math.min(opts.limit, total));

    return Effect.forEach(
      opts.items,
      (item, idx) => opts.fn(item, idx).pipe(
        Effect.map((value): SettledItem<TOut> => ({ ok: true, value, idx })),
        Effect.catch((error): Effect.Effect<SettledItem<TOut>> =>
          Effect.succeed({ ok: false, error, idx })),
        Effect.tap((settled) => Effect.sync(() => {
          out[idx] = settled;
        })),
      ),
      { concurrency, discard: true },
    ).pipe(Effect.as(out));
  });
