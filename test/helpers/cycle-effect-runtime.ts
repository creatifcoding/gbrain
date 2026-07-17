import { Effect, Layer } from 'effect';
import { AiGateway, type AiGatewayService } from '../../src/core/ai/gateway.ts';
import { makeBudgetTrackerLayer, BudgetTrackerService } from '../../src/core/budget/budget-tracker.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import { makeBrainStorageLayerFromEngine } from '../../src/core/effect/storage-layer.ts';
import { BrainSql, BrainStore } from '../../src/core/effect/services.ts';

const cycleTestGateway = AiGateway.of({
  chat: () => Effect.succeed({
    text: '[]',
    blocks: [{ type: 'text' as const, text: '[]' }],
    stopReason: 'end' as const,
    usage: {
      input_tokens: 0,
      output_tokens: 0,
      cache_read_tokens: 0,
      cache_creation_tokens: 0,
    },
    model: 'test',
    providerId: 'test',
  }),
  isAvailable: () => Effect.succeed(false),
} as unknown as AiGatewayService);

const cycleTestLayer = Layer.merge(
  Layer.succeed(AiGateway)(cycleTestGateway),
  makeBudgetTrackerLayer({ label: 'cycle-phase-test' }),
);

export function runCyclePhase<A, E>(
  effect: Effect.Effect<A, E, AiGateway | BudgetTrackerService>,
): Promise<A> {
  return Effect.runPromise(effect.pipe(Effect.provide(cycleTestLayer)));
}

export function runCyclePhaseWithEngine<A, E>(
  engine: BrainEngine,
  effect: Effect.Effect<
    A,
    E,
    AiGateway | BudgetTrackerService | BrainSql | BrainStore
  >,
): Promise<A> {
  return Effect.runPromise(
    effect.pipe(
      Effect.provide(cycleTestLayer),
      Effect.provide(makeBrainStorageLayerFromEngine(engine)),
    ),
  );
}

/**
 * Runs phases whose public contract admits storage services but whose
 * engine-less branch is required not to acquire them.
 */
export function runCyclePhaseWithoutStorage<A, E>(
  effect: Effect.Effect<
    A,
    E,
    AiGateway | BudgetTrackerService | BrainSql | BrainStore
  >,
): Promise<A> {
  const engineLess = effect.pipe(Effect.provide(cycleTestLayer));
  return Effect.runPromise(engineLess as Effect.Effect<A, E, never>);
}
