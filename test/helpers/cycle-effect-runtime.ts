import { Effect, Layer } from 'effect';
import { AiGateway, type AiGatewayService } from '../../src/core/ai/gateway.ts';
import { makeBudgetTrackerLayer, BudgetTrackerService } from '../../src/core/budget/budget-tracker.ts';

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
