import { Context, Effect, Layer, Ref, Scope, Semaphore } from 'effect';
import { randomUUID } from 'node:crypto';

import type { MinionError } from '../effect/errors.ts';
import type { MinionWorkerOpts, EffectMinionHandler, EffectMinionJobContext, TokenUpdate, TranscriptEntry } from './types.ts';
import type { MinionQueueEffectService } from './effect-services.ts';

export interface MinionWorkerHealth {
  readonly registered: number;
  readonly running: number;
}

export interface MinionWorkerEffectService {
  readonly register: (name: string, handler: EffectMinionHandler) => Effect.Effect<void>;
  readonly health: Effect.Effect<MinionWorkerHealth>;
  readonly run: Effect.Effect<never, MinionError, Scope.Scope>;
}

export class MinionWorkerService extends Context.Service<MinionWorkerService, MinionWorkerEffectService>()(
  '@gbrain/core/minions/MinionWorkerService',
) {}

export const makeMinionWorkerService = (
  queue: MinionQueueEffectService,
  options: MinionWorkerOpts = {},
): Effect.Effect<MinionWorkerEffectService> =>
  Effect.gen(function*() {
    const handlers = yield* Ref.make(new Map<string, EffectMinionHandler>());
    const running = yield* Ref.make(0);
    const concurrency = Math.max(1, options.concurrency ?? 1);
    const semaphore = yield* Semaphore.make(concurrency);
    const queueName = options.queue ?? 'default';
    const lockDuration = options.lockDuration ?? 30_000;
    const pollInterval = options.pollInterval ?? 5_000;

    const register: MinionWorkerEffectService['register'] = (name, handler) =>
      Ref.update(handlers, (current) => new Map(current).set(name, handler));

    const health = Effect.gen(function*() {
      const registered = (yield* Ref.get(handlers)).size;
      return { registered, running: yield* Ref.get(running) };
    });

    const execute = (job: { readonly id: number; readonly name: string; readonly data: Record<string, unknown>; readonly attempts_made: number }, lockToken: string, handler: EffectMinionHandler) => {
      const context: EffectMinionJobContext = {
        id: job.id,
        name: job.name,
        data: job.data,
        attempts_made: job.attempts_made,
        updateProgress: (progress) => queue.updateProgress(job.id, lockToken, progress).pipe(Effect.asVoid),
        updateTokens: (tokens: TokenUpdate) => queue.updateTokens(job.id, lockToken, tokens).pipe(Effect.asVoid),
        // Structured logs remain part of the terminal result/error until the queue exposes a log-row primitive.
        log: (_message: string | TranscriptEntry) => Effect.void,
        isActive: () => queue.getJob(job.id).pipe(Effect.map((current) => current?.status === 'active' && current.lock_token === lockToken)),
        readInbox: () => queue.readInbox(job.id, lockToken),
      };
      return handler(context).pipe(
        Effect.flatMap((result) => queue.completeJob(job.id, lockToken, result as Record<string, unknown>).pipe(Effect.asVoid)),
        Effect.catchAll((error) => queue.failJob(job.id, lockToken, error instanceof Error ? error.message : String(error), 'failed').pipe(Effect.asVoid)),
        Effect.ensuring(Ref.update(running, (count) => count - 1)),
        Effect.ensuring(semaphore.release),
      );
    };

    const run: MinionWorkerEffectService['run'] = Effect.forever(
      Effect.gen(function*() {
        const registered = yield* Ref.get(handlers);
        if (registered.size === 0) return yield* Effect.sleep(pollInterval);
        yield* semaphore.take;
        const lockToken = yield* Effect.sync(randomUUID);
        const job = yield* queue.claim(lockToken, lockDuration, queueName, [...registered.keys()]);
        if (job === null) {
          yield* semaphore.release;
          return yield* Effect.sleep(pollInterval);
        }
        const handler = registered.get(job.name);
        if (handler === undefined) {
          yield* queue.failJob(job.id, lockToken, `No Effect handler registered for ${job.name}`, 'dead');
          yield* semaphore.release;
          return;
        }
        yield* Ref.update(running, (count) => count + 1);
        yield* Effect.forkScoped(execute(job, lockToken, handler));
      }),
    );

    return MinionWorkerService.of({ register, health, run });
  });

export const makeMinionWorkerLayer = (queue: MinionQueueEffectService, options?: MinionWorkerOpts) =>
  Layer.effect(MinionWorkerService, makeMinionWorkerService(queue, options));
